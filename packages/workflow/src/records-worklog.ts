import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { IsoDateTimeSchema } from '@cra2/protocol';
import { ERROR_CATEGORIES, NODE_TYPES } from './spec.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import { RUN_ID_PATTERN, SESSION_ID_PATTERN, RecordIdError } from './records-ids.js';
import { appendJsonLine, readJsonlFile, type JsonlReadResult } from './records-io.js';
import { sanitizeArgsSummary, sanitizeLogText } from './records-redaction.js';

// ---------------------------------------------------------------------------
// WorkLogRecord schema (versioned envelope, Design §10.2)
// ---------------------------------------------------------------------------

export const WORK_LOG_OUTCOMES = [
  'completed',
  'failed',
  'abandoned',
  'interrupted',
  'denied',
  'cancelled',
  'budget_exhausted',
] as const;
export type WorkLogOutcome = (typeof WORK_LOG_OUTCOMES)[number];

export const WORK_LOG_TOOL_STATUSES = ['ok', 'error', 'denied', 'cancelled', 'abandoned'] as const;

const RefSchema = z.strictObject({
  kind: z.string().min(1),
  ref: z.string().min(1),
  sha256: z.string().min(1).optional(),
});

export const WorkLogInputRefSchema = z.strictObject({
  kind: z.enum(['state', 'file', 'artifact', 'memory', 'inline']),
  ref: z.string().min(1),
  sha256: z.string().min(1).optional(),
});

export const WorkLogToolEventSchema = z.strictObject({
  callId: z.string().min(1),
  name: z.string().min(1),
  argsSummary: z.string().max(500),
  status: z.enum(WORK_LOG_TOOL_STATUSES),
  durationMs: z.number().nonnegative(),
  resultRef: z.string().min(1).optional(),
});

export const WorkLogUsageEntrySchema = z.strictObject({
  callIndex: z.number().int().nonnegative(),
  model: z.string().min(1),
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cachedTokens: z.number().int().nonnegative().optional(),
  cacheHitRate: z.number().min(0).max(1).optional(),
  prefixFingerprint: z.string().min(1),
  contextKey: z.string().min(1).optional(),
  executionKey: z.string().min(1).optional(),
  attemptKey: z.string().min(1).optional(),
  epochNo: z.number().int().min(1).optional(),
  role: z.string().min(1).optional(),
  rolePrefixFingerprint: z.string().min(1).optional(),
  requestPrefixFingerprint: z.string().min(1).optional(),
});
export type WorkLogUsageEntry = z.infer<typeof WorkLogUsageEntrySchema>;

/** Maximum stored characters for model text/reasoning excerpts in a WorkLog. */
export const WORK_LOG_MODEL_OUTPUT_MAX_CHARS = 4000;

export const WorkLogModelOutputSchema = z.strictObject({
  /** Final assistant text (sanitized; empty when the model only emitted tool calls). */
  text: z.string(),
  textTruncated: z.boolean().optional(),
  /** Provider-supplied reasoning text; never fabricated when absent. */
  reasoning: z.string().optional(),
  reasoningTruncated: z.boolean().optional(),
});
export type WorkLogModelOutput = z.infer<typeof WorkLogModelOutputSchema>;

function normalizeWorkLogModelOutput(input: WorkLogModelOutput): WorkLogModelOutput {
  const text = sanitizeLogText(input.text);
  const result: Record<string, unknown> = {
    text: text.slice(0, WORK_LOG_MODEL_OUTPUT_MAX_CHARS),
  };
  if (input.textTruncated === true || text.length > WORK_LOG_MODEL_OUTPUT_MAX_CHARS) {
    result.textTruncated = true;
  }
  if (input.reasoning !== undefined) {
    const reasoning = sanitizeLogText(input.reasoning);
    result.reasoning = reasoning.slice(0, WORK_LOG_MODEL_OUTPUT_MAX_CHARS);
    if (input.reasoningTruncated === true || reasoning.length > WORK_LOG_MODEL_OUTPUT_MAX_CHARS) {
      result.reasoningTruncated = true;
    }
  }
  return WorkLogModelOutputSchema.parse(result) as WorkLogModelOutput;
}

