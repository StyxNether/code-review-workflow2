import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { IsoDateTimeSchema } from '@cra2/protocol';
import { ERROR_CATEGORIES, NODE_TYPES } from './spec.js';
import { RUN_STATUSES, assertJsonSerializable } from './state.js';
import { withSqliteRetrySync } from './sqlite.js';
import { WorkflowEventTypeSchema, type WorkflowEventType } from './event-types.js';
import type { SqliteConnectionOwner } from './sqlite.js';

// ---------------------------------------------------------------------------
// Run / session id whitelists
// ---------------------------------------------------------------------------

/** Whitelisted run id format used as a path segment: `r-YYYYMMDD-xxxx`. */
export const RUN_ID_PATTERN = /^r-\d{8}-[a-f0-9]{4}$/;
/** Whitelisted session id format used as a path segment: `s-YYYYMMDD-xxxx`. */
export const SESSION_ID_PATTERN = /^s-\d{8}-[a-f0-9]{4}$/;

export class RecordIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecordIdError';
  }
}

/** Returns true when value is a whitelisted run id. */
export function isValidRunId(value: unknown): value is string {
  return typeof value === 'string' && RUN_ID_PATTERN.test(value);
}

/** Returns true when value is a whitelisted session id. */
export function isValidSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value);
}

/** Throws RecordIdError unless value is a whitelisted run id. */
export function assertRunId(value: unknown): string {
  if (!isValidRunId(value)) {
    throw new RecordIdError(`无效的 runId：${JSON.stringify(value)}（必须匹配 r-YYYYMMDD-xxxx）`);
  }
  return value;
}

/** Throws RecordIdError unless value is a whitelisted session id. */
export function assertSessionId(value: unknown): string {
  if (!isValidSessionId(value)) {
    throw new RecordIdError(`无效的 sessionId：${JSON.stringify(value)}（必须匹配 s-YYYYMMDD-xxxx）`);
  }
  return value;
}

function dateStamp(now: Date): string {
  const year = now.getUTCFullYear().toString().padStart(4, '0');
  const month = (now.getUTCMonth() + 1).toString().padStart(2, '0');
  const day = now.getUTCDate().toString().padStart(2, '0');
  return `${year}${month}${day}`;
}

/** Generates a whitelisted run id (`r-YYYYMMDD-xxxx`) from UTC date + random suffix. */
export function generateRunId(now: Date = new Date(), suffixHex?: string): string {
  const suffix = sanitizeHexSuffix(suffixHex ?? randomBytes(2).toString('hex'));
  return `r-${dateStamp(now)}-${suffix}`;
}

/** Generates a whitelisted session id (`s-YYYYMMDD-xxxx`). */
export function generateSessionId(now: Date = new Date(), suffixHex?: string): string {
  const suffix = sanitizeHexSuffix(suffixHex ?? randomBytes(2).toString('hex'));
  return `s-${dateStamp(now)}-${suffix}`;
}

function sanitizeHexSuffix(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-f0-9]/g, '').slice(0, 4);
  return cleaned.padEnd(4, '0');
}

// ---------------------------------------------------------------------------
// Atomic writes (tmp + fsync + rename with Windows retry)
// ---------------------------------------------------------------------------

export interface AtomicWriteOptions {
  readonly renameSync?: (from: string, to: string) => void;
  readonly sleepSync?: (ms: number) => void;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
}

export class AtomicWriteError extends Error {
  constructor(message: string, cause: unknown) {
    super(message);
    this.name = 'AtomicWriteError';
    this.cause = cause;
  }
}

/**
 * Writes a file atomically: temp file in the same directory, fsync, then
 * rename with EPERM/EBUSY exponential-backoff retry (Design §10.1/§10.3).
 */
export function writeFileAtomic(
  filePath: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  const rename = options.renameSync ?? renameSync;
  const retryOptions = {
    sleepSync: options.sleepSync,
    maxAttempts: options.maxAttempts,
    baseDelayMs: options.baseDelayMs,
    maxDelayMs: options.maxDelayMs,
  };
  const buffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  let fd: number | null = null;
  try {
    withSqliteRetrySync(() => {
      fd = openSync(tempPath, 'w');
      let offset = 0;
      while (offset < buffer.length) {
        const written = writeSync(fd, buffer, offset, buffer.length - offset);
        if (written <= 0) throw new Error('writeSync 未写入任何字节');
        offset += written;
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
    }, retryOptions);
    withSqliteRetrySync(() => rename(tempPath, filePath), retryOptions);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // best-effort cleanup
      }
    }
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // best-effort cleanup
    }
    if (error instanceof Error && error.name === 'SqliteRetryExhaustedError') {
      throw new AtomicWriteError(
        `原子写入 ${path.basename(filePath)} 失败（重命名被占用）：${error.message}`,
        error,
      );
    }
    throw error;
  }
}

