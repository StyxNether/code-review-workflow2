import { z } from 'zod';
import { IsoDateTimeSchema } from '@cra2/protocol';
import { IDENTIFIER_PATTERN } from './spec.js';
import {
  assertRunId,
  assertSessionId,
  isValidRunId,
  isValidSessionId,
} from './records.js';
import {
  computeRequestPrefixFingerprint,
  hashHistoryMessages,
  sha256CanonicalJson,
} from './fingerprints.js';
import type { SqliteConnectionOwner } from './sqlite.js';

/**
 * Node context store (Design §4.2/§8): three-level execution identity
 * (`contextKey` / `executionKey` / `attemptKey`), epoch binding on
 * specHash/rolePromptHash/toolSchemaHash, append-only messages, compaction
 * into a new epoch (summary + retained tail, never editing old rows) and
 * rebuild verification against the stored request prefix fingerprint.
 */

/** Default token estimate used when no core estimator is supplied (chars / 4). */
export function defaultEstimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / 4);
}

export class ContextRebuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextRebuildError';
  }
}

const NODE_ID_PATTERN = IDENTIFIER_PATTERN;
const EXECUTION_KEY_PATTERN = /^([A-Za-z][A-Za-z0-9_-]*)@([1-9]\d{0,14})$/;

export class ContextKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextKeyError';
  }
}

export interface ContextKeyParts {
  readonly kind: 'run' | 'session';
  readonly scopeId: string;
  readonly nodeId: string;
  readonly contextKey: string;
}

/**
 * Builds a contextKey: standalone run `<runId>:<nodeId>`, session
 * `<sessionId>:<nodeId>` (Design §4.2). Exactly one of runId/sessionId.
 */
export function makeContextKey(scope: {
  readonly runId?: string;
  readonly sessionId?: string;
  readonly nodeId: string;
}): string {
  const hasRun = scope.runId !== undefined;
  const hasSession = scope.sessionId !== undefined;
  if (hasRun === hasSession) {
    throw new ContextKeyError('makeContextKey 需要且只能提供 runId 或 sessionId 之一');
  }
  if (!NODE_ID_PATTERN.test(scope.nodeId)) {
    throw new ContextKeyError(`无效的 nodeId：${JSON.stringify(scope.nodeId)}`);
  }
  if (hasRun) {
    assertRunId(scope.runId);
    return `${scope.runId}:${scope.nodeId}`;
  }
  assertSessionId(scope.sessionId);
  return `${scope.sessionId}:${scope.nodeId}`;
}

/** Parses `<runId|sessionId>:<nodeId>` back into parts. */
export function parseContextKey(contextKey: string): ContextKeyParts {
  const separator = contextKey.indexOf(':');
  if (separator <= 0 || separator !== contextKey.lastIndexOf(':')) {
    throw new ContextKeyError(`无效的 contextKey：${JSON.stringify(contextKey)}`);
  }
  const scopeId = contextKey.slice(0, separator);
  const nodeId = contextKey.slice(separator + 1);
  if (!NODE_ID_PATTERN.test(nodeId)) {
    throw new ContextKeyError(`无效的 contextKey nodeId：${JSON.stringify(nodeId)}`);
  }
  if (isValidRunId(scopeId)) {
    return { kind: 'run', scopeId, nodeId, contextKey };
  }
  if (isValidSessionId(scopeId)) {
    return { kind: 'session', scopeId, nodeId, contextKey };
  }
  throw new ContextKeyError(
    `无效的 contextKey scopeId：${JSON.stringify(scopeId)}（必须为 runId 或 sessionId）`,
  );
}

/** Returns true when contextKey matches the whitelisted format. */
export function isValidContextKey(contextKey: string): boolean {
  try {
    parseContextKey(contextKey);
    return true;
  } catch {
    return false;
  }
}

/** Builds `<nodeId>@<executionNo>` (executionNo starts at 1). */
export function makeExecutionKey(nodeId: string, executionNo: number): string {
  if (!NODE_ID_PATTERN.test(nodeId)) {
    throw new ContextKeyError(`无效的 nodeId：${JSON.stringify(nodeId)}`);
  }
  if (!Number.isSafeInteger(executionNo) || executionNo < 1 || executionNo > 999_999_999_999_999) {
    throw new ContextKeyError(`executionNo 必须是 >= 1 的安全整数，收到 ${JSON.stringify(executionNo)}`);
  }
  return `${nodeId}@${executionNo}`;
}

export interface ExecutionKeyParts {
  readonly nodeId: string;
  readonly executionNo: number;
  readonly executionKey: string;
}

/** Parses `<nodeId>@<executionNo>`. */
export function parseExecutionKey(executionKey: string): ExecutionKeyParts {
  const match = EXECUTION_KEY_PATTERN.exec(executionKey);
  if (match === null) {
    throw new ContextKeyError(`无效的 executionKey：${JSON.stringify(executionKey)}`);
  }
  const executionNo = Number(match[2]!);
  if (!Number.isSafeInteger(executionNo)) {
    throw new ContextKeyError(`executionKey 数字超出安全范围：${JSON.stringify(executionKey)}`);
  }
  return {
    nodeId: match[1]!,
    executionNo,
    executionKey,
  };
}

/** Builds `<executionKey>@<attemptNo>` (attemptNo starts at 1). */
export function makeAttemptKey(executionKey: string, attemptNo: number): string {
  parseExecutionKey(executionKey);
  if (!Number.isSafeInteger(attemptNo) || attemptNo < 1 || attemptNo > 999_999_999_999_999) {
    throw new ContextKeyError(`attemptNo 必须是 >= 1 的安全整数，收到 ${JSON.stringify(attemptNo)}`);
  }
  return `${executionKey}@${attemptNo}`;
}