/** Sanitizes and truncates model output/reasoning for inclusion in a WorkLog. */
export function createWorkLogModelOutput(input: {
  readonly text?: string;
  readonly reasoning?: string;
}): WorkLogModelOutput | undefined {
  if (input.text === undefined && input.reasoning === undefined) return undefined;
  return normalizeWorkLogModelOutput({
    text: input.text ?? '',
    ...(input.reasoning !== undefined && input.reasoning.length > 0
      ? { reasoning: input.reasoning }
      : {}),
  });
}

const WORKLOG_CONTEXT_KEY_PATTERN = /^(?:r-\d{8}-[a-f0-9]{4}|s-\d{8}-[a-f0-9]{4}):[A-Za-z][A-Za-z0-9_-]*$/;
const WORKLOG_EXECUTION_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*@[1-9]\d{0,14}$/;
const WORKLOG_ATTEMPT_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*@[1-9]\d{0,14}@[1-9]\d{0,14}$/;

function validateWorkLogIdentity(
  record: {
    runId: string;
    sessionId?: string;
    nodeId: string;
    contextKey: string;
    executionKey: string;
    attemptKey: string;
    attempt: number;
  },
  ctx: z.RefinementCtx,
): void {
  const contextMatch = /^([^:]+):([^:]+)$/.exec(record.contextKey);
  if (contextMatch === null) {
    ctx.addIssue({ code: 'custom', path: ['contextKey'], message: 'contextKey 格式无效' });
    return;
  }
  const scopeId = contextMatch[1]!;
  const contextNode = contextMatch[2]!;
  if (scopeId !== record.runId && scopeId !== record.sessionId) {
    ctx.addIssue({
      code: 'custom',
      path: ['contextKey'],
      message: 'contextKey 作用域必须等于 runId 或 sessionId',
    });
  }
  if (contextNode !== record.nodeId) {
    ctx.addIssue({ code: 'custom', path: ['nodeId'], message: 'nodeId 与 contextKey 节点不一致' });
  }
  const executionMatch = /^([^@]+)@([1-9]\d{0,14})$/.exec(record.executionKey);
  if (executionMatch === null || executionMatch[1] !== record.nodeId) {
    ctx.addIssue({
      code: 'custom',
      path: ['executionKey'],
      message: 'executionKey 必须属于当前 nodeId',
    });
  }
  if (!record.attemptKey.startsWith(`${record.executionKey}@`)) {
    ctx.addIssue({
      code: 'custom',
      path: ['attemptKey'],
      message: 'attemptKey 必须以 executionKey@ 开头',
    });
  } else {
    const attemptPart = record.attemptKey.slice(record.executionKey.length + 1);
    if (attemptPart !== String(record.attempt)) {
      ctx.addIssue({
        code: 'custom',
        path: ['attempt'],
        message: 'attempt 必须与 attemptKey 后缀一致',
      });
    }
  }
}