/** Serializes a JSON value with stable 2-space formatting and trailing newline. */
export function serializeJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Atomically writes a JSON document. */
export function writeJsonAtomic(filePath: string, value: unknown, options?: AtomicWriteOptions): void {
  writeFileAtomic(filePath, serializeJson(value), options);
}

export interface SafeReadResult<T> {
  readonly ok: boolean;
  readonly missing: boolean;
  readonly corrupt: boolean;
  readonly data?: T;
  readonly error?: string;
}

/** Reads and parses JSON without throwing; reports missing vs corrupt separately. */
export function readJsonFileSafe<T = unknown>(filePath: string): SafeReadResult<T> {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'ENOENT') {
      return { ok: false, missing: true, corrupt: false, error: '文件不存在' };
    }
    return {
      ok: false,
      missing: false,
      corrupt: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    return { ok: true, missing: false, corrupt: false, data: JSON.parse(text) as T };
  } catch (error) {
    return {
      ok: false,
      missing: false,
      corrupt: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// ---------------------------------------------------------------------------
// JSONL projection helpers
// ---------------------------------------------------------------------------

export interface JsonlReadResult {
  readonly exists: boolean;
  readonly entries: unknown[];
  readonly corruptLines: Array<{ line: number; text: string; error: string }>;
  readonly totalLines: number;
}

/** Reads JSONL tolerantly: corrupt lines are collected, never thrown. */
export function readJsonlFile(filePath: string): JsonlReadResult {
  if (!existsSync(filePath)) {
    return { exists: false, entries: [], corruptLines: [], totalLines: 0 };
  }
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    return {
      exists: true,
      entries: [],
      corruptLines: [
        { line: 0, text: '', error: error instanceof Error ? error.message : String(error) },
      ],
      totalLines: 0,
    };
  }
  const lines = text.split(/\r?\n/);
  const entries: unknown[] = [];
  const corruptLines: Array<{ line: number; text: string; error: string }> = [];
  let totalLines = 0;
  lines.forEach((line, index) => {
    if (line.trim().length === 0) return;
    totalLines += 1;
    try {
      entries.push(JSON.parse(line));
    } catch (error) {
      corruptLines.push({
        line: index + 1,
        text: line.slice(0, 200),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
  return { exists: true, entries, corruptLines, totalLines };
}

/** Appends one JSON line to a JSONL file with lock retry. */
export function appendJsonLine(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const line = `${JSON.stringify(value)}\n`;
  withSqliteRetrySync(() => appendFileSync(filePath, line, 'utf8'));
}

// ---------------------------------------------------------------------------
// Run record (run.json)
// ---------------------------------------------------------------------------

export const RunRecordSchema = z.strictObject({
  recordVersion: z.literal(1),
  id: z.string().regex(RUN_ID_PATTERN, 'runId 格式必须为 r-YYYYMMDD-xxxx'),
  kind: z.string().min(1),
  sessionId: z.string().regex(SESSION_ID_PATTERN, 'sessionId 格式必须为 s-YYYYMMDD-xxxx').optional(),
  parentRunId: z.string().regex(RUN_ID_PATTERN, 'parentRunId 格式必须为 r-YYYYMMDD-xxxx').optional(),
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
export type RunRecord = z.infer<typeof RunRecordSchema>;

export interface CreateRunRecordInput {
  readonly id: string;
  readonly kind: string;
  readonly sessionId?: string;
  readonly parentRunId?: string;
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

export interface RunLogEntry {
  readonly seq: number;
  readonly ts: string;
  readonly type: string;
  readonly data?: unknown;
}

export const RunLogEntrySchema = z.strictObject({
  seq: z.number().int().nonnegative(),
  ts: IsoDateTimeSchema,
  type: z.string().min(1),
  data: z.unknown().optional(),
});

/** Appends a validated event line to `log.jsonl`. */
export function appendRunLogEntry(runDir: string, entry: RunLogEntry): void {
  const parsed = RunLogEntrySchema.parse(entry);
  appendJsonLine(path.join(runDir, 'log.jsonl'), parsed);
}

/** Sequential log writer for one run; tracks monotonic seq. */
export class RunLogWriter {
  private nextSeq: number;
  constructor(private readonly runDir: string) {
    const existing = readJsonlFile(path.join(runDir, 'log.jsonl'));
    let maxSeq = -1;
    for (const entry of existing.entries) {
      if (
        entry !== null &&
        typeof entry === 'object' &&
        typeof (entry as { seq?: unknown }).seq === 'number'
      ) {
        maxSeq = Math.max(maxSeq, (entry as { seq: number }).seq);
      }
    }
    this.nextSeq = maxSeq + 1;
  }

  /** Appends an event with the next seq and returns the written entry. */
  append(type: string, data?: unknown, ts: string = new Date().toISOString()): RunLogEntry {
    const entry: RunLogEntry = { seq: this.nextSeq, ts, type, ...(data !== undefined ? { data } : {}) };
    appendRunLogEntry(this.runDir, entry);
    this.nextSeq += 1;
    return entry;
  }

  get lastSeq(): number {
    return this.nextSeq - 1;
  }
}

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

// ---------------------------------------------------------------------------
// Redaction / sanitization
// ---------------------------------------------------------------------------

const SECRET_PATTERN = /sk-[A-Za-z0-9_-]{3,}/g;
// Horizontal whitespace only so an empty value cannot let the match cross a
// newline and consume the next line's text. Keys may be JSON-quoted and values
// may be double/single-quoted (quotes are preserved; quoted values are masked
// as one unit even when they contain spaces).
const KEY_VALUE_SECRET_PATTERN =
  /(["']?)(api[_-]?key|token|secret|password)(["']?)([ \t]*[:=][ \t]*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"',;]+))/gi;

function escapeRegExpPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Masks `sk-*` and `key=value`-style secrets in log/error text. */
export function redactSecrets(text: string): string {
  return text.replace(SECRET_PATTERN, 'sk-***').replace(
    KEY_VALUE_SECRET_PATTERN,
    (
      _match,
      openQuote: string,
      key: string,
      closeQuote: string,
      separator: string,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      bare: string | undefined,
    ) => {
      const original = doubleQuoted ?? singleQuoted ?? bare ?? '';
      // Keep the already-masked `sk-***` token shape used in existing logs.
      const masked = original.startsWith('sk-') ? 'sk-***' : '***';
      const wrapped =
        doubleQuoted !== undefined ? `"${masked}"` : singleQuoted !== undefined ? `'${masked}'` : masked;
      return `${openQuote}${key}${closeQuote}${separator}${wrapped}`;
    },
  );
}

/**
 * Sanitizes log text: masks secrets and replaces the local home directory
 * across raw, slash-normalized and JSON-escaped variants (case-insensitive on
 * Windows).
 */
export function sanitizeLogText(text: string): string {
  let sanitized = redactSecrets(text);
  const home = os.homedir();
  if (home.length > 0) {
    const variants = new Set<string>([
      home,
      home.replace(/\\/g, '/'),
      home.replace(/\//g, '\\'),
      JSON.stringify(home).slice(1, -1),
      JSON.stringify(home.replace(/\\/g, '/')).slice(1, -1),
    ]);
    const flags = process.platform === 'win32' ? 'gi' : 'g';
    for (const variant of variants) {
      if (variant.length <= 2) continue;
      sanitized = sanitized.replace(new RegExp(escapeRegExpPattern(variant), flags), '<home>');
    }
  }
  return sanitized;
}

/** Normalizes a filesystem path for logs/argsSummary (posix separators, no home dir). */
export function normalizeLogPath(value: string): string {
  return sanitizeLogText(value.replace(/\\/g, '/'));
}

/** Truncates argsSummary to <= 500 chars and masks secrets/paths. */
export function sanitizeArgsSummary(args: unknown): string {
  let text: string;
  if (typeof args === 'string') {
    text = args;
  } else {
    try {
      text = JSON.stringify(args ?? null);
    } catch {
      text = String(args);
    }
  }
  text = sanitizeLogText(text);
  return text.length <= 500 ? text : `${text.slice(0, 497)}...`;
}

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

/** Upserts a run record into the SQLite authority index. */
export function indexRunRecord(owner: SqliteConnectionOwner, record: RunRecord): void {
  const parsed = RunRecordSchema.parse(record) as RunRecord;
  owner
    .prepare(
      `INSERT INTO runs (id, session_id, parent_run_id, status, spec_id, spec_revision, spec_hash, record_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         session_id = excluded.session_id,
         parent_run_id = excluded.parent_run_id,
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


// ---------------------------------------------------------------------------
// SQLite-authoritative run events (Design §10.2 / §12)
// ---------------------------------------------------------------------------

export interface RunEventRow {
  readonly runId: string;
  readonly seq: number;
  readonly type: WorkflowEventType;
  readonly data: unknown;
  readonly createdAt: string;
}

/**
 * Appends a run event through the SQLite authority (allocating per-run `seq`
 * inside a write transaction) and then projects the entry to `log.jsonl`.
 */
export function appendRunEvent(
  owner: SqliteConnectionOwner,
  input: {
    readonly runDir: string;
    readonly runId: string;
    readonly sessionId?: string;
    readonly type: WorkflowEventType;
    readonly data?: unknown;
    readonly ts?: string;
  },
): RunLogEntry {
  const runId = assertRunId(input.runId);
  if (input.sessionId !== undefined) assertSessionId(input.sessionId);
  const type = WorkflowEventTypeSchema.parse(input.type);
  const data = input.data ?? null;
  assertJsonSerializable(data, 'event.data');
  const ts = input.ts ?? new Date().toISOString();
  const dataJson = JSON.stringify(data);
  const seq = owner.transaction(() => {
    const next = owner
      .prepare('SELECT COALESCE(MAX(seq), -1) + 1 AS next FROM run_events WHERE run_id = ?')
      .get(runId) as { next: number };
    owner
      .prepare(
        `INSERT INTO run_events (run_id, seq, type, data_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(runId, next.next, type, dataJson, ts);
    return next.next;
  });
  const entry: RunLogEntry = { seq, ts, type, data };
  appendRunLogEntry(input.runDir, entry);
  notifyRunEventListeners({
    runId,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    seq,
    type,
    data,
    ts,
  });
  return entry;
}

/** Persisted run event delivered to in-process listeners (server SSE bridge). */
export interface PersistedRunEvent {
  readonly runId: string;
  readonly sessionId?: string;
  readonly seq: number;
  readonly type: WorkflowEventType;
  readonly data: unknown;
  readonly ts: string;
}

export type RunEventListener = (event: PersistedRunEvent) => void;

const runEventListeners = new Set<RunEventListener>();

/**
 * Subscribes to persisted run events after the SQLite authority and `log.jsonl`
 * projection have both been written. Returns an unsubscribe function.
 */
export function subscribeRunEvents(listener: RunEventListener): () => void {
  runEventListeners.add(listener);
  return () => {
    runEventListeners.delete(listener);
  };
}

function notifyRunEventListeners(event: PersistedRunEvent): void {
  for (const listener of [...runEventListeners]) {
    try {
      listener(event);
    } catch {
      // A broken subscriber must never disrupt event persistence.
    }
  }
}

/** Lists persisted run events for a run ordered by seq (optionally after a cursor). */
export function listRunEventsForRun(
  owner: SqliteConnectionOwner,
  runId: string,
  options: { readonly afterSeq?: number; readonly limit?: number } = {},
): RunEventRow[] {
  const afterSeq = options.afterSeq ?? -1;
  const limitClause =
    options.limit !== undefined ? ` LIMIT ${Math.max(0, Math.floor(options.limit))}` : '';
  const rows = owner
    .prepare(
      `SELECT run_id, seq, type, data_json, created_at FROM run_events
       WHERE run_id = ? AND seq > ? ORDER BY seq ASC${limitClause}`,
    )
    .all(runId, afterSeq) as Array<{
    run_id: string;
    seq: number;
    type: string;
    data_json: string;
    created_at: string;
  }>;
  return rows.map((row) => ({
    runId: row.run_id,
    seq: row.seq,
    type: WorkflowEventTypeSchema.parse(row.type),
    data: row.data_json.length > 0 ? (JSON.parse(row.data_json) as unknown) : null,
    createdAt: row.created_at,
  }));
}