export interface AttemptKeyParts {
  readonly nodeId: string;
  readonly executionNo: number;
  readonly attemptNo: number;
  readonly executionKey: string;
  readonly attemptKey: string;
}

/** Parses `<nodeId>@<executionNo>@<attemptNo>`. */
export function parseAttemptKey(attemptKey: string): AttemptKeyParts {
  const separator = attemptKey.lastIndexOf('@');
  if (separator <= 0) {
    throw new ContextKeyError(`无效的 attemptKey：${JSON.stringify(attemptKey)}`);
  }
  const executionKey = attemptKey.slice(0, separator);
  const attemptPart = attemptKey.slice(separator + 1);
  if (!/^[1-9]\d{0,14}$/.test(attemptPart)) {
    throw new ContextKeyError(`无效的 attemptNo：${JSON.stringify(attemptPart)}`);
  }
  const attemptNo = Number(attemptPart);
  if (!Number.isSafeInteger(attemptNo)) {
    throw new ContextKeyError(`attemptNo 超出安全范围：${JSON.stringify(attemptKey)}`);
  }
  const execution = parseExecutionKey(executionKey);
  return {
    ...execution,
    attemptNo: attemptNo,
    attemptKey,
  };
}

export const ContextKeySchema = z
  .string()
  .min(1)
  .refine(isValidContextKey, 'contextKey 必须形如 <runId|sessionId>:<nodeId>');
export const ExecutionKeySchema = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_-]*@[1-9]\d{0,14}$/, 'executionKey 必须形如 <nodeId>@<executionNo>');
export const AttemptKeySchema = z
  .string()
  .regex(
    /^[A-Za-z][A-Za-z0-9_-]*@[1-9]\d{0,14}@[1-9]\d{0,14}$/,
    'attemptKey 必须形如 <nodeId>@<executionNo>@<attemptNo>',
  );

// ---------------------------------------------------------------------------
// Epoch binding
// ---------------------------------------------------------------------------

export const ContextBindingSchema = z.strictObject({
  specHash: z.string().min(1),
  rolePromptHash: z.string().min(1),
  toolSchemaHash: z.string().min(1),
});
export type ContextBinding = z.infer<typeof ContextBindingSchema>;

/** Returns true when all three binding hashes match. */
export function bindingsEqual(a: ContextBinding, b: ContextBinding): boolean {
  return (
    a.specHash === b.specHash &&
    a.rolePromptHash === b.rolePromptHash &&
    a.toolSchemaHash === b.toolSchemaHash
  );
}