export const WorkLogRecordSchema = z
  .strictObject({
  logVersion: z.literal(1),
  recordId: z.string().min(1),
  ts: IsoDateTimeSchema,
  sessionId: z.string().regex(SESSION_ID_PATTERN, 'sessionId 格式必须为 s-YYYYMMDD-xxxx').optional(),
  runId: z.string().regex(RUN_ID_PATTERN, 'runId 格式必须为 r-YYYYMMDD-xxxx'),
  nodeId: z.string().min(1),
  nodeType: z.enum(NODE_TYPES),
  role: z.string().min(1).optional(),
  contextKey: z.string().regex(WORKLOG_CONTEXT_KEY_PATTERN, 'contextKey 格式无效'),
  executionKey: z.string().regex(WORKLOG_EXECUTION_KEY_PATTERN, 'executionKey 格式无效'),
  attemptKey: z.string().regex(WORKLOG_ATTEMPT_KEY_PATTERN, 'attemptKey 格式无效'),
  attempt: z.number().int().min(1),
  specHash: z.string().min(1),
  rolePromptVersion: z.string().min(1).optional(),
  rolePromptHash: z.string().min(1),
  rolePrefixFingerprint: z.string().min(1),
  inputRefs: z.array(WorkLogInputRefSchema),
  outputRefs: z.array(RefSchema),
  /** Sanitized excerpt of the final model answer / provider reasoning. */
  modelOutput: WorkLogModelOutputSchema.optional(),
  decisions: z.array(
    z.strictObject({
      kind: z.string().min(1),
      detail: z.string(),
      outcome: z.string().min(1).optional(),
      reason: z.string().optional(),
    }),
  ),
  toolEvents: z.array(WorkLogToolEventSchema),
  approvalIds: z.array(z.string().min(1)),
  memory: z.strictObject({
    recalledIds: z.array(z.string().min(1)),
    committedIds: z.array(z.string().min(1)),
  }),
  usage: z.array(WorkLogUsageEntrySchema),
  budgetDelta: z.strictObject({
    reservedTokens: z.number().int().nonnegative().optional(),
    spentTokens: z.number().int().nonnegative().optional(),
    toolRounds: z.number().int().nonnegative().optional(),
    nodeExecutions: z.number().int().nonnegative().optional(),
  }),
  durationMs: z.number().nonnegative(),
  outcome: z.enum(WORK_LOG_OUTCOMES),
  error: z
    .strictObject({
      code: z.string().min(1),
      message: z.string().min(1),
      retryable: z.boolean().optional(),
      category: z.enum(ERROR_CATEGORIES).optional(),
    })
    .optional(),
})
  .superRefine((record, ctx) => {
    validateWorkLogIdentity(record, ctx);
  });
export type WorkLogRecord = z.infer<typeof WorkLogRecordSchema>;

export interface CreateWorkLogRecordInput {
  readonly recordId?: string;
  readonly ts?: string;
  readonly sessionId?: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly nodeType: WorkLogRecord['nodeType'];
  readonly role?: string;
  readonly contextKey: string;
  readonly executionKey: string;
  readonly attemptKey: string;
  readonly attempt: number;
  readonly specHash: string;
  readonly rolePromptVersion?: string;
  readonly rolePromptHash: string;
  readonly rolePrefixFingerprint: string;
  readonly inputRefs?: WorkLogRecord['inputRefs'];
  readonly outputRefs?: WorkLogRecord['outputRefs'];
  readonly modelOutput?: WorkLogRecord['modelOutput'];
  readonly decisions?: WorkLogRecord['decisions'];
  readonly toolEvents?: Array<
    Omit<WorkLogRecord['toolEvents'][number], 'argsSummary'> & { argsSummary: string }
  >;
  readonly approvalIds?: string[];
  readonly memory?: WorkLogRecord['memory'];
  readonly usage?: WorkLogRecord['usage'];
  readonly budgetDelta?: WorkLogRecord['budgetDelta'];
  readonly durationMs?: number;
  readonly outcome: WorkLogRecord['outcome'];
  readonly error?: WorkLogRecord['error'];
}

