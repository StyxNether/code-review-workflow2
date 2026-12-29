import { createHash } from 'node:crypto';
import { canonicalJson } from '@cra2/protocol';

/**
 * Canonical context prefix fingerprints (Design §8.2):
 *
 * - rolePrefixFingerprint = sha256(canonical({
 *     roleId, rolePromptVersion, rolePromptHash,
 *     tools: canonicalToolSchemas(nodeToolSubset)
 *   }))
 * - requestPrefixFingerprint = sha256(canonical({
 *     rolePrefixFingerprint, epochNo, summaryHash, committedHistoryHash,
 *     tailLayoutVersion
 *   }))
 *
 * The helpers live outside `context.ts`/`core-port.ts` so both the SQLite node
 * context store and the fake/real CoreRuntimePort context builders share one
 * frozen definition.
 */

export const CONTEXT_TAIL_LAYOUT_VERSION = 1 as const;

export interface CanonicalToolInput {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface CanonicalToolSchema {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

function sha256Text(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

export function sha256CanonicalJson(value: unknown): string {
  return sha256Text(canonicalJson(value));
}

/**
 * Stable, name-sorted tool schema list used in the role prefix. Parameter
 * objects are serialized through canonicalJson by callers below so key order
 * never affects the fingerprint.
 */
export function canonicalToolSchemas(tools: readonly CanonicalToolInput[]): CanonicalToolSchema[] {
  return tools
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: JSON.parse(canonicalJson(tool.parameters)) as Record<string, unknown>,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export function computeToolSchemaHash(tools: readonly CanonicalToolInput[]): string {
  return sha256CanonicalJson(canonicalToolSchemas(tools));
}

export interface RolePrefixFingerprintInput {
  readonly roleId: string;
  readonly rolePromptVersion?: string | null;
  readonly rolePromptHash: string;
  readonly tools: readonly CanonicalToolInput[];
}

/** Stable role + tools prefix fingerprint (Design §8.2). */
export function computeRolePrefixFingerprint(input: RolePrefixFingerprintInput): string {
  return sha256CanonicalJson({
    roleId: input.roleId,
    rolePromptVersion: input.rolePromptVersion ?? null,
    rolePromptHash: input.rolePromptHash,
    tools: canonicalToolSchemas(input.tools),
  });
}

/** Fallback fingerprint used by ContextBuilder callers without role metadata. */
export function computeSystemPromptPrefixFingerprint(input: {
  readonly systemPrompt: string;
  readonly tools: readonly CanonicalToolInput[];
}): string {
  return sha256CanonicalJson({
    systemPrompt: input.systemPrompt,
    tools: canonicalToolSchemas(input.tools),
  });
}

export interface RequestPrefixFingerprintInput {
  readonly rolePrefixFingerprint: string;
  readonly epochNo: number;
  readonly summaryHash?: string | null;
  readonly committedHistoryHash: string;
  readonly tailLayoutVersion?: number;
}

/** Request prefix fingerprint before new dynamic tail blocks are appended. */
export function computeRequestPrefixFingerprint(input: RequestPrefixFingerprintInput): string {
  return sha256CanonicalJson({
    rolePrefixFingerprint: input.rolePrefixFingerprint,
    epochNo: input.epochNo,
    summaryHash: input.summaryHash ?? null,
    committedHistoryHash: input.committedHistoryHash,
    tailLayoutVersion: input.tailLayoutVersion ?? CONTEXT_TAIL_LAYOUT_VERSION,
  });
}

export interface CanonicalMessageShape {
  readonly role: string;
  readonly content: string;
  readonly toolCalls?: readonly {
    readonly id: string;
    readonly name: string;
    readonly arguments: string;
  }[];
  readonly toolCallId?: string;
  readonly name?: string;
}

export interface CanonicalMessageRecord {
  readonly role: string;
  readonly content: string;
  readonly toolCalls?: readonly {
    readonly id: string;
    readonly name: string;
    readonly arguments: string;
  }[];
  readonly toolCallId?: string;
  readonly name?: string;
}

export function canonicalMessageRecord(message: CanonicalMessageShape): CanonicalMessageRecord {
  return {
    role: message.role,
    content: message.content,
    ...(message.toolCalls !== undefined && message.toolCalls.length > 0
      ? {
          toolCalls: message.toolCalls.map((call) => ({
            id: call.id,
            name: call.name,
            arguments: call.arguments,
          })),
        }
      : {}),
    ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
    ...(message.name !== undefined ? { name: message.name } : {}),
  };
}

/** Hash of the committed history messages (roles/content/tool-call metadata). */
export function hashHistoryMessages(messages: readonly CanonicalMessageShape[]): string {
  return sha256CanonicalJson(messages.map((message) => canonicalMessageRecord(message)));
}

/** Content hash of a compaction summary block. */
export function hashSummaryText(summary: string): string {
  return sha256CanonicalJson({ summary });
}
