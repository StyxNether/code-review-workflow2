import path from 'node:path';
import { z } from 'zod';
import { IsoDateTimeSchema } from '@cra2/protocol';
import { RUN_STATUSES, assertJsonSerializable } from './state.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import { RUN_ID_PATTERN, SESSION_ID_PATTERN } from './records-ids.js';
import {
  readJsonFileSafe,
  readJsonlFile,
  writeJsonAtomic,
  type AtomicWriteOptions,
  type SafeReadResult,
} from './records-io.js';

export * from './records-ids.js';
export * from './records-io.js';
export * from './records-redaction.js';
export * from './records-worklog.js';
export * from './records-events.js';

// ---------------------------------------------------------------------------
// Run record (run.json)
// ---------------------------------------------------------------------------

const RunRecordBaseSchema = z.strictObject({
  recordVersion: z.literal(1),
  id: z.string().regex(RUN_ID_PATTERN, 'runId 格式必须为 r-YYYYMMDD-xxxx'),
  kind: z.string().min(1),
  sessionId: z.string().regex(SESSION_ID_PATTERN, 'sessionId 格式必须为 s-YYYYMMDD-xxxx').optional(),
  parentRunId: z.string().regex(RUN_ID_PATTERN, 'parentRunId 格式必须为 r-YYYYMMDD-xxxx').optional(),
  /** Previous session round run (session lineage, not a run-tree parent). */
  previousRunId: z
    .string()
    .regex(RUN_ID_PATTERN, 'previousRunId 格式必须为 r-YYYYMMDD-xxxx')
    .optional(),
  parentSpecHash: z.string().min(1).optional(),
  planRecordId: z.string().min(1).optional(),
  depth: z.number().int().min(0).optional(),
  interactionMode: z.enum(['interactive', 'non_interactive']).optional(),
  disableExec: z.boolean().optional(),
  status: z.enum(RUN_STATUSES),
  specId: z.string().min(1),
  specRevision: z.string().min(1).optional(),
  specHash: z.string().min(1),
  modelRef: z.string().min(1).optional(),
  startedAt: IsoDateTimeSchema,
  finishedAt: IsoDateTimeSchema.optional(),
  input: z
    .strictObject({
      kind: z.enum(['requirement', 'file', 'existing_code', 'session_message']),
      ref: z.string().min(1),
      sha256: z.string().min(1).optional(),
    })
    .optional(),
  specSnapshotRef: z
    .strictObject({
      kind: z.literal('file'),
      ref: z.string().min(1),
      sha256: z.string().min(1).optional(),
    })
    .optional(),
  usage: z
    .strictObject({
      calls: z.number().int().nonnegative().optional(),
      inputTokens: z.number().int().nonnegative().optional(),
      outputTokens: z.number().int().nonnegative().optional(),
      cachedTokens: z.number().int().nonnegative().optional(),
      reasoningTokens: z.number().int().nonnegative().optional(),
      cacheHitRate: z.number().min(0).max(1).optional(),
    })
    .optional(),
  cache: z
    .strictObject({
      calls: z.number().int().nonnegative().optional(),
      cachedCalls: z.number().int().nonnegative().optional(),
      cachedTokens: z.number().int().nonnegative().optional(),
      cacheHitRate: z.number().min(0).max(1).optional(),
      rolePrefixFingerprints: z.array(z.string().min(1)),
      requestPrefixFingerprints: z.array(z.string().min(1)),
    })
    .optional(),
  budget: z
    .strictObject({
      maxTokens: z.number().int().nonnegative().optional(),
      maxToolRounds: z.number().int().nonnegative().optional(),
      maxNodeExecutions: z.number().int().nonnegative().optional(),
      spentTokens: z.number().int().nonnegative().optional(),
      toolRounds: z.number().int().nonnegative().optional(),
      nodeExecutions: z.number().int().nonnegative().optional(),
    })
    .optional(),
  error: z
    .strictObject({
      code: z.string().min(1),
      message: z.string().min(1),
      retryable: z.boolean().optional(),
    })
    .optional(),
  workspaceId: z.string().min(1).optional(),
});
export type RunRecord = z.infer<typeof RunRecordBaseSchema>;