/** Builds a sanitized, validated immutable WorkLogRecord envelope. */
export function createWorkLogRecord(input: CreateWorkLogRecordInput): WorkLogRecord {
  const record: Record<string, unknown> = {
    logVersion: 1,
    recordId: input.recordId ?? `wl_${randomBytes(6).toString('hex')}`,
    ts: input.ts ?? new Date().toISOString(),
    runId: input.runId,
    nodeId: input.nodeId,
    nodeType: input.nodeType,
    contextKey: input.contextKey,
    executionKey: input.executionKey,
    attemptKey: input.attemptKey,
    attempt: input.attempt,
    specHash: input.specHash,
    rolePromptHash: input.rolePromptHash,
    rolePrefixFingerprint: input.rolePrefixFingerprint,
    inputRefs: (input.inputRefs ?? []).map((ref) => ({ ...ref, ref: sanitizeLogText(ref.ref) })),
    outputRefs: (input.outputRefs ?? []).map((ref) => ({
      ...ref,
      kind: sanitizeLogText(ref.kind),
      ref: sanitizeLogText(ref.ref),
    })),
    decisions: (input.decisions ?? []).map((decision) => ({
      ...decision,
      detail: sanitizeLogText(decision.detail),
      ...(decision.outcome !== undefined ? { outcome: sanitizeLogText(decision.outcome) } : {}),
      ...(decision.reason !== undefined ? { reason: sanitizeLogText(decision.reason) } : {}),
    })),
    toolEvents: (input.toolEvents ?? []).map((event) => ({
      ...event,
      name: sanitizeLogText(event.name),
      argsSummary: sanitizeArgsSummary(event.argsSummary),
      ...(event.resultRef !== undefined ? { resultRef: sanitizeLogText(event.resultRef) } : {}),
    })),
    approvalIds: input.approvalIds ?? [],
    memory: input.memory ?? { recalledIds: [], committedIds: [] },
    usage: input.usage ?? [],
    budgetDelta: input.budgetDelta ?? {},
    durationMs: input.durationMs ?? 0,
    outcome: input.outcome,
  };
  for (const key of [
    'sessionId',
    'role',
    'rolePromptVersion',
    'error',
  ] as const) {
    if (input[key] !== undefined) {
      if (key === 'error' && input.error !== undefined) {
        record.error = {
          ...input.error,
          code: sanitizeLogText(input.error.code),
          message: sanitizeLogText(input.error.message),
        };
      } else {
        record[key] = input[key];
      }
    }
  }
  if (input.modelOutput !== undefined) {
    record.modelOutput = normalizeWorkLogModelOutput(input.modelOutput);
  }
  return WorkLogRecordSchema.parse(record) as WorkLogRecord;
}

/** Parses and validates a WorkLogRecord envelope (strict, versioned). */
export function parseWorkLogRecord(input: unknown): WorkLogRecord {
  return WorkLogRecordSchema.parse(input) as WorkLogRecord;
}

// ---------------------------------------------------------------------------
// WorkLog projections & SQLite index helpers
// ---------------------------------------------------------------------------

const PROJECTION_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*@[1-9]\d*(?:@[1-9]\d*)?$/;

/** Validates an executionKey/attemptKey path segment for projection files. */
export function assertWorkLogKeySegment(key: string): string {
  if (!PROJECTION_KEY_PATTERN.test(key)) {
    throw new RecordIdError(`无效的 worklog 路径片段：${JSON.stringify(key)}`);
  }
  return key;
}

/** Returns the immutable projection path `worklogs/<executionKey>/<attemptKey>.jsonl`. */
export function workLogProjectionPath(runDir: string, executionKey: string, attemptKey: string): string {
  assertWorkLogKeySegment(executionKey);
  assertWorkLogKeySegment(attemptKey);
  if (!attemptKey.startsWith(`${executionKey}@`)) {
    throw new RecordIdError(
      `attemptKey "${attemptKey}" 必须以 executionKey "${executionKey}@" 开头`,
    );
  }
  return path.join(runDir, 'worklogs', executionKey, `${attemptKey}.jsonl`);
}

/** Appends one WorkLogRecord to its immutable JSONL projection. */
export function appendWorkLogProjection(runDir: string, record: WorkLogRecord): void {
  const parsed = WorkLogRecordSchema.parse(record);
  const file = workLogProjectionPath(runDir, parsed.executionKey, parsed.attemptKey);
  appendJsonLine(file, parsed);
}

/** Reads a WorkLog projection JSONL file tolerantly. */
export function readWorkLogProjection(runDir: string, executionKey: string, attemptKey: string): JsonlReadResult {
  const file = workLogProjectionPath(runDir, executionKey, attemptKey);
  return readJsonlFile(file);
}

export interface IndexedWorkLogRow {
  readonly id: number;
  readonly runId: string;
  readonly recordId: string;
  readonly executionKey: string;
  readonly attemptKey: string;
  readonly seq: number;
  readonly outcome: string;
  readonly recordJson: string;
  readonly createdAt: string;
}

