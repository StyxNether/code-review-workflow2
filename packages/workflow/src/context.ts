import { z } from 'zod';
import { IsoDateTimeSchema } from '@cra2/protocol';
import { IDENTIFIER_PATTERN } from './spec.js';
import {
  assertRunId,
  assertSessionId,
  isValidRunId,
  isValidSessionId,
} from './records.js';
import type { SqliteConnectionOwner } from './sqlite.js';

/**
 * Minimal NodeContext port (M1): three-level execution identity
 * (`contextKey` / `executionKey` / `attemptKey`), epoch binding on
 * specHash/rolePromptHash/toolSchemaHash, SQLite row schemas and a read/write
 * store stub. Full append-only semantics/compaction land in M3.
 */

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
  readonly now?: string;
}

export interface EnsureEpochResult {
  readonly context: NodeContextRow;
  readonly epoch: NodeContextEpochRow;
  readonly createdNewEpoch: boolean;
  readonly epochCreated: boolean;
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

/** Minimal NodeContext port implemented by the SQLite store stub. */
export interface NodeContextStore {
  getContext(contextKey: string): NodeContextRow | undefined;
  getEpoch(contextKey: string, epochNo: number): NodeContextEpochRow | undefined;
  ensureEpoch(params: EnsureEpochParams): EnsureEpochResult;
  appendMessage(params: AppendMessageParams): NodeMessageRow;
  markAttemptAbandoned(contextKey: string, epochNo: number, attemptKey: string): number;
  listMessages(
    contextKey: string,
    epochNo: number,
    options?: { includeAbandoned?: boolean; attemptKey?: string },
  ): NodeMessageRow[];
  getPromptMessages(contextKey: string, epochNo: number, currentAttemptKey?: string): NodeMessageRow[];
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
 * SQLite-backed NodeContext store stub (M1): creates contexts/epochs, opens a
 * new epoch on binding drift or force, appends messages monotonically and
 * marks failed attempts abandoned. Compaction/prefix fingerprints are M3.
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

  ensureEpoch(params: EnsureEpochParams): EnsureEpochResult {
    const parts = parseContextKey(params.contextKey);
    const binding = ContextBindingSchema.parse(params.binding);
    const now = params.now ?? new Date().toISOString();
    return this.owner.transaction(() => {
      const existingRow = this.owner
        .prepare('SELECT * FROM node_contexts WHERE context_key = ?')
        .get(parts.contextKey) as ContextDbRow | undefined;
      if (existingRow === undefined) {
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
              (context_key, epoch_no, binding_json, status, created_at)
             VALUES (?, 1, ?, 'active', ?)`,
          )
          .run(parts.contextKey, JSON.stringify(binding), now);
        const context = this.getContext(parts.contextKey)!;
        const epoch = this.getEpoch(parts.contextKey, 1)!;
        return { context, epoch, createdNewEpoch: true, epochCreated: true };
      }

      const existing = rowToContext(existingRow);
      const drifted = !bindingsEqual(existing.binding, binding);
      if (drifted || params.forceNewEpoch === true) {
        const nextEpochNo = existing.currentEpoch + 1;
        this.owner
          .prepare(
            `UPDATE node_context_epochs SET status = 'archived'
             WHERE context_key = ? AND epoch_no = ?`,
          )
          .run(parts.contextKey, existing.currentEpoch);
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
              (context_key, epoch_no, binding_json, status, created_at)
             VALUES (?, ?, ?, 'active', ?)`,
          )
          .run(parts.contextKey, nextEpochNo, JSON.stringify(binding), now);
        const context = this.getContext(parts.contextKey)!;
        const epoch = this.getEpoch(parts.contextKey, nextEpochNo)!;
        return { context, epoch, createdNewEpoch: true, epochCreated: false };
      }

      const epoch = this.getEpoch(parts.contextKey, existing.currentEpoch)!;
      return { context: existing, epoch, createdNewEpoch: false, epochCreated: false };
    });
  }

  appendMessage(params: AppendMessageParams): NodeMessageRow {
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
      throw new ContextKeyError(`epochNo 必须是 >= 1 的整数`);
    }
    const status = params.status ?? 'committed';
    const now = params.now ?? new Date().toISOString();
    return this.owner.transaction(() => {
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
    });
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
        throw new ContextKeyError(`纪元 ${contextKey}#${epochNo} 已归档，不能修改消息状态`);
      }
      const result = this.owner
        .prepare(
          `UPDATE node_messages SET status = 'abandoned'
           WHERE context_key = ? AND epoch_no = ? AND attempt_key = ? AND status = 'committed'`,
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

  /**
   * Logical prompt messages stub: committed history plus messages of the
   * current attempt (in-progress rows), excluding abandoned attempts. Full
   * compaction/prefix logic is completed in M3.
   */
  getPromptMessages(contextKey: string, epochNo: number, currentAttemptKey?: string): NodeMessageRow[] {
    parseContextKey(contextKey);
    // Abandoned attempts never enter prompts; committed rows (including the
    // current attempt's committed rows) are returned in seq order.
    void currentAttemptKey;
    const rows = this.owner
      .prepare(
        `SELECT * FROM node_messages
         WHERE context_key = ? AND epoch_no = ? AND status = 'committed'
         ORDER BY seq ASC, id ASC`,
      )
      .all(contextKey, epochNo) as MessageDbRow[];
    return rows.map(rowToMessage);
  }
}
