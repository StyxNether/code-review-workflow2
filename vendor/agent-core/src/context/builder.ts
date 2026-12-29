import { z } from 'zod';
import { canonicalJson } from '@cra2/protocol';
import type { MemoryInjection, MessageKind, MessageRole, ToolCall } from '@cra2/protocol';
import { sha256Hex } from '../util/fs.js';
import { renderAgentStatus, renderEnvironment, renderMemoryContext } from './render.js';
import type { AgentStatusInput, EnvironmentInput } from './render.js';
import { estimateMessagesTokens, estimateTokens } from './tokens.js';

/** JSON-serializable tool definition as exposed to the model. */
export interface ContextToolDefinition {
  name: string;
  description: string;
  parameters: unknown;
}

/** Convert a Zod-backed tool definition into its deterministic JSON-schema form. */
export function toolDefinitionFromZod(input: {
  name: string;
  description: string;
  parameters: z.ZodType;
}): ContextToolDefinition {
  const jsonSchema = z.toJSONSchema(input.parameters) as Record<string, unknown>;
  return { name: input.name, description: input.description, parameters: jsonSchema };
}

/** Sorts tool definitions by name (fixed order) and validates uniqueness. */
export function canonicalizeTools(tools: readonly ContextToolDefinition[]): ContextToolDefinition[] {
  const seen = new Set<string>();
  const normalized = tools.map((tool) => {
    if (tool.name.trim() === '') {
      throw new Error('tool definition requires a non-empty name');
    }
    if (seen.has(tool.name)) {
      throw new Error(`duplicate tool definition: ${tool.name}`);
    }
    seen.add(tool.name);
    return { name: tool.name, description: tool.description, parameters: tool.parameters };
  });
  return normalized.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Logical message shape shared by persisted history and request bundles. */
export interface ContextMessage {
  id?: string;
  seq?: number;
  role: MessageRole;
  content: string;
  kind?: MessageKind;
  internal?: boolean;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  turnId?: string;
  epoch?: number;
  coversSeqStart?: number;
  coversSeqEnd?: number;
}

export interface RequestBundle {
  systemPrompt: string;
  tools: ContextToolDefinition[];
  toolsJson: string;
  history: ContextMessage[];
  tail: ContextMessage[];
  /** Ordered full request: system first, then logical history, then dynamic tail. */
  messages: ContextMessage[];
  staticPrefixFingerprint: string;
  requestPrefixFingerprint: string;
  epoch: number;
}

export interface BuildRequestInput {
  systemPrompt: string;
  tools: readonly ContextToolDefinition[];
  history: readonly ContextMessage[];
  status?: string | AgentStatusInput;
  memories?: readonly MemoryInjection[];
  memoriesPinned?: boolean;
  memoryOmitted?: number;
  environment?: string | EnvironmentInput;
  epoch?: number;
  /** Additional already-formatted tail messages appended after the standard blocks. */
  tail?: readonly ContextMessage[];
}

export interface FingerprintInput {
  systemPrompt: string;
  tools: readonly ContextToolDefinition[];
  history: readonly ContextMessage[];
  epoch: number;
}

export interface FingerprintResult {
  tools: ContextToolDefinition[];
  toolsJson: string;
  staticPrefixFingerprint: string;
  requestPrefixFingerprint: string;
}

function serializeHistoryForFingerprint(messages: readonly ContextMessage[]): unknown[] {
  return messages.map((message) => ({
    role: message.role,
    content: message.content,
    ...(message.toolCalls !== undefined ? { toolCalls: message.toolCalls } : {}),
    ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
  }));
}

/** Pure context helper port exposed by CoreRuntimePort (Design §19.1). */
export interface ContextBuilder {
  buildRequest: typeof buildRequest;
  compact: typeof compactHistory;
  fingerprint: typeof fingerprint;
}

/** Computes static and request prefix fingerprints (Design §8.1). */
export function fingerprint(input: FingerprintInput): FingerprintResult {
  const tools = canonicalizeTools(input.tools);
  const toolsJson = canonicalJson(tools);
  const staticPrefixFingerprint = sha256Hex(input.systemPrompt + toolsJson);
  const requestPrefixFingerprint = sha256Hex(
    input.systemPrompt + toolsJson + canonicalJson(serializeHistoryForFingerprint(input.history)) + String(input.epoch),
  );
  return { tools, toolsJson, staticPrefixFingerprint, requestPrefixFingerprint };
}

function wrapTagged(content: string, tag: 'agent_status' | 'environment'): string {
  const open = `<${tag}>`;
  if (content.startsWith(open)) {
    return content;
  }
  return `${open}\n${content}\n</${tag}>`;
}

/** Builds the ordered request: [system][history][tail] plus dual fingerprints. */
export function buildRequest(input: BuildRequestInput): RequestBundle {
  const epoch = input.epoch ?? 0;
  const history = input.history.map((message) => ({ ...message }));
  const tail: ContextMessage[] = [];

  if (input.status !== undefined) {
    const content =
      typeof input.status === 'string' ? wrapTagged(input.status, 'agent_status') : renderAgentStatus(input.status);
    tail.push({ role: 'user', kind: 'internal_status', internal: true, content, epoch });
  }
  if (input.memories !== undefined && input.memories.length > 0) {
    const content = renderMemoryContext(input.memories, {
      pinned: input.memoriesPinned === true,
      ...(input.memoryOmitted !== undefined ? { omitted: input.memoryOmitted } : {}),
    });
    tail.push({ role: 'user', kind: 'internal_memory', internal: true, content, epoch });
  }
  if (input.environment !== undefined) {
    const content =
      typeof input.environment === 'string'
        ? wrapTagged(input.environment, 'environment')
        : renderEnvironment(input.environment);
    tail.push({ role: 'user', kind: 'internal_environment', internal: true, content, epoch });
  }
  if (input.tail !== undefined) {
    for (const message of input.tail) {
      tail.push({ ...message });
    }
  }

  const fp = fingerprint({
    systemPrompt: input.systemPrompt,
    tools: input.tools,
    history: [...history, ...tail],
    epoch,
  });
  return {
    systemPrompt: input.systemPrompt,
    tools: fp.tools,
    toolsJson: fp.toolsJson,
    history,
    tail,
    messages: [{ role: 'system', content: input.systemPrompt }, ...history, ...tail],
    staticPrefixFingerprint: fp.staticPrefixFingerprint,
    requestPrefixFingerprint: fp.requestPrefixFingerprint,
    epoch,
  };
}

export interface CompactInput {
  history: readonly ContextMessage[];
  summary: string;
  /** Retain messages with `seq >= retainedFromSeq`; omit to summarize everything. */
  retainedFromSeq?: number;
  epoch: number;
}

export interface CompactResult {
  summaryMessage: ContextMessage;
  retainedMessages: ContextMessage[];
  messages: ContextMessage[];
}

/**
 * Pure compaction projection (Design §8.2): summary message first, then
 * retained messages in original order; previous summary rows are dropped.
 */
export function compactHistory(input: CompactInput): CompactResult {
  const summaryMessage: ContextMessage = {
    role: 'user',
    kind: 'internal_summary',
    internal: true,
    content: input.summary,
    epoch: input.epoch,
  };
  const retainedMessages =
    input.retainedFromSeq === undefined
      ? []
      : input.history
          .filter(
            (message) =>
              message.kind !== 'internal_summary' &&
              message.seq !== undefined &&
              message.seq >= (input.retainedFromSeq ?? 0),
          )
          .map((message) => ({ ...message }));
  return {
    summaryMessage,
    retainedMessages,
    messages: [summaryMessage, ...retainedMessages],
  };
}

/** Estimates tokens of the fixed prefix (system prompt + canonical tools). */
export function estimateStaticPrefixTokens(systemPrompt: string, toolsJson: string): number {
  return estimateTokens(systemPrompt) + estimateTokens(toolsJson) + 8;
}

/** Estimates total request tokens including static prefix and non-system messages. */
export function estimateRequestTokens(
  systemPrompt: string,
  toolsJson: string,
  messages: readonly ContextMessage[],
): number {
  return estimateStaticPrefixTokens(systemPrompt, toolsJson) + estimateMessagesTokens(messages);
}