/**
 * Inserts a WorkLogRecord into the SQLite authority index. Re-inserting the
 * same recordId with identical JSON is idempotent; conflicting JSON throws.
 */
export function indexWorkLog(owner: SqliteConnectionOwner, record: WorkLogRecord, seq?: number): number {
  const parsed = WorkLogRecordSchema.parse(record);
  const json = JSON.stringify(parsed);
  return owner.transaction(() => {
    const existing = owner
      .prepare('SELECT id, record_json FROM work_logs WHERE record_id = ?')
      .get(parsed.recordId) as { id: number; record_json: string } | undefined;
    if (existing !== undefined) {
      if (existing.record_json === json) return existing.id;
      throw new Error(`work_logs record_id 冲突：${parsed.recordId}`);
    }
    const nextSeqRow = owner
      .prepare('SELECT COALESCE(MAX(seq), -1) + 1 AS next FROM work_logs WHERE run_id = ?')
      .get(parsed.runId) as { next: number };
    const effectiveSeq = seq ?? nextSeqRow.next;
    const seqConflict = owner
      .prepare('SELECT record_id FROM work_logs WHERE run_id = ? AND seq = ?')
      .get(parsed.runId, effectiveSeq) as { record_id: string } | undefined;
    if (seqConflict !== undefined) {
      throw new Error(
        `work_logs run_id/seq 冲突：${parsed.runId}#${effectiveSeq} 已被 ${seqConflict.record_id} 占用`,
      );
    }
    const result = owner
      .prepare(
        `INSERT INTO work_logs (run_id, record_id, execution_key, attempt_key, seq, outcome, record_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        parsed.runId,
        parsed.recordId,
        parsed.executionKey,
        parsed.attemptKey,
        effectiveSeq,
        parsed.outcome,
        json,
        parsed.ts,
      );
    return Number(result.lastInsertRowid);
  });
}

/** Lists indexed WorkLogRecords for a run ordered by (seq, id). */
function workLogOrderParts(executionKey: string, attemptKey: string): [number, number] {
  const executionMatch = /@([1-9]\d*)(?:@|$)/.exec(executionKey);
  const attemptMatch = /@([1-9]\d*)$/.exec(attemptKey);
  return [
    Number(executionMatch?.[1] ?? Number.MAX_SAFE_INTEGER),
    Number(attemptMatch?.[1] ?? Number.MAX_SAFE_INTEGER),
  ];
}

export function listIndexedWorkLogs(owner: SqliteConnectionOwner, runId: string): IndexedWorkLogRow[] {
  const rows = owner
    .prepare(
      `SELECT id, run_id, record_id, execution_key, attempt_key, seq, outcome, record_json, created_at
       FROM work_logs WHERE run_id = ? ORDER BY id ASC`,
    )
    .all(runId) as Array<{
    id: number;
    run_id: string;
    record_id: string;
    execution_key: string;
    attempt_key: string;
    seq: number;
    outcome: string;
    record_json: string;
    created_at: string;
  }>;
  const mapped = rows.map((row) => ({
    id: row.id,
    runId: row.run_id,
    recordId: row.record_id,
    executionKey: row.execution_key,
    attemptKey: row.attempt_key,
    seq: row.seq,
    outcome: row.outcome,
    recordJson: row.record_json,
    createdAt: row.created_at,
  }));
  mapped.sort((left, right) => {
    const [leftExec, leftAttempt] = workLogOrderParts(left.executionKey, left.attemptKey);
    const [rightExec, rightAttempt] = workLogOrderParts(right.executionKey, right.attemptKey);
    if (leftExec !== rightExec) return leftExec - rightExec;
    if (leftAttempt !== rightAttempt) return leftAttempt - rightAttempt;
    if (left.recordId !== right.recordId) return left.recordId < right.recordId ? -1 : 1;
    return left.id - right.id;
  });
  return mapped;
}
