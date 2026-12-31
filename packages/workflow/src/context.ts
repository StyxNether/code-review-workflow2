import {
  computeRequestPrefixFingerprint,
  hashHistoryMessages,
} from './fingerprints.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import {
  ArchivedCoversSeqSchema,
  ContextBindingSchema,
  ContextKeyError,
  NodeContextEpochSchema,
  NodeContextSchema,
  NodeMessageSchema,
  bindingsEqual,
  defaultEstimateTokens,
  parseAttemptKey,
  parseContextKey,
  type AppendMessageParams,
  type CompactContextParams,
  type CompactionResult,
  type EnsureEpochParams,
  type EnsureEpochResult,
  type NodeContextEpochRow,
  type NodeContextRow,
  type NodeContextStore,
  type NodeMessageRow,
  type UpdateEpochProgressParams,
} from './context-types.js';
import {
  computePromptState,
  partitionCompactionRows,
  selectCompactionSummaryOwner,
} from './context-compaction.js';

export * from './context-types.js';
export * from './context-messages.js';
export {
  computePromptState,
  verifyNodeContextRebuild,
  type PromptState,
  type PromptStateInput,
} from './context-compaction.js';

/**
 * Node context store (Design §4.2/§8): three-level execution identity
 * (`contextKey` / `executionKey` / `attemptKey`), epoch binding on
 * specHash/rolePromptHash/toolSchemaHash, append-only messages, compaction
 * into a new epoch (summary + retained tail, never editing old rows) and
 * rebuild verification against the stored request prefix fingerprint.
 */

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
    if (contextRow.current_epoch !== params.epochNo) {
      throw new ContextKeyError(
        `纪元 ${params.contextKey}#${params.epochNo} 不是当前纪元（current=${contextRow.current_epoch}），不能追加消息`,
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

  getPromptMessages(contextKey: string, epochNo: number): NodeMessageRow[] {
    parseContextKey(contextKey);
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
      const { retainedRows, archivedCoversSeq } = partitionCompactionRows(
        allRows,
        params.retainedFromSeq,
      );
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
          archivedCoversSeq === null ? null : JSON.stringify(archivedCoversSeq),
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

      const {
        executionKey: summaryExecutionKey,
        attemptKey: summaryAttemptKey,
        attempt: summaryAttempt,
      } = selectCompactionSummaryOwner(retainedRows, params);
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
