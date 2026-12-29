import { createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import { canonicalJson } from '@cra2/protocol';
import {
  BudgetExhaustedError,
  NodeExecutionError,
} from './contracts.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import type { ErrorCategory, NodeBudget, NodeLimits, WorkflowLimits } from './spec.js';

/**
 * Persistent execution primitives (Design §5.4/§10.3): write-ahead attempt &
 * step journal with idempotent replay, approvals consumed exactly once,
 * deletion approvals, shared atomic budget ledger and run locks.
 */

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function id(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

// ---------------------------------------------------------------------------
// Attempts (write-ahead)
// ---------------------------------------------------------------------------

export type AttemptStatus = 'started' | 'completed' | 'failed' | 'abandoned' | 'cancelled';

export interface AttemptRow {
  readonly runId: string;
  readonly attemptKey: string;
  readonly contextKey: string;
  readonly executionKey: string;
  readonly executionNo: number;
  readonly attemptNo: number;
  readonly nodeId: string;
  readonly nodeType: string;
  readonly specHash: string;
  readonly status: AttemptStatus;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly error?: unknown;
  readonly result?: unknown;
  readonly reused?: boolean;
}

interface AttemptDbRow {
  run_id: string;
  attempt_key: string;
  context_key: string;
  execution_key: string;
  execution_no: number;
  attempt_no: number;
  node_id: string;
  node_type: string;
  spec_hash: string;
  status: AttemptStatus;
  started_at: string;
  finished_at: string | null;
  error_json: string | null;
  result_json: string | null;
}

function rowToAttempt(row: AttemptDbRow): AttemptRow {
  return {
    runId: row.run_id,
    attemptKey: row.attempt_key,
    contextKey: row.context_key,
    executionKey: row.execution_key,
    executionNo: row.execution_no,
    attemptNo: row.attempt_no,
    nodeId: row.node_id,
    nodeType: row.node_type,
    specHash: row.spec_hash,
    status: row.status,
    startedAt: row.started_at,
    ...(row.finished_at !== null ? { finishedAt: row.finished_at } : {}),
    ...(row.error_json !== null ? { error: JSON.parse(row.error_json) as unknown } : {}),
    ...(row.result_json !== null ? { result: JSON.parse(row.result_json) as unknown } : {}),
  };
}

export interface BeginAttemptInput {
  readonly runId: string;
  readonly contextKey: string;
  readonly executionKey: string;
  readonly attemptKey: string;
  readonly executionNo: number;
  readonly attemptNo: number;
  readonly nodeId: string;
  readonly nodeType: string;
  readonly specHash: string;
  readonly now?: string;
}

function runStartedAt(recordJson: string): string | undefined {
  try {
    const record = JSON.parse(recordJson) as { startedAt?: unknown };
    return typeof record.startedAt === 'string' ? record.startedAt : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Attempt ledger: every attempt is written before any side effect. Re-entering
 * an existing `started` attempt resumes replay; an already `completed` attempt
 * returns its cached delta so a post-commit crash never repeats side effects.
 */
export class AttemptService {
  constructor(
    private readonly owner: SqliteConnectionOwner,
    private readonly now: () => Date = () => new Date(),
  ) {}

  beginAttempt(input: BeginAttemptInput): AttemptRow {
    const now = input.now ?? this.now().toISOString();
    return this.owner.transaction(() => {
      const existing = this.getAttempt(input.runId, input.attemptKey);
      if (existing !== undefined) {
        if (
          existing.contextKey !== input.contextKey ||
          existing.executionKey !== input.executionKey ||
          existing.executionNo !== input.executionNo ||
          existing.attemptNo !== input.attemptNo ||
          existing.nodeId !== input.nodeId ||
          existing.nodeType !== input.nodeType ||
          existing.specHash !== input.specHash
        ) {
          throw new NodeExecutionError(
            'fatal',
            'attempt_conflict',
            `尝试 ${input.attemptKey} 的身份或 specHash 与已写入记录不一致，拒绝静默复用`,
          );
        }
        if (existing.status === 'completed') return { ...existing, reused: true };
        if (existing.status === 'started') return { ...existing, reused: true };
        throw new NodeExecutionError(
          'fatal',
          'attempt_conflict',
          `尝试 ${input.attemptKey} 已处于终态 ${existing.status}，不能复用；应递增 attemptNo`,
        );
      }
      this.owner
        .prepare(
          `INSERT INTO node_attempts
            (run_id, attempt_key, context_key, execution_key, execution_no, attempt_no, node_id, node_type, spec_hash, status, started_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'started', ?)`,
        )
        .run(
          input.runId,
          input.attemptKey,
          input.contextKey,
          input.executionKey,
          input.executionNo,
          input.attemptNo,
          input.nodeId,
          input.nodeType,
          input.specHash,
          now,
        );
      return this.getAttempt(input.runId, input.attemptKey)!;
    });
  }

  getAttempt(runId: string, attemptKey: string): AttemptRow | undefined {
    const row = this.owner
      .prepare('SELECT * FROM node_attempts WHERE run_id = ? AND attempt_key = ?')
      .get(runId, attemptKey) as AttemptDbRow | undefined;
    return row === undefined ? undefined : rowToAttempt(row);
  }

  listAttempts(runId: string, nodeId?: string): AttemptRow[] {
    const rows =
      nodeId !== undefined
        ? (this.owner
            .prepare(
              'SELECT * FROM node_attempts WHERE run_id = ? AND node_id = ? ORDER BY execution_no ASC, attempt_no ASC',
            )
            .all(runId, nodeId) as AttemptDbRow[])
        : (this.owner
            .prepare('SELECT * FROM node_attempts WHERE run_id = ? ORDER BY execution_no ASC, attempt_no ASC')
            .all(runId) as AttemptDbRow[]);
    return rows.map(rowToAttempt);
  }

  /** Finds the latest unfinished attempt for resume/replay of the same node execution. */
  findStartedAttempt(runId: string, nodeId: string, specHash: string): AttemptRow | undefined {
    const row = this.owner
      .prepare(
        `SELECT * FROM node_attempts
         WHERE run_id = ? AND node_id = ? AND spec_hash = ? AND status = 'started'
         ORDER BY execution_no DESC, attempt_no DESC LIMIT 1`,
      )
      .get(runId, nodeId, specHash) as AttemptDbRow | undefined;
    return row === undefined ? undefined : rowToAttempt(row);
  }

  /** Next executionNo for a node, monotonic against both state count and attempt rows. */
  nextExecutionNo(runId: string, nodeId: string, stateExecutionCount: number): number {
    const row = this.owner
      .prepare(
        'SELECT COALESCE(MAX(execution_no), 0) AS maxNo FROM node_attempts WHERE run_id = ? AND node_id = ?',
      )
      .get(runId, nodeId) as { maxNo: number };
    return Math.max(row.maxNo, stateExecutionCount) + 1;
  }

  /**
   * Highest executionNo used for a session-scoped node context by runs that
   * started before this run. Later runs are ignored so crash-resume replay of
   * an older run keeps the same execution numbers even if newer rounds ran.
   * Standalone run contexts are unique per run, so this returns 0 for them.
   */
  maxExecutionNoInEarlierRuns(contextKey: string, nodeId: string, runId: string): number {
    const current = this.owner
      .prepare('SELECT rowid AS rowId, record_json FROM runs WHERE id = ?')
      .get(runId) as { rowId: number; record_json: string } | undefined;
    if (current === undefined) return 0;
    const currentStarted = runStartedAt(current.record_json) ?? '';
    const rows = this.owner
      .prepare(
        `SELECT a.run_id AS runId, MAX(a.execution_no) AS maxNo, r.rowid AS rowId, r.record_json AS recordJson
         FROM node_attempts a JOIN runs r ON r.id = a.run_id
         WHERE a.context_key = ? AND a.node_id = ? AND a.run_id != ?
         GROUP BY a.run_id, r.rowid, r.record_json`,
      )
      .all(contextKey, nodeId, runId) as Array<{
      runId: string;
      maxNo: number;
      rowId: number;
      recordJson: string;
    }>;
    let max = 0;
    for (const row of rows) {
      const started = runStartedAt(row.recordJson) ?? '';
      const earlier =
        started < currentStarted ||
        (started === currentStarted && row.rowId < current.rowId);
      if (earlier) max = Math.max(max, row.maxNo);
    }
    return max;
  }

  completeAttempt(runId: string, attemptKey: string, result: unknown): void {
    const resultJson = JSON.stringify(result ?? null);
    this.owner.transaction(() => {
      const existing = this.getAttempt(runId, attemptKey);
      if (existing === undefined) {
        throw new NodeExecutionError('fatal', 'attempt_missing', `尝试不存在：${attemptKey}`);
      }
      if (existing.status === 'completed') {
        if (JSON.stringify(existing.result ?? null) !== resultJson) {
          throw new NodeExecutionError(
            'fatal',
            'attempt_conflict',
            `尝试 ${attemptKey} 已完成且结果不同，拒绝覆盖`,
          );
        }
        return;
      }
      if (existing.status !== 'started') {
        throw new NodeExecutionError(
          'fatal',
          'attempt_conflict',
          `尝试 ${attemptKey} 状态为 ${existing.status}，不能标记完成`,
        );
      }
      this.owner
        .prepare(
          `UPDATE node_attempts SET status = 'completed', finished_at = ?, result_json = ?, error_json = NULL
           WHERE run_id = ? AND attempt_key = ? AND status = 'started'`,
        )
        .run(this.now().toISOString(), resultJson, runId, attemptKey);
    });
  }

  failAttempt(
    runId: string,
    attemptKey: string,
    status: Exclude<AttemptStatus, 'started' | 'completed'>,
    error: unknown,
  ): void {
    this.owner
      .prepare(
        `UPDATE node_attempts SET status = ?, finished_at = ?, error_json = ?
         WHERE run_id = ? AND attempt_key = ? AND status = 'started'`,
      )
      .run(status, this.now().toISOString(), JSON.stringify(error ?? null), runId, attemptKey);
  }
}

// ---------------------------------------------------------------------------
// Step journal (write-ahead intents + idempotent replay)
// ---------------------------------------------------------------------------

export type StepStatus = 'intent' | 'completed' | 'failed' | 'interrupted';
export type StepKind = 'llm' | 'tool' | 'approval' | 'node' | 'deletion' | 'commit' | string;

export class StepReplayDriftError extends NodeExecutionError {
  constructor(message: string) {
    super('fatal', 'replay_prefix_drift', message, { retryable: false });
    this.name = 'StepReplayDriftError';
  }
}

export interface StepIdentity {
  readonly runId: string;
  readonly contextKey: string;
  readonly executionKey: string;
  readonly attemptKey: string;
  readonly stepKind: StepKind;
  readonly stepSeq: number;
  readonly callId: string;
}

export interface StepJournalRow {
  readonly id: number;
  readonly runId: string;
  readonly contextKey: string;
  readonly executionKey: string;
  readonly attemptKey: string;
  readonly stepKind: string;
  readonly stepSeq: number;
  readonly callId: string;
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly intent?: unknown;
  readonly result?: unknown;
  readonly resultRef?: string;
  readonly status: StepStatus;
  readonly error?: unknown;
  readonly createdAt: string;
  readonly committedAt?: string;
}

interface StepDbRow {
  id: number;
  run_id: string;
  context_key: string;
  execution_key: string;
  attempt_key: string;
  step_kind: string;
  step_seq: number;
  call_id: string;
  idempotency_key: string;
  request_fingerprint: string;
  intent_json: string | null;
  result_json: string | null;
  result_ref: string | null;
  status: StepStatus;
  error_json: string | null;
  created_at: string;
  committed_at: string | null;
}

function rowToStep(row: StepDbRow): StepJournalRow {
  return {
    id: row.id,
    runId: row.run_id,
    contextKey: row.context_key,
    executionKey: row.execution_key,
    attemptKey: row.attempt_key,
    stepKind: row.step_kind,
    stepSeq: row.step_seq,
    callId: row.call_id,
    idempotencyKey: row.idempotency_key,
    requestFingerprint: row.request_fingerprint,
    ...(row.intent_json !== null ? { intent: JSON.parse(row.intent_json) as unknown } : {}),
    ...(row.result_json !== null ? { result: JSON.parse(row.result_json) as unknown } : {}),
    ...(row.result_ref !== null ? { resultRef: row.result_ref } : {}),
    status: row.status,
    ...(row.error_json !== null ? { error: JSON.parse(row.error_json) as unknown } : {}),
    createdAt: row.created_at,
    ...(row.committed_at !== null ? { committedAt: row.committed_at } : {}),
  };
}

/** Deterministic idempotency key for a persisted step (Design §5.4). */
export function stepIdempotencyKey(identity: StepIdentity): string {
  return `sha256:${sha256(
    canonicalJson([
      identity.runId,
      identity.contextKey,
      identity.executionKey,
      identity.attemptKey,
      identity.stepKind,
      identity.stepSeq,
      identity.callId,
    ]),
  )}`;
}

export class StepJournalService {
  constructor(
    private readonly owner: SqliteConnectionOwner,
    private readonly now: () => Date = () => new Date(),
  ) {}

  getByIdempotencyKey(key: string): StepJournalRow | undefined {
    const row = this.owner
      .prepare('SELECT * FROM step_journal WHERE idempotency_key = ?')
      .get(key) as StepDbRow | undefined;
    return row === undefined ? undefined : rowToStep(row);
  }

  listForAttempt(runId: string, attemptKey: string): StepJournalRow[] {
    const rows = this.owner
      .prepare(
        'SELECT * FROM step_journal WHERE run_id = ? AND attempt_key = ? ORDER BY step_seq ASC, id ASC',
      )
      .all(runId, attemptKey) as StepDbRow[];
    return rows.map(rowToStep);
  }

  listForRun(runId: string): StepJournalRow[] {
    const rows = this.owner
      .prepare('SELECT * FROM step_journal WHERE run_id = ? ORDER BY id ASC')
      .all(runId) as StepDbRow[];
    return rows.map(rowToStep);
  }

  /**
   * Write-ahead intent. If the same idempotency key already exists with a
   * different request fingerprint, replay stops with an explicit non-retryable
   * drift error instead of silently rerunning.
   */
  recordIntent(
    identity: StepIdentity,
    requestFingerprint: string,
    intent?: unknown,
  ): { readonly row: StepJournalRow; readonly existing: boolean } {
    const key = stepIdempotencyKey(identity);
    const now = this.now().toISOString();
    return this.owner.transaction(() => {
      const existing = this.getByIdempotencyKey(key);
      if (existing !== undefined) {
        if (existing.requestFingerprint !== requestFingerprint) {
          throw new StepReplayDriftError(
            `步骤重放请求指纹不一致（${identity.stepKind}#${identity.stepSeq}/${identity.callId}）：前缀或输入已漂移，需显式 restart-from-version`,
          );
        }
        return { row: existing, existing: true };
      }
      this.owner
        .prepare(
          `INSERT INTO step_journal
            (run_id, context_key, execution_key, attempt_key, step_kind, step_seq, call_id,
             idempotency_key, request_fingerprint, intent_json, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'intent', ?)`,
        )
        .run(
          identity.runId,
          identity.contextKey,
          identity.executionKey,
          identity.attemptKey,
          identity.stepKind,
          identity.stepSeq,
          identity.callId,
          key,
          requestFingerprint,
          intent === undefined ? null : JSON.stringify(intent),
          now,
        );
      return { row: this.getByIdempotencyKey(key)!, existing: false };
    });
  }

  /** Commits a step result; repeated commits with identical payload are idempotent. */
  completeStep(
    idempotencyKey: string,
    result: unknown,
    options: { readonly resultRef?: string; readonly now?: string } = {},
  ): StepJournalRow {
    const now = options.now ?? this.now().toISOString();
    const resultJson = JSON.stringify(result ?? null);
    return this.owner.transaction(() => {
      const existing = this.getByIdempotencyKey(idempotencyKey);
      if (existing === undefined) {
        throw new Error(`step_journal 未找到意图记录：${idempotencyKey}`);
      }
      if (existing.status === 'completed') {
        if (existing.requestFingerprint === undefined) return existing;
        if (JSON.stringify(existing.result ?? null) !== resultJson) {
          throw new StepReplayDriftError(`步骤 ${idempotencyKey} 重复提交了不同结果`);
        }
        return existing;
      }
      if (existing.status === 'failed' || existing.status === 'interrupted') {
        throw new StepReplayDriftError(
          `步骤 ${idempotencyKey} 已标记为 ${existing.status}，不能自动重放完成`,
        );
      }
      this.owner
        .prepare(
          `UPDATE step_journal
           SET status = 'completed', result_json = ?, result_ref = ?, committed_at = ?, error_json = NULL
           WHERE idempotency_key = ?`,
        )
        .run(resultJson, options.resultRef ?? null, now, idempotencyKey);
      return this.getByIdempotencyKey(idempotencyKey)!;
    });
  }

  markInterrupted(idempotencyKey: string, error?: unknown): void {
    this.owner
      .prepare(
        `UPDATE step_journal SET status = 'interrupted', error_json = ?
         WHERE idempotency_key = ? AND status = 'intent'`,
      )
      .run(error === undefined ? null : JSON.stringify(error), idempotencyKey);
  }

  markFailed(idempotencyKey: string, error: unknown): void {
    this.owner
      .prepare(
        `UPDATE step_journal SET status = 'failed', error_json = ?
         WHERE idempotency_key = ? AND status IN ('intent', 'interrupted')`,
      )
      .run(JSON.stringify(error ?? null), idempotencyKey);
  }
}

// ---------------------------------------------------------------------------
// Approvals (tool/human, exactly-once consumption)
// ---------------------------------------------------------------------------

export type ApprovalDecisionValue = 'approve' | 'deny';
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';

export interface ApprovalDecisionRecord {
  readonly decision: ApprovalDecisionValue;
  readonly reason?: string;
  readonly actor?: string;
  readonly decidedBy?: string;
  readonly ts: string;
}

export interface ApprovalRow {
  readonly id: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly executionNo: number;
  readonly attemptNo: number;
  readonly toolCallId: string;
  readonly kind: string;
  readonly payload: unknown;
  readonly status: ApprovalStatus;
  readonly decision?: ApprovalDecisionRecord;
  readonly consumedAt?: string;
  readonly createdAt: string;
}

interface ApprovalDbRow {
  id: string;
  run_id: string;
  node_id: string;
  execution_no: number;
  attempt_no: number;
  tool_call_id: string;
  kind: string;
  payload_json: string;
  status: ApprovalStatus;
  decision_json: string | null;
  consumed_at: string | null;
  created_at: string;
}

function rowToApproval(row: ApprovalDbRow): ApprovalRow {
  return {
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    executionNo: row.execution_no,
    attemptNo: row.attempt_no,
    toolCallId: row.tool_call_id,
    kind: row.kind,
    payload: JSON.parse(row.payload_json) as unknown,
    status: row.status,
    ...(row.decision_json !== null
      ? { decision: JSON.parse(row.decision_json) as ApprovalDecisionRecord }
      : {}),
    ...(row.consumed_at !== null ? { consumedAt: row.consumed_at } : {}),
    createdAt: row.created_at,
  };
}

export interface ApprovalRequestInput {
  readonly runId: string;
  readonly nodeId: string;
  readonly executionNo: number;
  readonly attemptNo: number;
  readonly toolCallId: string;
  readonly kind: string;
  readonly payload: unknown;
}

/**
 * Approval resources keyed by (run, node, executionNo, attemptNo, toolCallId).
 * `decide` persists the decision and marks it consumed atomically; repeated
 * decisions are idempotent and return the existing record.
 */
export class ApprovalService {
  constructor(
    private readonly owner: SqliteConnectionOwner,
    private readonly now: () => Date = () => new Date(),
  ) {}

  getOrCreate(input: ApprovalRequestInput): ApprovalRow {
    const now = this.now().toISOString();
    return this.owner.transaction(() => {
      const existing = this.findByKey(
        input.runId,
        input.nodeId,
        input.executionNo,
        input.attemptNo,
        input.toolCallId,
      );
      if (existing !== undefined) return existing;
      const approvalId = id('ap');
      this.owner
        .prepare(
          `INSERT INTO approvals
            (id, run_id, node_id, execution_no, attempt_no, tool_call_id, kind, payload_json, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .run(
          approvalId,
          input.runId,
          input.nodeId,
          input.executionNo,
          input.attemptNo,
          input.toolCallId,
          input.kind,
          JSON.stringify(input.payload ?? null),
          now,
        );
      return this.getById(approvalId)!;
    });
  }

  getById(approvalId: string): ApprovalRow | undefined {
    const row = this.owner
      .prepare('SELECT * FROM approvals WHERE id = ?')
      .get(approvalId) as ApprovalDbRow | undefined;
    return row === undefined ? undefined : rowToApproval(row);
  }

  findByKey(
    runId: string,
    nodeId: string,
    executionNo: number,
    attemptNo: number,
    toolCallId: string,
  ): ApprovalRow | undefined {
    const row = this.owner
      .prepare(
        `SELECT * FROM approvals
         WHERE run_id = ? AND node_id = ? AND execution_no = ? AND attempt_no = ? AND tool_call_id = ?`,
      )
      .get(runId, nodeId, executionNo, attemptNo, toolCallId) as ApprovalDbRow | undefined;
    return row === undefined ? undefined : rowToApproval(row);
  }

  listByRun(runId: string): ApprovalRow[] {
    const rows = this.owner
      .prepare('SELECT * FROM approvals WHERE run_id = ? ORDER BY created_at ASC, id ASC')
      .all(runId) as ApprovalDbRow[];
    return rows.map(rowToApproval);
  }

  /**
   * Persists a decision and marks the approval consumed in one transaction.
   * Duplicate decisions (even with a different value) return the first decision.
   */
  decide(
    approvalId: string,
    decision: { readonly decision: ApprovalDecisionValue; readonly reason?: string; readonly actor?: string },
  ): { readonly row: ApprovalRow; readonly alreadyDecided: boolean } {
    const now = this.now().toISOString();
    return this.owner.transaction(() => {
      const existing = this.getById(approvalId);
      if (existing === undefined) throw new Error(`审批不存在：${approvalId}`);
      if (existing.status !== 'pending') {
        return { row: existing, alreadyDecided: true };
      }
      const record: ApprovalDecisionRecord = {
        decision: decision.decision,
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        ...(decision.actor !== undefined ? { actor: decision.actor } : {}),
        decidedBy: decision.actor ?? 'user',
        ts: now,
      };
      this.owner
        .prepare(
          `UPDATE approvals SET status = ?, decision_json = ?, consumed_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(
          decision.decision === 'approve' ? 'approved' : 'denied',
          JSON.stringify(record),
          now,
          approvalId,
        );
      return { row: this.getById(approvalId)!, alreadyDecided: false };
    });
  }

  /** Marks an already decided pending row consumed (idempotent). */
  markConsumed(approvalId: string): ApprovalRow {
    const now = this.now().toISOString();
    this.owner
      .prepare(
        `UPDATE approvals SET consumed_at = COALESCE(consumed_at, ?) WHERE id = ?`,
      )
      .run(now, approvalId);
    return this.getById(approvalId)!;
  }
}

// ---------------------------------------------------------------------------
// Deletion approvals (independent resources, Design §5.5)
// ---------------------------------------------------------------------------

export type DeletionStatus = 'pending' | 'approved' | 'denied';

export interface DeletionApprovalRow {
  readonly id: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly reason: string;
  readonly findingId?: string;
  readonly executionKey?: string;
  readonly attemptKey?: string;
  readonly status: DeletionStatus;
  readonly decision?: ApprovalDecisionRecord;
  readonly appliedAt?: string;
  readonly appliedVersion?: string;
  readonly createdAt: string;
}

interface DeletionDbRow {
  id: string;
  run_id: string;
  node_id: string;
  path: string;
  sha256: string;
  size: number;
  reason: string;
  finding_id: string | null;
  execution_key: string | null;
  attempt_key: string | null;
  status: DeletionStatus;
  decision_json: string | null;
  applied_at: string | null;
  applied_version: string | null;
  created_at: string;
}

function rowToDeletion(row: DeletionDbRow): DeletionApprovalRow {
  return {
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    path: row.path,
    sha256: row.sha256,
    size: row.size,
    reason: row.reason,
    ...(row.finding_id !== null ? { findingId: row.finding_id } : {}),
    ...(row.execution_key !== null ? { executionKey: row.execution_key } : {}),
    ...(row.attempt_key !== null ? { attemptKey: row.attempt_key } : {}),
    status: row.status,
    ...(row.decision_json !== null
      ? { decision: JSON.parse(row.decision_json) as ApprovalDecisionRecord }
      : {}),
    ...(row.applied_at !== null ? { appliedAt: row.applied_at } : {}),
    ...(row.applied_version !== null ? { appliedVersion: row.applied_version } : {}),
    createdAt: row.created_at,
  };
}

export interface ProposeDeletionInput {
  readonly runId: string;
  readonly nodeId: string;
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly reason: string;
  readonly findingId?: string;
  readonly executionKey?: string;
  readonly attemptKey?: string;
}

export class DeletionApprovalService {
  constructor(
    private readonly owner: SqliteConnectionOwner,
    private readonly now: () => Date = () => new Date(),
  ) {}

  propose(input: ProposeDeletionInput): DeletionApprovalRow {
    const now = this.now().toISOString();
    return this.owner.transaction(() => {
      const existing = this.owner
        .prepare(
          `SELECT * FROM deletion_approvals
           WHERE run_id = ? AND node_id = ? AND path = ? AND status = 'pending'
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(input.runId, input.nodeId, input.path) as DeletionDbRow | undefined;
      if (existing !== undefined) return rowToDeletion(existing);
      const approvalId = id('del');
      this.owner
        .prepare(
          `INSERT INTO deletion_approvals
            (id, run_id, node_id, path, sha256, size, reason, finding_id, execution_key, attempt_key, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .run(
          approvalId,
          input.runId,
          input.nodeId,
          input.path,
          input.sha256,
          input.size,
          input.reason,
          input.findingId ?? null,
          input.executionKey ?? null,
          input.attemptKey ?? null,
          now,
        );
      return this.getById(approvalId)!;
    });
  }

  getById(approvalId: string): DeletionApprovalRow | undefined {
    const row = this.owner
      .prepare('SELECT * FROM deletion_approvals WHERE id = ?')
      .get(approvalId) as DeletionDbRow | undefined;
    return row === undefined ? undefined : rowToDeletion(row);
  }

  listByRun(runId: string): DeletionApprovalRow[] {
    const rows = this.owner
      .prepare('SELECT * FROM deletion_approvals WHERE run_id = ? ORDER BY created_at ASC, id ASC')
      .all(runId) as DeletionDbRow[];
    return rows.map(rowToDeletion);
  }

  decide(
    approvalId: string,
    decision: { readonly decision: ApprovalDecisionValue; readonly reason?: string; readonly actor?: string },
  ): { readonly row: DeletionApprovalRow; readonly alreadyDecided: boolean } {
    const now = this.now().toISOString();
    return this.owner.transaction(() => {
      const existing = this.getById(approvalId);
      if (existing === undefined) throw new Error(`删除审批不存在：${approvalId}`);
      if (existing.status !== 'pending') return { row: existing, alreadyDecided: true };
      const record: ApprovalDecisionRecord = {
        decision: decision.decision,
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        ...(decision.actor !== undefined ? { actor: decision.actor } : {}),
        decidedBy: decision.actor ?? 'user',
        ts: now,
      };
      this.owner
        .prepare(
          `UPDATE deletion_approvals SET status = ?, decision_json = ? WHERE id = ? AND status = 'pending'`,
        )
        .run(decision.decision === 'approve' ? 'approved' : 'denied', JSON.stringify(record), approvalId);
      return { row: this.getById(approvalId)!, alreadyDecided: false };
    });
  }

  /** Marks an approved deletion as applied exactly once. Returns false when already applied. */
  markApplied(approvalId: string, versionName: string): boolean {
    const now = this.now().toISOString();
    return this.owner.transaction(() => {
      const existing = this.getById(approvalId);
      if (existing === undefined) throw new Error(`删除审批不存在：${approvalId}`);
      if (existing.status !== 'approved') {
        throw new Error(`删除审批 ${approvalId} 状态为 ${existing.status}，只有 approved 才能应用`);
      }
      if (existing.appliedAt !== undefined) return false;
      const versionRow = this.owner
        .prepare('SELECT manifest_json FROM code_versions WHERE run_id = ? AND version_name = ?')
        .get(existing.runId, versionName) as { manifest_json: string } | undefined;
      if (versionRow === undefined) {
        throw new Error(`删除审批 ${approvalId} 目标版本不存在：${versionName}`);
      }
      let manifestFiles: Array<{ path?: unknown }> = [];
      try {
        const parsed = JSON.parse(versionRow.manifest_json) as { files?: Array<{ path?: unknown }> };
        manifestFiles = Array.isArray(parsed.files) ? parsed.files : [];
      } catch {
        throw new Error(`删除审批 ${approvalId} 目标版本 manifest 损坏：${versionName}`);
      }
      if (manifestFiles.some((file) => file.path === existing.path)) {
        throw new Error(
          `删除审批 ${approvalId} 目标版本 ${versionName} 仍包含待删除路径 ${existing.path}`,
        );
      }
      this.owner
        .prepare(
          `UPDATE deletion_approvals SET applied_at = ?, applied_version = ?
           WHERE id = ? AND applied_at IS NULL`,
        )
        .run(now, versionName, approvalId);
      return true;
    });
  }
}

// ---------------------------------------------------------------------------
// Shared budget ledger (atomic reserve + settle, Design §5.3)
// ---------------------------------------------------------------------------

export type BudgetKind = 'tokens' | 'tool_rounds' | 'node_executions';

export interface BudgetLimits {
  readonly maxTokens?: number;
  readonly maxToolRounds?: number;
  readonly maxNodeExecutions?: number;
}

export interface BudgetSnapshot {
  readonly maxTokens?: number;
  readonly maxToolRounds?: number;
  readonly maxNodeExecutions?: number;
  readonly reservedTokens: number;
  readonly spentTokens: number;
  readonly toolRounds: number;
  readonly nodeExecutions: number;
  readonly exhausted: boolean;
}

export interface BudgetReservation {
  readonly id: string;
  readonly kind: BudgetKind;
  readonly amount: number;
  readonly status: 'held' | 'settled' | 'released';
}

export interface BudgetPort {
  reserve(input: {
    readonly kind: BudgetKind;
    readonly amount: number;
    readonly idempotencyKey?: string;
  }): BudgetReservation;
  settle(reservationId: string, actual: number): void;
  release(reservationId: string): void;
  snapshot(): BudgetSnapshot;
  checkHeadroom(kind: BudgetKind, amount: number): void;
}

interface ReservationDbRow {
  id: string;
  run_id: string;
  scope_kind: string;
  scope_id: string;
  kind: BudgetKind;
  amount: number;
  status: 'held' | 'settled' | 'released';
  idempotency_key: string | null;
  created_at: string;
  settled_at: string | null;
}

const ROOT_SCOPE = { kind: 'run', id: 'root' } as const;

function normalizeLimit(value: number | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} 必须是非负整数，收到 ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * SQLite-backed atomic budget ledger shared across parallel branches,
 * subworkflows, plan child runs and memory/compaction calls. Reservations are
 * persisted before work starts; settlement records actual usage and refunds
 * the unused reservation; exhaustion raises non-retryable BudgetExhaustedError.
 */
export class SharedBudgetLedger implements BudgetPort {
  private readonly runId: string;
  private readonly limits: BudgetLimits;
  private exhaustedFlag = false;

  constructor(
    private readonly owner: SqliteConnectionOwner,
    runId: string,
    limits: BudgetLimits,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.runId = runId;
    this.limits = {
      ...(limits.maxTokens !== undefined
        ? { maxTokens: normalizeLimit(limits.maxTokens, 'maxTokens') }
        : {}),
      ...(limits.maxToolRounds !== undefined
        ? { maxToolRounds: normalizeLimit(limits.maxToolRounds, 'maxToolRounds') }
        : {}),
      ...(limits.maxNodeExecutions !== undefined
        ? { maxNodeExecutions: normalizeLimit(limits.maxNodeExecutions, 'maxNodeExecutions') }
        : {}),
    };
    this.ensureRow();
  }

  private ensureRow(): void {
    const now = this.now().toISOString();
    this.owner.transaction(() => {
      const row = this.owner
        .prepare(
          'SELECT * FROM budget_ledger WHERE run_id = ? AND scope_kind = ? AND scope_id = ?',
        )
        .get(this.runId, ROOT_SCOPE.kind, ROOT_SCOPE.id) as
        | {
            max_tokens: number | null;
            max_tool_rounds: number | null;
            max_node_executions: number | null;
          }
        | undefined;
      if (row === undefined) {
        this.owner
          .prepare(
            `INSERT INTO budget_ledger
              (run_id, scope_kind, scope_id, max_tokens, max_tool_rounds, max_node_executions, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            this.runId,
            ROOT_SCOPE.kind,
            ROOT_SCOPE.id,
            this.limits.maxTokens ?? null,
            this.limits.maxToolRounds ?? null,
            this.limits.maxNodeExecutions ?? null,
            now,
          );
      } else {
        const tightened = {
          max_tokens: minLimit(row.max_tokens, this.limits.maxTokens),
          max_tool_rounds: minLimit(row.max_tool_rounds, this.limits.maxToolRounds),
          max_node_executions: minLimit(
            row.max_node_executions,
            this.limits.maxNodeExecutions,
          ),
        };
        this.owner
          .prepare(
            `UPDATE budget_ledger SET max_tokens = ?, max_tool_rounds = ?, max_node_executions = ?, updated_at = ?
             WHERE run_id = ? AND scope_kind = ? AND scope_id = ?`,
          )
          .run(
            tightened.max_tokens,
            tightened.max_tool_rounds,
            tightened.max_node_executions,
            now,
            this.runId,
            ROOT_SCOPE.kind,
            ROOT_SCOPE.id,
          );
      }
    });
  }

  private ledgerRow(): {
    max_tokens: number | null;
    max_tool_rounds: number | null;
    max_node_executions: number | null;
    reserved_tokens: number;
    spent_tokens: number;
    tool_rounds: number;
    node_executions: number;
  } {
    return this.owner
      .prepare(
        `SELECT max_tokens, max_tool_rounds, max_node_executions, reserved_tokens, spent_tokens, tool_rounds, node_executions
         FROM budget_ledger WHERE run_id = ? AND scope_kind = ? AND scope_id = ?`,
      )
      .get(this.runId, ROOT_SCOPE.kind, ROOT_SCOPE.id) as {
      max_tokens: number | null;
      max_tool_rounds: number | null;
      max_node_executions: number | null;
      reserved_tokens: number;
      spent_tokens: number;
      tool_rounds: number;
      node_executions: number;
    };
  }

  private heldFor(kind: BudgetKind): number {
    const row = this.owner
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM budget_reservations
         WHERE run_id = ? AND scope_kind = ? AND scope_id = ? AND kind = ? AND status = 'held'`,
      )
      .get(this.runId, ROOT_SCOPE.kind, ROOT_SCOPE.id, kind) as { total: number };
    return row.total;
  }

  snapshot(): BudgetSnapshot {
    const row = this.ledgerRow();
    const reservedTokens =
      row.reserved_tokens > 0 ? row.reserved_tokens : this.heldFor('tokens');
    return {
      ...(row.max_tokens !== null ? { maxTokens: row.max_tokens } : {}),
      ...(row.max_tool_rounds !== null ? { maxToolRounds: row.max_tool_rounds } : {}),
      ...(row.max_node_executions !== null ? { maxNodeExecutions: row.max_node_executions } : {}),
      reservedTokens,
      spentTokens: row.spent_tokens,
      toolRounds: row.tool_rounds,
      nodeExecutions: row.node_executions,
      exhausted: this.exhaustedFlag,
    };
  }

  checkHeadroom(kind: BudgetKind, amount: number): void {
    this.assertWithinLimits(kind, amount);
  }

  private assertWithinLimits(kind: BudgetKind, amount: number): void {
    const row = this.ledgerRow();
    const held = this.heldFor(kind);
    if (kind === 'tokens' && row.max_tokens !== null) {
      if (row.spent_tokens + held + amount > row.max_tokens) {
        this.exhaustedFlag = true;
        throw new BudgetExhaustedError(
          `token 预算耗尽：已用 ${row.spent_tokens} + 已预占 ${held} + 本次 ${amount} 超过上限 ${row.max_tokens}`,
          { kind, limit: row.max_tokens, spent: row.spent_tokens, held, requested: amount },
        );
      }
    } else if (kind === 'tool_rounds' && row.max_tool_rounds !== null) {
      if (row.tool_rounds + held + amount > row.max_tool_rounds) {
        this.exhaustedFlag = true;
        throw new BudgetExhaustedError(
          `工具轮次预算耗尽：已用 ${row.tool_rounds} + 已预占 ${held} + 本次 ${amount} 超过上限 ${row.max_tool_rounds}`,
          { kind, limit: row.max_tool_rounds, spent: row.tool_rounds, held, requested: amount },
        );
      }
    } else if (kind === 'node_executions' && row.max_node_executions !== null) {
      if (row.node_executions + held + amount > row.max_node_executions) {
        this.exhaustedFlag = true;
        throw new BudgetExhaustedError(
          `节点执行预算耗尽：已用 ${row.node_executions} + 已预占 ${held} + 本次 ${amount} 超过上限 ${row.max_node_executions}`,
          { kind, limit: row.max_node_executions, spent: row.node_executions, held, requested: amount },
        );
      }
    }
  }

  reserve(input: {
    readonly kind: BudgetKind;
    readonly amount: number;
    readonly idempotencyKey?: string;
  }): BudgetReservation {
    if (!Number.isInteger(input.amount) || input.amount < 0) {
      throw new Error(`预算预占金额必须是非负整数，收到 ${JSON.stringify(input.amount)}`);
    }
    const now = this.now().toISOString();
    return this.owner.transaction(() => {
      if (input.idempotencyKey !== undefined) {
        const existing = this.owner
          .prepare(
            'SELECT * FROM budget_reservations WHERE run_id = ? AND idempotency_key = ?',
          )
          .get(this.runId, input.idempotencyKey) as ReservationDbRow | undefined;
        if (existing !== undefined) {
          return { id: existing.id, kind: existing.kind, amount: existing.amount, status: existing.status };
        }
      }
      this.assertWithinLimits(input.kind, input.amount);
      const reservationId = id('br');
      this.owner
        .prepare(
          `INSERT INTO budget_reservations
            (id, run_id, scope_kind, scope_id, kind, amount, status, idempotency_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'held', ?, ?)`,
        )
        .run(
          reservationId,
          this.runId,
          ROOT_SCOPE.kind,
          ROOT_SCOPE.id,
          input.kind,
          input.amount,
          input.idempotencyKey ?? null,
          now,
        );
      if (input.kind === 'tokens') {
        this.owner
          .prepare(
            `UPDATE budget_ledger SET reserved_tokens = reserved_tokens + ?, updated_at = ?
             WHERE run_id = ? AND scope_kind = ? AND scope_id = ?`,
          )
          .run(input.amount, now, this.runId, ROOT_SCOPE.kind, ROOT_SCOPE.id);
      }
      return { id: reservationId, kind: input.kind, amount: input.amount, status: 'held' };
    });
  }

  private getReservation(reservationId: string): ReservationDbRow {
    const row = this.owner
      .prepare('SELECT * FROM budget_reservations WHERE id = ? AND run_id = ?')
      .get(reservationId, this.runId) as ReservationDbRow | undefined;
    if (row === undefined) throw new Error(`预算预占不存在：${reservationId}`);
    return row;
  }

  settle(reservationId: string, actual: number): void {
    if (!Number.isInteger(actual) || actual < 0) {
      throw new Error(`预算结算金额必须是非负整数，收到 ${JSON.stringify(actual)}`);
    }
    const now = this.now().toISOString();
    let exceededMessage: string | undefined;
    this.owner.transaction(() => {
      const reservation = this.getReservation(reservationId);
      if (reservation.status !== 'held') return;
      this.owner
        .prepare(
          `UPDATE budget_reservations SET status = 'settled', amount = ?, settled_at = ? WHERE id = ?`,
        )
        .run(actual, now, reservationId);
      if (reservation.kind === 'tokens') {
        this.owner
          .prepare(
            `UPDATE budget_ledger
             SET reserved_tokens = MAX(0, reserved_tokens - ?), spent_tokens = spent_tokens + ?, updated_at = ?
             WHERE run_id = ? AND scope_kind = ? AND scope_id = ?`,
          )
          .run(reservation.amount, actual, now, this.runId, ROOT_SCOPE.kind, ROOT_SCOPE.id);
        const row = this.ledgerRow();
        if (row.max_tokens !== null && row.spent_tokens > row.max_tokens) {
          this.exhaustedFlag = true;
          exceededMessage = `token 预算实际消耗 ${row.spent_tokens} 超过上限 ${row.max_tokens}`;
        }
      } else if (reservation.kind === 'tool_rounds') {
        this.owner
          .prepare(
            `UPDATE budget_ledger SET tool_rounds = tool_rounds + ?, updated_at = ?
             WHERE run_id = ? AND scope_kind = ? AND scope_id = ?`,
          )
          .run(actual, now, this.runId, ROOT_SCOPE.kind, ROOT_SCOPE.id);
        const row = this.ledgerRow();
        if (row.max_tool_rounds !== null && row.tool_rounds > row.max_tool_rounds) {
          this.exhaustedFlag = true;
          exceededMessage = `工具轮次实际消耗 ${row.tool_rounds} 超过上限 ${row.max_tool_rounds}`;
        }
      } else {
        this.owner
          .prepare(
            `UPDATE budget_ledger SET node_executions = node_executions + ?, updated_at = ?
             WHERE run_id = ? AND scope_kind = ? AND scope_id = ?`,
          )
          .run(actual, now, this.runId, ROOT_SCOPE.kind, ROOT_SCOPE.id);
        const row = this.ledgerRow();
        if (row.max_node_executions !== null && row.node_executions > row.max_node_executions) {
          this.exhaustedFlag = true;
          exceededMessage = `节点执行实际消耗 ${row.node_executions} 超过上限 ${row.max_node_executions}`;
        }
      }
    });
    if (exceededMessage !== undefined) {
      throw new BudgetExhaustedError(exceededMessage);
    }
  }

  release(reservationId: string): void {
    const now = this.now().toISOString();
    this.owner.transaction(() => {
      const reservation = this.getReservation(reservationId);
      if (reservation.status !== 'held') return;
      this.owner
        .prepare(`UPDATE budget_reservations SET status = 'released', settled_at = ? WHERE id = ?`)
        .run(now, reservationId);
      if (reservation.kind === 'tokens') {
        this.owner
          .prepare(
            `UPDATE budget_ledger SET reserved_tokens = MAX(0, reserved_tokens - ?), updated_at = ?
             WHERE run_id = ? AND scope_kind = ? AND scope_id = ?`,
          )
          .run(reservation.amount, now, this.runId, ROOT_SCOPE.kind, ROOT_SCOPE.id);
      }
    });
  }
}

function minLimit(current: number | null, next: number | undefined): number | null {
  if (next === undefined) return current;
  if (current === null) return next;
  return Math.min(current, next);
}

/**
 * Derives a stricter budget view (e.g. subworkflow or plan child run) that
 * reserves through the shared parent ledger while also enforcing local caps.
 */
export class CappedBudget implements BudgetPort {
  private readonly localReserved: Record<BudgetKind, number> = {
    tokens: 0,
    tool_rounds: 0,
    node_executions: 0,
  };
  private readonly localSpent: Record<BudgetKind, number> = {
    tokens: 0,
    tool_rounds: 0,
    node_executions: 0,
  };
  private readonly records = new Map<
    string,
    { kind: BudgetKind; amount: number; status: 'held' | 'settled' | 'released' }
  >();
  private readonly idempotencyMap = new Map<string, string>();
  private localExhausted = false;

  constructor(
    private readonly parent: BudgetPort,
    private readonly caps: BudgetLimits,
  ) {}

  private capFor(kind: BudgetKind): number | undefined {
    return kind === 'tokens'
      ? this.caps.maxTokens
      : kind === 'tool_rounds'
        ? this.caps.maxToolRounds
        : this.caps.maxNodeExecutions;
  }

  snapshot(): BudgetSnapshot {
    const parent = this.parent.snapshot();
    return {
      ...(this.caps.maxTokens !== undefined ? { maxTokens: this.caps.maxTokens } : {}),
      ...(this.caps.maxToolRounds !== undefined ? { maxToolRounds: this.caps.maxToolRounds } : {}),
      ...(this.caps.maxNodeExecutions !== undefined
        ? { maxNodeExecutions: this.caps.maxNodeExecutions }
        : {}),
      reservedTokens: this.localReserved.tokens,
      spentTokens: this.localSpent.tokens,
      toolRounds: this.localSpent.tool_rounds,
      nodeExecutions: this.localSpent.node_executions,
      exhausted: parent.exhausted || this.localExhausted,
    };
  }

  private assertLocal(kind: BudgetKind, amount: number): void {
    const cap = this.capFor(kind);
    if (cap === undefined) return;
    if (this.localSpent[kind] + this.localReserved[kind] + amount > cap) {
      this.localExhausted = true;
      throw new BudgetExhaustedError(
        `子作用域 ${kind} 预算耗尽：已用 ${this.localSpent[kind]} + 已预占 ${this.localReserved[kind]} + 本次 ${amount} 超过上限 ${cap}`,
      );
    }
  }

  reserve(input: {
    readonly kind: BudgetKind;
    readonly amount: number;
    readonly idempotencyKey?: string;
  }): BudgetReservation {
    if (input.idempotencyKey !== undefined) {
      const existingId = this.idempotencyMap.get(input.idempotencyKey);
      if (existingId !== undefined) {
        const existing = this.records.get(existingId);
        if (existing !== undefined) {
          return {
            id: existingId,
            kind: existing.kind,
            amount: existing.amount,
            status: existing.status,
          };
        }
      }
    }
    this.assertLocal(input.kind, input.amount);
    const inner = this.parent.reserve(input);
    const reservationId = `cap_${inner.id}`;
    if (inner.status === 'held') {
      this.localReserved[input.kind] += input.amount;
      this.records.set(reservationId, { kind: input.kind, amount: input.amount, status: 'held' });
    } else {
      if (inner.status === 'settled') this.localSpent[input.kind] += input.amount;
      this.records.set(reservationId, { kind: input.kind, amount: input.amount, status: inner.status });
    }
    if (input.idempotencyKey !== undefined) {
      this.idempotencyMap.set(input.idempotencyKey, reservationId);
    }
    return {
      id: reservationId,
      kind: input.kind,
      amount: input.amount,
      status: inner.status,
    };
  }

  settle(reservationId: string, actual: number): void {
    const local = this.records.get(reservationId);
    if (local === undefined) throw new Error(`子作用域预算预占不存在：${reservationId}`);
    if (local.status !== 'held') return;
    this.localReserved[local.kind] = Math.max(0, this.localReserved[local.kind] - local.amount);
    this.localSpent[local.kind] += actual;
    local.status = 'settled';
    this.parent.settle(reservationId.slice('cap_'.length), actual);
    const cap = this.capFor(local.kind);
    if (cap !== undefined && this.localSpent[local.kind] > cap) {
      this.localExhausted = true;
      throw new BudgetExhaustedError(
        `子作用域 ${local.kind} 实际消耗 ${this.localSpent[local.kind]} 超过上限 ${cap}`,
      );
    }
  }

  release(reservationId: string): void {
    const local = this.records.get(reservationId);
    if (local === undefined || local.status !== 'held') return;
    this.localReserved[local.kind] = Math.max(0, this.localReserved[local.kind] - local.amount);
    local.status = 'released';
    this.parent.release(reservationId.slice('cap_'.length));
  }

  checkHeadroom(kind: BudgetKind, amount: number): void {
    this.assertLocal(kind, amount);
    this.parent.checkHeadroom(kind, amount);
  }
}

/**
 * Limit priority (Design §5.3): effective = min(explicit node, role, spec,
 * config default) for each dimension; missing upper levels inherit downward.
 */
export function resolveEffectiveLimits(input: {
  readonly node?: NodeLimits & NodeBudget;
  readonly role?: { readonly maxToolRounds?: number; readonly maxTotalTokens?: number };
  readonly spec?: WorkflowLimits;
  readonly defaults?: BudgetLimits;
}): {
  readonly maxToolRounds?: number;
  readonly maxTotalTokens?: number;
  readonly timeoutMs?: number;
  readonly maxNodeExecutions?: number;
} {
  const values = (
    dimension: 'maxToolRounds' | 'maxTotalTokens' | 'timeoutMs' | 'maxNodeExecutions',
  ): number | undefined => {
    const raw: Array<number | undefined> = [
      input.node?.[dimension],
      dimension === 'maxTotalTokens' ? input.node?.maxTokens : undefined,
      dimension === 'maxToolRounds' || dimension === 'maxTotalTokens'
        ? input.role?.[dimension]
        : undefined,
      dimension === 'maxToolRounds'
        ? input.spec?.maxToolRounds
        : dimension === 'maxTotalTokens'
          ? input.spec?.maxTotalTokens
          : dimension === 'timeoutMs'
            ? input.spec?.timeoutMs
            : input.spec?.maxNodeExecutions,
      dimension === 'maxNodeExecutions'
        ? input.defaults?.maxNodeExecutions
        : dimension === 'maxToolRounds'
          ? input.defaults?.maxToolRounds
          : dimension === 'maxTotalTokens'
            ? input.defaults?.maxTokens
            : undefined,
    ];
    const candidates: number[] = [];
    for (const value of raw) {
      if (typeof value === 'number' && Number.isFinite(value)) candidates.push(value);
    }
    if (candidates.length === 0) return undefined;
    return Math.min(...candidates);
  };
  const maxToolRounds = values('maxToolRounds');
  const maxTotalTokens = values('maxTotalTokens');
  const timeoutMs = values('timeoutMs');
  const maxNodeExecutions = values('maxNodeExecutions');
  return {
    ...(maxToolRounds !== undefined ? { maxToolRounds } : {}),
    ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxNodeExecutions !== undefined ? { maxNodeExecutions } : {}),
  };
}


// ---------------------------------------------------------------------------
// Run locks
// ---------------------------------------------------------------------------

export class RunLockConflictError extends Error {
  readonly code = 'run_locked';
  constructor(message: string) {
    super(message);
    this.name = 'RunLockConflictError';
  }
}

export interface RunLockRow {
  readonly runId: string;
  readonly ownerId: string;
  readonly acquiredAt: string;
  readonly heartbeatAt: string;
  readonly ownerPid?: number;
  readonly ownerHost?: string;
}

interface StoredRunLockRow {
  run_id: string;
  owner_id: string;
  acquired_at: string;
  heartbeat_at: string;
  owner_pid: number | null;
  owner_host: string | null;
}

/** Returns true when a PID exists on this host (EPERM still means alive). */
function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code =
      error !== null && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
    return code === 'EPERM';
  }
}

/**
 * A lock left by a dead process on the same host is stale immediately, even
 * when its heartbeat is recent (hard crash / power loss), while locks from
 * another host or legacy rows without PID fall back to the heartbeat TTL.
 */
export function isRunLockOwnerDead(
  ownerPid: number | null | undefined,
  ownerHost: string | null | undefined,
): boolean {
  if (ownerPid === null || ownerPid === undefined) return false;
  if (ownerHost === null || ownerHost === undefined) return false;
  if (ownerHost !== os.hostname()) return false;
  return !isProcessAlive(ownerPid);
}

function isDeadSameHostOwner(row: StoredRunLockRow): boolean {
  return isRunLockOwnerDead(row.owner_pid, row.owner_host);
}

function storedLockToRow(row: StoredRunLockRow): RunLockRow {
  return {
    runId: row.run_id,
    ownerId: row.owner_id,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    ...(row.owner_pid !== null && row.owner_pid !== undefined ? { ownerPid: row.owner_pid } : {}),
    ...(row.owner_host !== null && row.owner_host !== undefined ? { ownerHost: row.owner_host } : {}),
  };
}

export class RunLockService {
  constructor(
    private readonly owner: SqliteConnectionOwner,
    private readonly now: () => Date = () => new Date(),
  ) {}

  acquire(runId: string, ownerId: string, ttlMs = 30 * 60 * 1000): RunLockRow {
    const now = this.now();
    const nowIso = now.toISOString();
    const ownerPid = process.pid;
    const ownerHost = os.hostname();
    return this.owner.transaction(() => {
      const row = this.owner
        .prepare('SELECT * FROM run_locks WHERE run_id = ?')
        .get(runId) as StoredRunLockRow | undefined;
      if (row !== undefined) {
        const heartbeat = Date.parse(row.heartbeat_at);
        const staleByHeartbeat = !Number.isFinite(heartbeat) || now.getTime() - heartbeat > ttlMs;
        const stale = staleByHeartbeat || isDeadSameHostOwner(row);
        if (!stale && row.owner_id !== ownerId) {
          throw new RunLockConflictError(
            `run ${runId} 已被 ${row.owner_id} 锁定（心跳 ${row.heartbeat_at}）`,
          );
        }
        this.owner
          .prepare(
            `UPDATE run_locks SET owner_id = ?, owner_pid = ?, owner_host = ?, acquired_at = ?, heartbeat_at = ? WHERE run_id = ?`,
          )
          .run(
            ownerId,
            ownerPid,
            ownerHost,
            row.owner_id === ownerId ? row.acquired_at : nowIso,
            nowIso,
            runId,
          );
      } else {
        this.owner
          .prepare(
            'INSERT INTO run_locks (run_id, owner_id, acquired_at, heartbeat_at, owner_pid, owner_host) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(runId, ownerId, nowIso, nowIso, ownerPid, ownerHost);
      }
      const stored = this.owner
        .prepare('SELECT * FROM run_locks WHERE run_id = ?')
        .get(runId) as StoredRunLockRow;
      return storedLockToRow(stored);
    });
  }

  renew(runId: string, ownerId: string): void {
    const nowIso = this.now().toISOString();
    const result = this.owner
      .prepare('UPDATE run_locks SET heartbeat_at = ? WHERE run_id = ? AND owner_id = ?')
      .run(nowIso, runId, ownerId);
    if (Number(result.changes) === 0) {
      throw new RunLockConflictError(`run ${runId} 的锁不属于 ${ownerId}`);
    }
  }

  release(runId: string, ownerId: string): void {
    this.owner
      .prepare('DELETE FROM run_locks WHERE run_id = ? AND owner_id = ?')
      .run(runId, ownerId);
  }

  get(runId: string): RunLockRow | undefined {
    const row = this.owner
      .prepare('SELECT * FROM run_locks WHERE run_id = ?')
      .get(runId) as StoredRunLockRow | undefined;
    return row === undefined ? undefined : storedLockToRow(row);
  }
}

export function errorCategoryOf(error: unknown): ErrorCategory {
  if (error instanceof NodeExecutionError) return error.category;
  return 'fatal';
}

export function serializeError(error: unknown): {
  code: string;
  message: string;
  retryable?: boolean;
  category?: ErrorCategory;
} {
  if (error instanceof NodeExecutionError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      category: error.category,
    };
  }
  if (error instanceof Error) {
    return { code: 'error', message: error.message, retryable: false, category: 'fatal' };
  }
  return { code: 'error', message: String(error), retryable: false, category: 'fatal' };
}