/** Normalizes legacy session-round records (parentRunId → previousRunId). */
function normalizeLegacyRunRecord(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (
    record.kind === 'session_round' &&
    record.previousRunId === undefined &&
    typeof record.parentRunId === 'string'
  ) {
    const { parentRunId, ...rest } = record;
    return { ...rest, previousRunId: parentRunId };
  }
  return value;
}

export const RunRecordSchema = z.preprocess(normalizeLegacyRunRecord, RunRecordBaseSchema);

export interface CreateRunRecordInput {
  readonly id: string;
  readonly kind: string;
  readonly sessionId?: string;
  readonly parentRunId?: string;
  readonly previousRunId?: string;
  readonly parentSpecHash?: string;
  readonly planRecordId?: string;
  readonly depth?: number;
  readonly interactionMode?: 'interactive' | 'non_interactive';
  readonly disableExec?: boolean;
  readonly status?: RunRecord['status'];
  readonly specId: string;
  readonly specRevision?: string;
  readonly specHash: string;
  readonly modelRef?: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly input?: RunRecord['input'];
  readonly specSnapshotRef?: RunRecord['specSnapshotRef'];
  readonly usage?: RunRecord['usage'];
  readonly cache?: RunRecord['cache'];
  readonly budget?: RunRecord['budget'];
  readonly error?: RunRecord['error'];
  readonly workspaceId?: string;
}

/** Builds and validates a run record; missing status defaults to `queued`. */
export function createRunRecord(input: CreateRunRecordInput): RunRecord {
  const record: Record<string, unknown> = {
    recordVersion: 1,
    id: input.id,
    kind: input.kind,
    status: input.status ?? 'queued',
    specId: input.specId,
    specHash: input.specHash,
    startedAt: input.startedAt ?? new Date().toISOString(),
  };
  for (const key of [
    'sessionId',
    'parentRunId',
    'previousRunId',
    'parentSpecHash',
    'planRecordId',
    'depth',
    'interactionMode',
    'disableExec',
    'specRevision',
    'modelRef',
    'finishedAt',
    'input',
    'specSnapshotRef',
    'usage',
    'cache',
    'budget',
    'error',
    'workspaceId',
  ] as const) {
    if (key === 'parentRunId') {
      // Session rounds use previous_run_id only; never let a legacy record's
      // parentRunId re-enter the run tree on resume/continue finalization.
      if (input.parentRunId !== undefined && input.kind !== 'session_round') {
        record.parentRunId = input.parentRunId;
      }
      continue;
    }
    if (key === 'previousRunId') {
      const previousRunId =
        input.previousRunId ??
        (input.kind === 'session_round' ? input.parentRunId : undefined);
      if (previousRunId !== undefined) record.previousRunId = previousRunId;
      continue;
    }
    if (input[key] !== undefined) record[key] = input[key];
  }
  return RunRecordSchema.parse(record) as RunRecord;
}

/** Parses a run record, throwing ZodError when invalid. */
export function parseRunRecord(input: unknown): RunRecord {
  return RunRecordSchema.parse(input) as RunRecord;
}

/** Atomically writes `run.json` inside the run directory. */
export function writeRunRecord(runDir: string, record: RunRecord, options?: AtomicWriteOptions): void {
  const parsed = RunRecordSchema.parse(record);
  writeJsonAtomic(path.join(runDir, 'run.json'), parsed, options);
}

export type RunLogEventStatus = RunRecord['status'];

// ---------------------------------------------------------------------------
// Degraded run record loading (Design §10.4)
// ---------------------------------------------------------------------------