export const NodeContextSchema = z.strictObject({
  contextKey: ContextKeySchema,
  sessionId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  nodeId: z.string().regex(NODE_ID_PATTERN),
  currentEpoch: z.number().int().min(1),
  binding: ContextBindingSchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type NodeContextRow = z.infer<typeof NodeContextSchema>;

export const ContextEpochStatusSchema = z.enum(['active', 'archived']);

export const ArchivedCoversSeqSchema = z.strictObject({
  fromSeq: z.number().int().nonnegative(),
  toSeq: z.number().int().nonnegative(),
});
export type ArchivedCoversSeq = z.infer<typeof ArchivedCoversSeqSchema>;

export const NodeContextEpochSchema = z.strictObject({
  contextKey: ContextKeySchema,
  epochNo: z.number().int().min(1),
  binding: ContextBindingSchema,
  status: ContextEpochStatusSchema,
  archivedCoversSeq: ArchivedCoversSeqSchema.nullable(),
  oldRolePrefixFp: z.string().nullable(),
  newRolePrefixFp: z.string().nullable(),
  oldRequestPrefixFp: z.string().nullable(),
  newRequestPrefixFp: z.string().nullable(),
  oldTokens: z.number().int().nonnegative().nullable(),
  newTokens: z.number().int().nonnegative().nullable(),
  summaryMessageId: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
});
export type NodeContextEpochRow = z.infer<typeof NodeContextEpochSchema>;

export const NODE_MESSAGE_STATUSES = ['committed', 'abandoned'] as const;
export type NodeMessageStatus = (typeof NODE_MESSAGE_STATUSES)[number];

export const NodeMessageSchema = z.strictObject({
  id: z.number().int().nonnegative(),
  contextKey: ContextKeySchema,
  epochNo: z.number().int().min(1),
  executionKey: ExecutionKeySchema,
  attemptKey: AttemptKeySchema,
  attempt: z.number().int().min(1),
  seq: z.number().int().nonnegative(),
  role: z.string().min(1),
  contentRef: z.string().min(1),
  status: z.enum(NODE_MESSAGE_STATUSES),
  createdAt: IsoDateTimeSchema,
});
export type NodeMessageRow = z.infer<typeof NodeMessageSchema>;

export interface EnsureEpochParams {
  readonly contextKey: string;
  readonly binding: ContextBinding;
  /** Force opening a new epoch (e.g. compaction); drift also opens one. */
  readonly forceNewEpoch?: boolean;
  readonly rolePrefixFingerprint?: string;
  readonly requestPrefixFingerprint?: string;
  readonly tokenCount?: number;
  readonly now?: string;
}

export interface EnsureEpochResult {
  readonly context: NodeContextRow;
  readonly epoch: NodeContextEpochRow;
  readonly createdNewEpoch: boolean;
  readonly epochCreated: boolean;
}

export interface UpdateEpochProgressParams {
  readonly contextKey: string;
  readonly epochNo: number;
  readonly rolePrefixFingerprint?: string;
  readonly requestPrefixFingerprint?: string;
  readonly tokenCount?: number;
  readonly now?: string;
}

export interface CompactContextParams {
  readonly contextKey: string;
  readonly epochNo: number;
  readonly executionKey: string;
  readonly attemptKey: string;
  readonly attempt: number;
  readonly summary: string;
  /** Rows with seq >= retainedFromSeq are copied into the new epoch as the retained tail. */
  readonly retainedFromSeq: number;
  readonly binding?: ContextBinding;
  readonly rolePrefixFingerprint?: string;
  readonly oldRolePrefixFp?: string;
  readonly newRolePrefixFp?: string;
  readonly oldRequestPrefixFp?: string;
  readonly newRequestPrefixFp?: string;
  readonly oldTokenCount?: number;
  readonly newTokenCount?: number;
  readonly estimateTokens?: (text: string) => number;
  readonly now?: string;
}

export interface CompactionResult {
  readonly context: NodeContextRow;
  readonly archivedEpoch: NodeContextEpochRow;
  readonly epoch: NodeContextEpochRow;
  readonly summaryMessage: NodeMessageRow;
  readonly retainedMessages: readonly NodeMessageRow[];
  readonly archivedCoversSeq: ArchivedCoversSeq;
  readonly summaryMessageId: string;
}

export interface StoredChatMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string;
  readonly toolCalls?: readonly {
    readonly id: string;
    readonly name: string;
    readonly arguments: string;
  }[];
  readonly toolCallId?: string;
  readonly name?: string;
}

/**
 * Encodes a chat message into the append-only node_messages `content_ref`
 * representation (plain text for simple messages, JSON envelope for tool
 * calls/results). Compaction summary rows use the reserved `summary:` prefix.
 */
export function encodeStoredMessage(message: {
  readonly role?: string;
  readonly content: string;
  readonly toolCalls?: readonly {
    readonly id: string;
    readonly name: string;
    readonly arguments: string;
  }[];
  readonly toolCallId?: string;
  readonly name?: string;
}): string {
  if (
    message.role === 'tool' ||
    (message.toolCalls !== undefined && message.toolCalls.length > 0)
  ) {
    return `json:${JSON.stringify({
      content: message.content,
      ...(message.toolCalls !== undefined ? { toolCalls: message.toolCalls } : {}),
      ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
      ...(message.name !== undefined ? { name: message.name } : {}),
    })}`;
  }
  const content = message.content;
  // Escape literal content that would otherwise collide with reserved envelopes.
  if (content.startsWith('summary:') || content.startsWith('json:') || content.startsWith('text:')) {
    return `text:${content}`;
  }
  return content;
}

/** Decodes a persisted node_messages row back into a chat message. */
export function decodeStoredMessage(row: NodeMessageRow): StoredChatMessage {
  const role: StoredChatMessage['role'] =
    row.role === 'system' || row.role === 'user' || row.role === 'assistant' || row.role === 'tool'
      ? row.role
      : 'user';
  if (row.contentRef.startsWith('text:')) {
    return { role, content: row.contentRef.slice('text:'.length) };
  }
  if (row.contentRef.startsWith('summary:')) {
    return {
      role: 'system',
      content: `<context_summary>\n${row.contentRef.slice('summary:'.length)}\n</context_summary>`,
    };
  }
  if (row.contentRef.startsWith('json:')) {
    try {
      const parsed = JSON.parse(row.contentRef.slice('json:'.length)) as {
        content?: unknown;
        toolCalls?: StoredChatMessage['toolCalls'];
        toolCallId?: string;
        name?: string;
      };
      return {
        role,
        content: typeof parsed.content === 'string' ? parsed.content : '',
        ...(parsed.toolCalls !== undefined ? { toolCalls: parsed.toolCalls } : {}),
        ...(parsed.toolCallId !== undefined ? { toolCallId: parsed.toolCallId } : {}),
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      };
    } catch {
      return { role, content: row.contentRef };
    }
  }
  return { role, content: row.contentRef };
}

/** Text used to estimate tokens for one stored message (content + tool args). */
export function storedMessageTokenText(message: StoredChatMessage): string {
  const toolArgs =
    message.toolCalls !== undefined && message.toolCalls.length > 0
      ? message.toolCalls.map((call) => `${call.name}${call.arguments}`).join(' ')
      : '';
  return `${message.content}${toolArgs.length > 0 ? `\n${toolArgs}` : ''}`;
}

export interface PromptState {
  readonly contextKey: string;
  readonly epochNo: number;
  readonly messages: readonly NodeMessageRow[];
  readonly tokenCount: number;
  readonly summaryMessageId: string | null;
  readonly summaryHash: string | null;
  readonly committedHistoryHash: string;
  readonly requestPrefixFingerprint: string;
}

export interface PromptStateInput {
  readonly contextKey: string;
  readonly epochNo?: number;
  readonly rolePrefixFingerprint: string;
  readonly estimateTokens?: (text: string) => number;
}

/**
 * Computes the canonical prompt state for an epoch: committed message rows,
 * token estimate, summary hash, committed history hash and request prefix
 * fingerprint (Design §8.2). Used both at execution time and on rebuild.
 */
export function computePromptState(store: NodeContextStore, input: PromptStateInput): PromptState {
  const context = store.getContext(input.contextKey);
  if (context === undefined) {
    throw new ContextRebuildError(`节点上下文不存在：${input.contextKey}`);
  }
  const epochNo = input.epochNo ?? context.currentEpoch;
  const epoch = store.getEpoch(input.contextKey, epochNo);
  if (epoch === undefined) {
    throw new ContextRebuildError(`节点上下文纪元不存在：${input.contextKey}#${epochNo}`);
  }
  const messages = store.getPromptMessages(input.contextKey, epochNo);
  const estimate = input.estimateTokens ?? defaultEstimateTokens;
  let tokenCount = 0;
  for (const row of messages) {
    const decoded = decodeStoredMessage(row);
    tokenCount += estimate(storedMessageTokenText(decoded)) + 4;
  }
  const summaryRow =
    epoch.summaryMessageId !== null
      ? messages.find((row) => String(row.id) === epoch.summaryMessageId)
      : undefined;
  const summaryHash = summaryRow !== undefined ? sha256CanonicalJson({ contentRef: summaryRow.contentRef }) : null;
  const committedHistoryHash = hashHistoryMessages(messages.map((row) => decodeStoredMessage(row)));
  const requestPrefixFingerprint = computeRequestPrefixFingerprint({
    rolePrefixFingerprint: input.rolePrefixFingerprint,
    epochNo,
    summaryHash,
    committedHistoryHash,
  });
  return {
    contextKey: input.contextKey,
    epochNo,
    messages,
    tokenCount,
    summaryMessageId: epoch.summaryMessageId,
    summaryHash,
    committedHistoryHash,
    requestPrefixFingerprint,
  };
}

/** Rebuilds the current epoch prompt and fails loudly on prefix mismatch. */
export function verifyNodeContextRebuild(
  store: NodeContextStore,
  input: PromptStateInput,
): PromptState {
  const state = computePromptState(store, input);
  const epoch = store.getEpoch(input.contextKey, state.epochNo);
  if (epoch !== undefined && epoch.newRequestPrefixFp !== null) {
    if (epoch.newRequestPrefixFp !== state.requestPrefixFingerprint) {
      throw new ContextRebuildError(
        `节点上下文重建前缀指纹不一致（${input.contextKey}#${state.epochNo}）：存储 ${epoch.newRequestPrefixFp}，重算 ${state.requestPrefixFingerprint}；请显式 restart-from-version`,
      );
    }
  }
  return state;
}

export interface AppendMessageParams {
  readonly contextKey: string;
  readonly epochNo: number;
  readonly executionKey: string;
  readonly attemptKey: string;
  readonly attempt: number;
  readonly role: string;
  readonly contentRef: string;
  readonly status?: NodeMessageStatus;
  readonly now?: string;
}

/** NodeContext store port implemented by the SQLite store (Design §8). */
export interface NodeContextStore {
  getContext(contextKey: string): NodeContextRow | undefined;
  getEpoch(contextKey: string, epochNo: number): NodeContextEpochRow | undefined;
  listEpochs(contextKey: string): NodeContextEpochRow[];
  ensureEpoch(params: EnsureEpochParams): EnsureEpochResult;
  updateEpochProgress(params: UpdateEpochProgressParams): NodeContextEpochRow;
  appendMessage(params: AppendMessageParams): NodeMessageRow;
  appendMessages(params: readonly AppendMessageParams[]): NodeMessageRow[];
  markAttemptAbandoned(contextKey: string, epochNo: number, attemptKey: string): number;
  listMessages(
    contextKey: string,
    epochNo: number,
    options?: { includeAbandoned?: boolean; attemptKey?: string },
  ): NodeMessageRow[];
  getPromptMessages(contextKey: string, epochNo: number, currentAttemptKey?: string): NodeMessageRow[];
  compactContext(params: CompactContextParams): CompactionResult;
}

interface ContextDbRow {
  context_key: string;
  session_id: string | null;
  run_id: string | null;
  node_id: string;
  current_epoch: number;
  binding_spec_hash: string;
  binding_role_prompt_hash: string;
  binding_tool_schema_hash: string;
  created_at: string;
  updated_at: string;
}

interface EpochDbRow {
  context_key: string;
  epoch_no: number;
  binding_json: string;
  status: string;
  archived_covers_seq_json: string | null;
  old_role_prefix_fp: string | null;
  new_role_prefix_fp: string | null;
  old_request_prefix_fp: string | null;
  new_request_prefix_fp: string | null;
  old_tokens: number | null;
  new_tokens: number | null;
  summary_message_id: string | null;
  created_at: string;
}

interface MessageDbRow {
  id: number;
  context_key: string;
  epoch_no: number;
  execution_key: string;
  attempt_key: string;
  attempt: number;
  seq: number;
  role: string;
  content_ref: string;
  status: string;
  created_at: string;
}

function rowToContext(row: ContextDbRow): NodeContextRow {
  parseContextKey(row.context_key);
  return NodeContextSchema.parse({
    contextKey: row.context_key,
    ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
    ...(row.run_id !== null ? { runId: row.run_id } : {}),
    nodeId: row.node_id,
    currentEpoch: row.current_epoch,
    binding: {
      specHash: row.binding_spec_hash,
      rolePromptHash: row.binding_role_prompt_hash,
      toolSchemaHash: row.binding_tool_schema_hash,
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function rowToEpoch(row: EpochDbRow): NodeContextEpochRow {
  const binding = ContextBindingSchema.parse(JSON.parse(row.binding_json));
  const archivedCoversSeq =
    row.archived_covers_seq_json !== null
      ? ArchivedCoversSeqSchema.parse(JSON.parse(row.archived_covers_seq_json))
      : null;
  return NodeContextEpochSchema.parse({
    contextKey: row.context_key,
    epochNo: row.epoch_no,
    binding,
    status: row.status,
    archivedCoversSeq,
    oldRolePrefixFp: row.old_role_prefix_fp,
    newRolePrefixFp: row.new_role_prefix_fp,
    oldRequestPrefixFp: row.old_request_prefix_fp,
    newRequestPrefixFp: row.new_request_prefix_fp,
    oldTokens: row.old_tokens,
    newTokens: row.new_tokens,
    summaryMessageId: row.summary_message_id,
    createdAt: row.created_at,
  });
}

function rowToMessage(row: MessageDbRow): NodeMessageRow {
  return NodeMessageSchema.parse({
    id: row.id,
    contextKey: row.context_key,
    epochNo: row.epoch_no,
    executionKey: row.execution_key,
    attemptKey: row.attempt_key,
    attempt: row.attempt,
    seq: row.seq,
    role: row.role,
    contentRef: row.content_ref,
    status: row.status,
    createdAt: row.created_at,
  });
}

/**
 * SQLite-backed NodeContext store: creates contexts/epochs, opens a new epoch
 * on binding drift or compaction, appends messages monotonically, marks failed
 * attempts abandoned and verifies prefix fingerprints during rebuild.
 */
export class SqliteNodeContextStore implements NodeContextStore {
  constructor(private readonly owner: SqliteConnectionOwner) {}

  getContext(contextKey: string): NodeContextRow | undefined {
    const parts = parseContextKey(contextKey);
    const row = this.owner
      .prepare('SELECT * FROM node_contexts WHERE context_key = ?')
      .get(parts.contextKey) as ContextDbRow | undefined;
    if (row === undefined) return undefined;
    try {
      return rowToContext(row);
    } catch {
      return undefined;
    }
  }

  getEpoch(contextKey: string, epochNo: number): NodeContextEpochRow | undefined {
    parseContextKey(contextKey);
    const row = this.owner
      .prepare('SELECT * FROM node_context_epochs WHERE context_key = ? AND epoch_no = ?')
      .get(contextKey, epochNo) as EpochDbRow | undefined;
    if (row === undefined) return undefined;
    try {
      return rowToEpoch(row);
    } catch {
      return undefined;
    }
  }

  listEpochs(contextKey: string): NodeContextEpochRow[] {
    parseContextKey(contextKey);
    const rows = this.owner
      .prepare('SELECT * FROM node_context_epochs WHERE context_key = ? ORDER BY epoch_no ASC')
      .all(contextKey) as EpochDbRow[];
    return rows.map(rowToEpoch);
  }

  ensureEpoch(params: EnsureEpochParams): EnsureEpochResult {
    const parts = parseContextKey(params.contextKey);
    const binding = ContextBindingSchema.parse(params.binding);
    const now = params.now ?? new Date().toISOString();
    return this.owner.transaction(() => {
      const existingRow = this.owner
        .prepare('SELECT * FROM node_contexts WHERE context_key = ?')
        .get(parts.contextKey) as ContextDbRow | undefined;
      if (existingRow === undefined) {
        const roleFp = params.rolePrefixFingerprint ?? null;
        const requestFp =
          params.requestPrefixFingerprint ??
          (roleFp !== null ? emptyHistoryRequestFingerprint(roleFp, 1) : null);
        const tokens = params.tokenCount ?? (roleFp !== null ? 0 : null);
        this.owner
          .prepare(
            `INSERT INTO node_contexts
              (context_key, session_id, run_id, node_id, current_epoch,
               binding_spec_hash, binding_role_prompt_hash, binding_tool_schema_hash, created_at, updated_at)
             VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
          )
          .run(
            parts.contextKey,
            parts.kind === 'session' ? parts.scopeId : null,
            parts.kind === 'run' ? parts.scopeId : null,
            parts.nodeId,
            binding.specHash,
            binding.rolePromptHash,
            binding.toolSchemaHash,
            now,
            now,
          );
        this.owner
          .prepare(
            `INSERT INTO node_context_epochs
              (context_key, epoch_no, binding_json, status, new_role_prefix_fp, new_request_prefix_fp, new_tokens, created_at)
             VALUES (?, 1, ?, 'active', ?, ?, ?, ?)`,
          )
          .run(parts.contextKey, JSON.stringify(binding), roleFp, requestFp, tokens, now);
        const context = this.getContext(parts.contextKey)!;
        const epoch = this.getEpoch(parts.contextKey, 1)!;
        return { context, epoch, createdNewEpoch: true, epochCreated: true };
      }

      const existing = rowToContext(existingRow);
      const drifted = !bindingsEqual(existing.binding, binding);
      if (drifted || params.forceNewEpoch === true) {
        const oldEpoch = this.getEpoch(parts.contextKey, existing.currentEpoch);
        const nextEpochNo = existing.currentEpoch + 1;
        const roleFp = params.rolePrefixFingerprint ?? oldEpoch?.newRolePrefixFp ?? null;
        const requestFp =
          params.requestPrefixFingerprint ??
          (roleFp !== null ? emptyHistoryRequestFingerprint(roleFp, nextEpochNo) : null);
        const tokens =
          params.tokenCount ?? (params.rolePrefixFingerprint !== undefined ? 0 : null);
        this.owner
          .prepare(
            `UPDATE node_context_epochs
             SET status = 'archived',
                 old_role_prefix_fp = ?,
                 new_role_prefix_fp = ?,
                 old_request_prefix_fp = ?,
                 new_request_prefix_fp = ?,
                 old_tokens = ?,
                 new_tokens = ?
             WHERE context_key = ? AND epoch_no = ?`,
          )
          .run(
            oldEpoch?.newRolePrefixFp ?? null,
            roleFp,
            oldEpoch?.newRequestPrefixFp ?? null,
            requestFp,
            oldEpoch?.newTokens ?? null,
            tokens,
            parts.contextKey,
            existing.currentEpoch,
          );
        this.owner
          .prepare(
            `UPDATE node_contexts SET current_epoch = ?, binding_spec_hash = ?, binding_role_prompt_hash = ?,
               binding_tool_schema_hash = ?, updated_at = ? WHERE context_key = ?`,
          )
          .run(
            nextEpochNo,
            binding.specHash,
            binding.rolePromptHash,
            binding.toolSchemaHash,
            now,
            parts.contextKey,
          );
        this.owner
          .prepare(
            `INSERT INTO node_context_epochs
              (context_key, epoch_no, binding_json, status, new_role_prefix_fp, new_request_prefix_fp, new_tokens, created_at)
             VALUES (?, ?, ?, 'active', ?, ?, ?, ?)`,
          )
          .run(parts.contextKey, nextEpochNo, JSON.stringify(binding), roleFp, requestFp, tokens, now);
        const context = this.getContext(parts.contextKey)!;
        const epoch = this.getEpoch(parts.contextKey, nextEpochNo)!;
        return { context, epoch, createdNewEpoch: true, epochCreated: false };
      }

      const epoch = this.getEpoch(parts.contextKey, existing.currentEpoch)!;
      return { context: existing, epoch, createdNewEpoch: false, epochCreated: false };
    });
  }

  updateEpochProgress(params: UpdateEpochProgressParams): NodeContextEpochRow {
    parseContextKey(params.contextKey);
    if (!Number.isInteger(params.epochNo) || params.epochNo < 1) {
      throw new ContextKeyError('epochNo 必须是 >= 1 的整数');
    }
    const now = params.now ?? new Date().toISOString();
    return this.owner.transaction(() => {
      const epoch = this.getEpoch(params.contextKey, params.epochNo);
      if (epoch === undefined) {
        throw new ContextKeyError(`节点上下文纪元不存在：${params.contextKey}#${params.epochNo}`);
      }
      if (epoch.status !== 'active') {
        throw new ContextKeyError(
          `纪元 ${params.contextKey}#${params.epochNo} 已归档，不能更新进度`,
        );
      }
      const sets: string[] = [];
      const values: unknown[] = [];
      if (params.rolePrefixFingerprint !== undefined) {
        sets.push('new_role_prefix_fp = ?');
        values.push(params.rolePrefixFingerprint);
      }
      if (params.requestPrefixFingerprint !== undefined) {
        sets.push('new_request_prefix_fp = ?');
        values.push(params.requestPrefixFingerprint);
      }
      if (params.tokenCount !== undefined) {
        if (!Number.isInteger(params.tokenCount) || params.tokenCount < 0) {
          throw new ContextKeyError(`tokenCount 必须是非负整数，收到 ${params.tokenCount}`);
        }
        sets.push('new_tokens = ?');
        values.push(params.tokenCount);
      }
      if (sets.length === 0) return epoch;
      this.owner
        .prepare(
          `UPDATE node_context_epochs SET ${sets.join(', ')} WHERE context_key = ? AND epoch_no = ?`,
        )
        .run(...values, params.contextKey, params.epochNo);
      this.owner
        .prepare('UPDATE node_contexts SET updated_at = ? WHERE context_key = ?')
        .run(now, params.contextKey);
      return this.getEpoch(params.contextKey, params.epochNo)!;
    });
  }

  appendMessage(params: AppendMessageParams): NodeMessageRow {
    return this.owner.transaction(() => this.appendMessageUnsafe(params));
  }

  appendMessages(paramsList: readonly AppendMessageParams[]): NodeMessageRow[] {
    return this.owner.transaction(() =>
      paramsList.map((params) => this.appendMessageUnsafe(params)),
    );
  }

  private appendMessageUnsafe(params: AppendMessageParams): NodeMessageRow {
    const contextParts = parseContextKey(params.contextKey);
    const attempt = parseAttemptKey(params.attemptKey);
    if (attempt.nodeId !== contextParts.nodeId) {
      throw new ContextKeyError(
        `attemptKey 节点 "${attempt.nodeId}" 与 contextKey 节点 "${contextParts.nodeId}" 不一致`,
      );
    }
    if (attempt.executionKey !== params.executionKey) {
      throw new ContextKeyError(
        `attemptKey "${params.attemptKey}" 不属于 executionKey "${params.executionKey}"`,
      );
    }
    if (attempt.attemptNo !== params.attempt) {
      throw new ContextKeyError(
        `attempt 参数 ${params.attempt} 与 attemptKey 后缀 ${attempt.attemptNo} 不一致`,
      );
    }
    if (!Number.isInteger(params.epochNo) || params.epochNo < 1) {
      throw new ContextKeyError('epochNo 必须是 >= 1 的整数');
    }
    const status = params.status ?? 'committed';
    const now = params.now ?? new Date().toISOString();
    const contextRow = this.owner
      .prepare('SELECT current_epoch FROM node_contexts WHERE context_key = ?')
      .get(params.contextKey) as { current_epoch: number } | undefined;
    if (contextRow === undefined) {
      throw new ContextKeyError(`节点上下文不存在：${params.contextKey}`);
    }
    const epochRow = this.owner
      .prepare('SELECT status FROM node_context_epochs WHERE context_key = ? AND epoch_no = ?')
      .get(params.contextKey, params.epochNo) as { status: string } | undefined;
    if (epochRow === undefined) {
      throw new ContextKeyError(`节点上下文纪元不存在：${params.contextKey}#${params.epochNo}`);
    }
    if (epochRow.status !== 'active') {
      throw new ContextKeyError(
        `纪元 ${params.contextKey}#${params.epochNo} 已归档，不能追加消息`,
      );
    }
    const seqRow = this.owner
      .prepare(
        `SELECT COALESCE(MAX(seq), -1) + 1 AS next FROM node_messages
         WHERE context_key = ? AND epoch_no = ?`,
      )
      .get(params.contextKey, params.epochNo) as { next: number };
    const result = this.owner
      .prepare(
        `INSERT INTO node_messages
          (context_key, epoch_no, execution_key, attempt_key, attempt, seq, role, content_ref, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.contextKey,
        params.epochNo,
        params.executionKey,
        params.attemptKey,
        params.attempt,
        seqRow.next,
        params.role,
        params.contentRef,
        status,
        now,
      );
    const row = this.owner
      .prepare('SELECT * FROM node_messages WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as MessageDbRow;
    return rowToMessage(row);
  }

  markAttemptAbandoned(contextKey: string, epochNo: number, attemptKey: string): number {
    const contextParts = parseContextKey(contextKey);
    const attempt = parseAttemptKey(attemptKey);
    if (attempt.nodeId !== contextParts.nodeId) {
      throw new ContextKeyError(
        `attemptKey 节点 "${attempt.nodeId}" 与 contextKey 节点 "${contextParts.nodeId}" 不一致`,
      );
    }
    return this.owner.transaction(() => {
      const contextRow = this.owner
        .prepare('SELECT current_epoch FROM node_contexts WHERE context_key = ?')
        .get(contextKey) as { current_epoch: number } | undefined;
      if (contextRow === undefined) {
        throw new ContextKeyError(`节点上下文不存在：${contextKey}`);
      }
      const epochRow = this.owner
        .prepare('SELECT status FROM node_context_epochs WHERE context_key = ? AND epoch_no = ?')
        .get(contextKey, epochNo) as { status: string } | undefined;
      if (epochRow === undefined) {
        throw new ContextKeyError(`节点上下文纪元不存在：${contextKey}#${epochNo}`);
      }
      if (epochRow.status !== 'active') {
        throw new ContextKeyError(
          `纪元 ${contextKey}#${epochNo} 已归档，不能修改消息状态`,
        );
      }
      const result = this.owner
        .prepare(
          `UPDATE node_messages SET status = 'abandoned'
           WHERE context_key = ? AND epoch_no = ? AND attempt_key = ? AND status = 'committed'
             AND role != 'system'`,
        )
        .run(contextKey, epochNo, attemptKey);
      return Number(result.changes);
    });
  }

  listMessages(
    contextKey: string,
    epochNo: number,
    options: { includeAbandoned?: boolean; attemptKey?: string } = {},
  ): NodeMessageRow[] {
    parseContextKey(contextKey);
    const includeAbandoned = options.includeAbandoned ?? true;
    const conditions = ['context_key = ?', 'epoch_no = ?'];
    const params: unknown[] = [contextKey, epochNo];
    if (!includeAbandoned) conditions.push("status = 'committed'");
    if (options.attemptKey !== undefined) {
      parseAttemptKey(options.attemptKey);
      conditions.push('attempt_key = ?');
      params.push(options.attemptKey);
    }
    const rows = this.owner
      .prepare(
        `SELECT * FROM node_messages WHERE ${conditions.join(' AND ')} ORDER BY seq ASC, id ASC`,
      )
      .all(...params) as MessageDbRow[];
    return rows.map(rowToMessage);
  }

  getPromptMessages(contextKey: string, epochNo: number, currentAttemptKey?: string): NodeMessageRow[] {
    parseContextKey(contextKey);
    if (currentAttemptKey !== undefined) parseAttemptKey(currentAttemptKey);
    const rows = this.owner
      .prepare(
        `SELECT * FROM node_messages
         WHERE context_key = ? AND epoch_no = ? AND status = 'committed'
         ORDER BY seq ASC, id ASC`,
      )
      .all(contextKey, epochNo) as MessageDbRow[];
    return rows.map(rowToMessage);
  }

  compactContext(params: CompactContextParams): CompactionResult {
    const contextParts = parseContextKey(params.contextKey);
    const attempt = parseAttemptKey(params.attemptKey);
    if (attempt.nodeId !== contextParts.nodeId) {
      throw new ContextKeyError(
        `attemptKey 节点 "${attempt.nodeId}" 与 contextKey 节点 "${contextParts.nodeId}" 不一致`,
      );
    }
    if (attempt.executionKey !== params.executionKey) {
      throw new ContextKeyError(
        `attemptKey "${params.attemptKey}" 不属于 executionKey "${params.executionKey}"`,
      );
    }
    if (attempt.attemptNo !== params.attempt) {
      throw new ContextKeyError(
        `attempt 参数 ${params.attempt} 与 attemptKey 后缀 ${attempt.attemptNo} 不一致`,
      );
    }
    if (!Number.isInteger(params.retainedFromSeq) || params.retainedFromSeq < 0) {
      throw new ContextKeyError(`retainedFromSeq 必须是非负整数，收到 ${params.retainedFromSeq}`);
    }
    const now = params.now ?? new Date().toISOString();
    const estimate = params.estimateTokens ?? defaultEstimateTokens;
    return this.owner.transaction(() => {
      const context = this.getContext(params.contextKey);
      if (context === undefined) {
        throw new ContextKeyError(`节点上下文不存在：${params.contextKey}`);
      }
      const oldEpoch = this.getEpoch(params.contextKey, params.epochNo);
      if (oldEpoch === undefined) {
        throw new ContextKeyError(`节点上下文纪元不存在：${params.contextKey}#${params.epochNo}`);
      }
      if (oldEpoch.status !== 'active' || context.currentEpoch !== params.epochNo) {
        throw new ContextKeyError(
          `纪元 ${params.contextKey}#${params.epochNo} 不是当前活动纪元，不能压缩`,
        );
      }
      const baseRoleFp =
        params.rolePrefixFingerprint ??
        oldEpoch.newRolePrefixFp ??
        'sha256:unset-role-prefix';
      const oldRoleFp = params.oldRolePrefixFp ?? oldEpoch.newRolePrefixFp ?? baseRoleFp;
      const newRoleFp = params.newRolePrefixFp ?? baseRoleFp;
      const oldState = computePromptState(this, {
        contextKey: params.contextKey,
        epochNo: params.epochNo,
        rolePrefixFingerprint: oldRoleFp,
        estimateTokens: estimate,
      });
      const allRows = this.listMessages(params.contextKey, params.epochNo, {
        includeAbandoned: true,
      });
      const retainedRows = allRows.filter(
        (row) => row.seq >= params.retainedFromSeq && row.status === 'committed',
      );
      const retainedIds = new Set(retainedRows.map((row) => row.id));
      const archivedRows = allRows.filter((row) => !retainedIds.has(row.id));
      const archivedCoversSeq: ArchivedCoversSeq =
        archivedRows.length > 0
          ? {
              fromSeq: Math.min(...archivedRows.map((row) => row.seq)),
              toSeq: Math.max(...archivedRows.map((row) => row.seq)),
            }
          : { fromSeq: 0, toSeq: 0 };
      const nextEpochNo = params.epochNo + 1;
      if (this.getEpoch(params.contextKey, nextEpochNo) !== undefined) {
        throw new ContextKeyError(`纪元 ${params.contextKey}#${nextEpochNo} 已存在`);
      }
      const binding = params.binding ?? oldEpoch.binding;
      this.owner
        .prepare(
          `UPDATE node_context_epochs
           SET status = 'archived',
               archived_covers_seq_json = ?,
               old_role_prefix_fp = ?,
               new_role_prefix_fp = ?,
               old_request_prefix_fp = ?,
               old_tokens = ?
           WHERE context_key = ? AND epoch_no = ?`,
        )
        .run(
          JSON.stringify(archivedCoversSeq),
          oldRoleFp,
          newRoleFp,
          params.oldRequestPrefixFp ?? oldState.requestPrefixFingerprint,
          params.oldTokenCount ?? oldState.tokenCount,
          params.contextKey,
          params.epochNo,
        );
      this.owner
        .prepare(
          `INSERT INTO node_context_epochs
            (context_key, epoch_no, binding_json, status, new_role_prefix_fp, new_tokens, created_at)
           VALUES (?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(
          params.contextKey,
          nextEpochNo,
          JSON.stringify(binding),
          newRoleFp,
          params.newTokenCount ?? 0,
          now,
        );
      this.owner
        .prepare(
          `UPDATE node_contexts
           SET current_epoch = ?, binding_spec_hash = ?, binding_role_prompt_hash = ?,
               binding_tool_schema_hash = ?, updated_at = ?
           WHERE context_key = ?`,
        )
        .run(
          nextEpochNo,
          binding.specHash,
          binding.rolePromptHash,
          binding.toolSchemaHash,
          now,
          params.contextKey,
        );

      const lastRetained = retainedRows[retainedRows.length - 1];
      const summaryOwner =
        [...retainedRows].reverse().find((row) => row.attemptKey !== params.attemptKey) ?? lastRetained;
      const summaryExecutionKey = summaryOwner?.executionKey ?? params.executionKey;
      const summaryAttemptKey = summaryOwner?.attemptKey ?? params.attemptKey;
      const summaryAttempt = summaryOwner?.attempt ?? params.attempt;
      const summaryRow = this.appendMessageUnsafe({
        contextKey: params.contextKey,
        epochNo: nextEpochNo,
        executionKey: summaryExecutionKey,
        attemptKey: summaryAttemptKey,
        attempt: summaryAttempt,
        role: 'system',
        contentRef: `summary:${params.summary}`,
        status: 'committed',
        now,
      });
      const insertedIds: number[] = [summaryRow.id];
      for (const row of retainedRows) {
        const copied = this.appendMessageUnsafe({
          contextKey: params.contextKey,
          epochNo: nextEpochNo,
          executionKey: row.executionKey,
          attemptKey: row.attemptKey,
          attempt: row.attempt,
          role: row.role,
          contentRef: row.contentRef,
          status: 'committed',
          now,
        });
        insertedIds.push(copied.id);
      }
      const summaryMessageId = String(summaryRow.id);
      this.owner
        .prepare(
          `UPDATE node_context_epochs SET summary_message_id = ? WHERE context_key = ? AND epoch_no = ?`,
        )
        .run(summaryMessageId, params.contextKey, nextEpochNo);
      const newState = computePromptState(this, {
        contextKey: params.contextKey,
        epochNo: nextEpochNo,
        rolePrefixFingerprint: newRoleFp,
        estimateTokens: estimate,
      });
      const newRequestFp = params.newRequestPrefixFp ?? newState.requestPrefixFingerprint;
      const newTokens = params.newTokenCount ?? newState.tokenCount;
      this.owner
        .prepare(
          `UPDATE node_context_epochs
           SET new_request_prefix_fp = ?, new_tokens = ?, old_request_prefix_fp = ?
           WHERE context_key = ? AND epoch_no = ?`,
        )
        .run(
          newRequestFp,
          newTokens,
          params.oldRequestPrefixFp ?? oldState.requestPrefixFingerprint,
          params.contextKey,
          nextEpochNo,
        );
      this.owner
        .prepare(
          `UPDATE node_context_epochs
           SET new_request_prefix_fp = ?, new_tokens = ?
           WHERE context_key = ? AND epoch_no = ?`,
        )
        .run(newRequestFp, newTokens, params.contextKey, params.epochNo);
      const newRows = insertedIds.map((id) => {
        const dbRow = this.owner
          .prepare('SELECT * FROM node_messages WHERE id = ?')
          .get(id) as MessageDbRow;
        return rowToMessage(dbRow);
      });
      return {
        context: this.getContext(params.contextKey)!,
        archivedEpoch: this.getEpoch(params.contextKey, params.epochNo)!,
        epoch: this.getEpoch(params.contextKey, nextEpochNo)!,
        summaryMessage: newRows[0]!,
        retainedMessages: newRows.slice(1),
        archivedCoversSeq,
        summaryMessageId,
      };
    });
  }
}

function emptyHistoryRequestFingerprint(rolePrefixFingerprint: string, epochNo: number): string {
  return computeRequestPrefixFingerprint({
    rolePrefixFingerprint,
    epochNo,
    summaryHash: null,
    committedHistoryHash: hashHistoryMessages([]),
  });
}
