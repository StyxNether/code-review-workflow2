import {
  canonicalMessageRecord,
  computeRequestPrefixFingerprint,
  computeRolePrefixFingerprint,
  computeSystemPromptPrefixFingerprint,
  hashHistoryMessages,
} from './fingerprints.js';
import type {
  ChatMessage,
  ContextBuilder,
  PermissionCheckRequest,
  PermissionCheckResult,
  PermissionMode,
  PermissionRule,
  ToolDefinition,
} from './core-port.js';

/**
 * Shared CoreRuntimePort context/permission semantics used by both the fake
 * port and the real-core adapter so fingerprints and ask/auto/full behavior
 * stay identical regardless of which runtime executes a node.
 */

function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

function canonicalToolInputs(tools: readonly ToolDefinition[]) {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
}

/** Builds the H2 canonical ContextBuilder over role/request prefix formulas. */
export function createPortContextBuilder(): ContextBuilder {
  const roleFingerprint = (input: {
    systemPrompt: string;
    tools: readonly ToolDefinition[];
    roleId?: string;
    rolePromptVersion?: string | null;
    rolePromptHash?: string;
  }): string =>
    input.roleId !== undefined && input.rolePromptHash !== undefined
      ? computeRolePrefixFingerprint({
          roleId: input.roleId,
          rolePromptVersion: input.rolePromptVersion ?? null,
          rolePromptHash: input.rolePromptHash,
          tools: canonicalToolInputs(input.tools),
        })
      : computeSystemPromptPrefixFingerprint({
          systemPrompt: input.systemPrompt,
          tools: canonicalToolInputs(input.tools),
        });
  const requestFingerprint = (
    rolePrefixFingerprint: string,
    epochNo: number,
    summaryHash: string | null | undefined,
    messages: readonly ChatMessage[],
  ): string =>
    computeRequestPrefixFingerprint({
      rolePrefixFingerprint,
      epochNo,
      summaryHash: summaryHash ?? null,
      committedHistoryHash: hashHistoryMessages(
        messages.map((message) => canonicalMessageRecord(message)),
      ),
    });
  return {
    buildRequest(input) {
      const messages: ChatMessage[] = [{ role: 'system', content: input.systemPrompt }];
      for (const message of input.history) messages.push(message);
      if (input.status !== undefined) {
        messages.push({ role: 'user', content: `<agent_status>\n${input.status}\n</agent_status>` });
      }
      for (const memory of input.memories ?? []) {
        messages.push({
          role: 'user',
          content: `<role_memory>\n${memory.id ? `[${memory.id}] ` : ''}${memory.content}\n</role_memory>`,
        });
      }
      const rolePrefixFingerprint = roleFingerprint(input);
      const requestPrefixFingerprint = requestFingerprint(
        rolePrefixFingerprint,
        input.epoch ?? 1,
        input.summaryHash,
        messages.slice(1),
      );
      return {
        messages,
        tools: input.tools,
        rolePrefixFingerprint,
        requestPrefixFingerprint,
      };
    },
    compact(input) {
      return {
        summary: input.summary,
        retainedFromSeq: input.retainedFromSeq,
        epoch: input.epoch,
      };
    },
    fingerprint(input) {
      const rolePrefixFingerprint = roleFingerprint(input);
      const requestPrefixFingerprint = requestFingerprint(
        rolePrefixFingerprint,
        input.epoch ?? 1,
        input.summaryHash,
        input.history,
      );
      return { rolePrefixFingerprint, requestPrefixFingerprint };
    },
    estimateTokens,
  };
}

export interface PortPermissionPolicy {
  readonly mode: PermissionMode;
  readonly allow?: readonly string[];
  readonly deny?: readonly string[];
  readonly rules?: readonly PermissionRule[];
}

/** Evaluates a permission request with the shared ask/auto/full matrix. */
export function checkPortPermission(
  options: PortPermissionPolicy,
  request: PermissionCheckRequest,
): PermissionCheckResult {
  // Role-memory tools are governed by node exposure/memory policy, not permission modes.
  if (request.kind === 'memory') return 'allow';
  if (options.deny?.includes(request.tool) === true) return 'deny';
  for (const rule of options.rules ?? []) {
    if (rule.tools !== undefined && !rule.tools.includes(request.tool)) continue;
    if (
      rule.sideEffects !== undefined &&
      (request.sideEffect === undefined || !rule.sideEffects.includes(request.sideEffect))
    ) {
      continue;
    }
    return rule.effect;
  }
  if (options.allow?.includes(request.tool) === true) return 'allow';
  if (options.mode === 'full' || options.mode === 'auto') return 'allow';
  // ask mode: read-only tools proceed, mutating/external tools ask.
  return request.sideEffect === undefined ||
    request.sideEffect === 'none' ||
    request.kind === 'read' ||
    request.kind === 'search'
    ? 'allow'
    : 'ask';
}