export interface RunRecordFallbackResult {
  readonly ok: boolean;
  readonly missing: boolean;
  readonly corrupt: boolean;
  readonly degraded: boolean;
  readonly source: 'run.json' | 'log.jsonl' | 'none';
  readonly record?: RunRecord;
  readonly warnings: readonly string[];
  readonly recovered?: {
    readonly id?: string;
    readonly specId?: string;
    readonly specHash?: string;
    readonly status?: RunRecord['status'];
    readonly lastSeq: number;
    readonly entryCount: number;
  };
}

function statusFromEventType(type: string): RunRecord['status'] | undefined {
  switch (type) {
    case 'run.completed':
      return 'completed';
    case 'run.failed':
      return 'failed';
    case 'run.cancelled':
      return 'cancelled';
    case 'run.interrupted':
      return 'interrupted';
    case 'run.started':
      return 'running';
    default:
      return undefined;
  }
}

/**
 * Loads run.json with graceful degradation: when the primary record is
 * missing or corrupt, attempts a read-only recovery summary from log.jsonl
 * and marks the result degraded (never throws).
 */
export function readRunRecordWithFallback(runDir: string): RunRecordFallbackResult {
  const primaryPath = path.join(runDir, 'run.json');
  const safe = readJsonFileSafe<unknown>(primaryPath);
  if (safe.ok) {
    const parsed = RunRecordSchema.safeParse(safe.data);
    if (parsed.success) {
      return {
        ok: true,
        missing: false,
        corrupt: false,
        degraded: false,
        source: 'run.json',
        record: parsed.data as RunRecord,
        warnings: [],
      };
    }
    return degradeFromLog(
      runDir,
      true,
      false,
      [`run.json 结构无效：${parsed.error.issues.map((issue) => issue.message).join('; ')}`],
    );
  }
  return degradeFromLog(runDir, safe.corrupt, safe.missing, [
    `${safe.missing ? 'run.json 缺失' : 'run.json 损坏'}：${safe.error ?? 'unknown'}`,
  ]);
}

function degradeFromLog(
  runDir: string,
  corruptPrimary: boolean,
  missingPrimary: boolean,
  warnings: string[],
): RunRecordFallbackResult {
  const logPath = path.join(runDir, 'log.jsonl');
  const log = readJsonlFile(logPath);
  if (log.corruptLines.length > 0) {
    warnings.push(`log.jsonl 含 ${log.corruptLines.length} 行损坏内容（已忽略）`);
  }
  if (!log.exists || log.entries.length === 0) {
    return {
      ok: false,
      missing: missingPrimary,
      corrupt: corruptPrimary,
      degraded: true,
      source: 'none',
      warnings,
    };
  }
  let id: string | undefined;
  let specId: string | undefined;
  let specHash: string | undefined;
  let status: RunRecord['status'] | undefined;
  let lastSeq = 0;
  for (const raw of log.entries) {
    if (raw === null || typeof raw !== 'object') continue;
    const entry = raw as { seq?: unknown; type?: unknown; data?: unknown };
    if (typeof entry.seq === 'number' && Number.isFinite(entry.seq)) {
      lastSeq = Math.max(lastSeq, entry.seq);
    }
    if (typeof entry.type === 'string') {
      const nextStatus = statusFromEventType(entry.type);
      if (nextStatus !== undefined) status = nextStatus;
      if (entry.type === 'run.started' && entry.data !== null && typeof entry.data === 'object') {
        const data = entry.data as Record<string, unknown>;
        if (typeof data.runId === 'string') id = data.runId;
        if (typeof data.id === 'string' && id === undefined) id = data.id;
        if (typeof data.specId === 'string') specId = data.specId;
        if (typeof data.specHash === 'string') specHash = data.specHash;
      }
    }
  }
  return {
    ok: false,
    missing: missingPrimary,
    corrupt: corruptPrimary,
    degraded: true,
    source: 'log.jsonl',
    warnings,
    recovered: {
      ...(id !== undefined ? { id } : {}),
      ...(specId !== undefined ? { specId } : {}),
      ...(specHash !== undefined ? { specHash } : {}),
      ...(status !== undefined ? { status } : {}),
      lastSeq,
      entryCount: log.entries.length,
    },
  };
}

