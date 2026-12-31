import { createHash, randomBytes } from 'node:crypto';
import { canonicalJson } from '@cra2/protocol';
import { NodeExecutionError, classifyError } from './contracts.js';
import { redactSecrets, redactSecretsWithStyle } from './redaction.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import type { ErrorCategory } from './spec.js';

const MAX_ERROR_MESSAGE_CHARS = 2000;

/** Canonical JSON equality; key order differences never look like conflicts. */
function sameJsonValue(a: unknown, b: unknown): boolean {
  try {
    return canonicalJson(a ?? null) === canonicalJson(b ?? null);
  } catch {
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  }
}

function assertValidDecision(decision: unknown): asserts decision is ApprovalDecisionValue {
  if (decision !== 'approve' && decision !== 'deny') {
    throw new Error(
      `非法审批决定：${JSON.stringify(decision)}（只允许 approve / deny）`,
    );
  }
}

const SENSITIVE_APPROVAL_KEY =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd)$/i;

/**
 * Recursively masks credentials in approval payloads before persistence and
 * on read (so legacy rows written unredacted are also masked when returned).
 */
export function redactApprovalPayload(value: unknown, seen: Set<object> = new Set()): unknown {
  if (typeof value === 'string') return redactSecretsWithStyle(value, 'memory').text;
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactApprovalPayload(item, seen));
    }
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      result[key] = SENSITIVE_APPROVAL_KEY.test(key)
        ? '[REDACTED]'
        : redactApprovalPayload(entry, seen);
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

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
        if (!sameJsonValue(existing.result ?? null, result ?? null)) {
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
        if (!sameJsonValue(existing.result ?? null, result ?? null)) {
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
    payload: redactApprovalPayload(JSON.parse(row.payload_json) as unknown),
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
    const payload = redactApprovalPayload(input.payload ?? null);
    return this.owner.transaction(() => {
      const existing = this.findByKey(
        input.runId,
        input.nodeId,
        input.executionNo,
        input.attemptNo,
        input.toolCallId,
      );
      if (existing !== undefined) {
        if (existing.kind !== input.kind || !sameJsonValue(existing.payload, payload)) {
          throw new NodeExecutionError(
            'fatal',
            'approval_conflict',
            `审批 ${existing.id} 的 kind/payload 与请求不一致，拒绝静默复用`,
          );
        }
        return existing;
      }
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
          JSON.stringify(payload),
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
    assertValidDecision(decision.decision);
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

  /** Marks an already decided approval consumed (idempotent). */
  markConsumed(approvalId: string): ApprovalRow {
    const now = this.now().toISOString();
    return this.owner.transaction(() => {
      const existing = this.getById(approvalId);
      if (existing === undefined) throw new Error(`审批不存在：${approvalId}`);
      if (existing.status === 'pending') {
        throw new Error(`审批 ${approvalId} 尚未决定（pending），不能标记已消费`);
      }
      if (existing.consumedAt !== undefined) return existing;
      this.owner
        .prepare(`UPDATE approvals SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL`)
        .run(now, approvalId);
      return this.getById(approvalId)!;
    });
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
      const pending = this.owner
        .prepare(
          `SELECT * FROM deletion_approvals
           WHERE run_id = ? AND node_id = ? AND path = ? AND status = 'pending'
           ORDER BY created_at DESC`,
        )
        .all(input.runId, input.nodeId, input.path) as DeletionDbRow[];
      // Reuse only a pending row that matches content hash/size and attempt
      // ownership; reusing a stale row for new content would fail the later
      // hash check forever.
      const existing = pending.find(
        (row) =>
          row.sha256 === input.sha256 &&
          row.size === input.size &&
          (input.executionKey === undefined ||
            (row.execution_key ?? undefined) === input.executionKey) &&
          (input.attemptKey === undefined ||
            (row.attempt_key ?? undefined) === input.attemptKey),
      );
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
    assertValidDecision(decision.decision);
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
// Shared budget ledger (atomic reserve + settle, Design §5.3) — extracted to budget-ledger.ts
// ---------------------------------------------------------------------------

export * from './budget-ledger.js';

// ---------------------------------------------------------------------------
// Run locks — extracted to run-locks.ts
// ---------------------------------------------------------------------------

export * from './run-locks.js';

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
  const classified = classifyError(error);
  const masked = redactSecrets(classified.message);
  const message =
    masked.length > MAX_ERROR_MESSAGE_CHARS
      ? `${masked.slice(0, MAX_ERROR_MESSAGE_CHARS)}…(已截断)`
      : masked;
  return {
    code: redactSecrets(classified.code) || 'error',
    message: message.length > 0 ? message : '未知错误',
    retryable: classified.retryable,
    category: classified.category,
  };
}