// ---------------------------------------------------------------------------
// State snapshot
// ---------------------------------------------------------------------------

export const StateSnapshotSchema = z.strictObject({
  snapshotVersion: z.literal(1),
  ts: IsoDateTimeSchema,
  specHash: z.string().min(1).optional(),
  state: z.record(z.string(), z.unknown()),
});
export type StateSnapshot = z.infer<typeof StateSnapshotSchema>;

/** Atomically writes `state.json` for a run. */
export function writeStateSnapshot(
  runDir: string,
  state: Record<string, unknown>,
  options: { specHash?: string; ts?: string; writeOptions?: AtomicWriteOptions } = {},
): StateSnapshot {
  assertJsonSerializable(state, 'state');
  const snapshot: Record<string, unknown> = {
    snapshotVersion: 1,
    ts: options.ts ?? new Date().toISOString(),
    state,
  };
  if (options.specHash !== undefined) snapshot.specHash = options.specHash;
  const parsed = StateSnapshotSchema.parse(snapshot) as StateSnapshot;
  writeJsonAtomic(path.join(runDir, 'state.json'), parsed, options.writeOptions);
  return parsed;
}

/** Reads `state.json` safely with corrupt/missing diagnostics. */
export function readStateSnapshotSafe(runDir: string): SafeReadResult<StateSnapshot> {
  const raw = readJsonFileSafe<unknown>(path.join(runDir, 'state.json'));
  if (!raw.ok) {
    return {
      ok: false,
      missing: raw.missing,
      corrupt: raw.corrupt,
      ...(raw.error !== undefined ? { error: raw.error } : {}),
    };
  }
  const parsed = StateSnapshotSchema.safeParse(raw.data);
  if (!parsed.success) {
    return {
      ok: false,
      missing: false,
      corrupt: true,
      error: parsed.error.issues.map((issue) => issue.message).join('; '),
    };
  }
  return { ok: true, missing: false, corrupt: false, data: parsed.data as StateSnapshot };
}

// ---------------------------------------------------------------------------
// SQLite run record index helpers
// ---------------------------------------------------------------------------

/** Upserts a run record into the SQLite authority index. */
export function indexRunRecord(owner: SqliteConnectionOwner, record: RunRecord): void {
  const parsed = RunRecordSchema.parse(record) as RunRecord;
  owner
    .prepare(
      `INSERT INTO runs (id, session_id, parent_run_id, previous_run_id, status, spec_id, spec_revision, spec_hash, record_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         session_id = excluded.session_id,
         parent_run_id = excluded.parent_run_id,
         previous_run_id = excluded.previous_run_id,
         status = excluded.status,
         spec_id = excluded.spec_id,
         spec_revision = excluded.spec_revision,
         spec_hash = excluded.spec_hash,
         record_json = excluded.record_json,
         updated_at = excluded.updated_at`,
    )
    .run(
      parsed.id,
      parsed.sessionId ?? null,
      parsed.parentRunId ?? null,
      parsed.previousRunId ?? null,
      parsed.status,
      parsed.specId,
      parsed.specRevision ?? null,
      parsed.specHash,
      JSON.stringify(parsed),
      new Date().toISOString(),
    );
}

/** Reads an indexed run record from SQLite, or undefined when absent. */
export function readIndexedRunRecord(owner: SqliteConnectionOwner, runId: string): RunRecord | undefined {
  const row = owner.prepare('SELECT record_json FROM runs WHERE id = ?').get(runId) as
    | { record_json: string }
    | undefined;
  if (row === undefined) return undefined;
  try {
    return RunRecordSchema.parse(JSON.parse(row.record_json)) as RunRecord;
  } catch {
    return undefined;
  }
}

/** Lists indexed run ids from SQLite. */
export function listIndexedRunIds(owner: SqliteConnectionOwner): string[] {
  const rows = owner.prepare('SELECT id FROM runs ORDER BY id ASC').all() as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

export type { RunRecord as RunRecordDto };
