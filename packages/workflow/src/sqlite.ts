import Database from 'better-sqlite3';
import type { Database as BetterSqliteDatabase, Statement } from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

/** Default retry policy for Windows EPERM/EBUSY and SQLITE_BUSY contention (Design §10.3). */
export const SQLITE_RETRY_DEFAULTS = {
  baseDelayMs: 20,
  maxDelayMs: 1000,
  maxAttempts: 8,
} as const;

export interface SqliteRetryOptions {
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly maxAttempts?: number;
  readonly sleepSync?: (ms: number) => void;
  readonly isRetryable?: (error: unknown) => boolean;
}

export interface SqliteTransactionOptions {
  /** Disable retry of BEGIN/COMMIT (default: enabled). Callback is never re-run. */
  readonly retry?: boolean;
  readonly retryOptions?: SqliteRetryOptions;
}

export class SqliteRetryExhaustedError extends Error {
  readonly attempts: number;
  readonly causeCode: string | undefined;
  constructor(message: string, attempts: number, cause: unknown) {
    super(message);
    this.name = 'SqliteRetryExhaustedError';
    this.attempts = attempts;
    this.causeCode = errorCode(cause);
    this.cause = cause;
  }
}

function errorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/** Returns true for transient file-lock / SQLite busy errors eligible for backoff retry. */
export function isRetryableSqliteError(error: unknown): boolean {
  const code = errorCode(error);
  if (code === 'EPERM' || code === 'EBUSY' || code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') {
    return true;
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(message);
}

function defaultSleepSync(ms: number): void {
  if (ms <= 0) return;
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

/**
 * Runs a synchronous operation with exponential backoff on transient lock
 * errors (20ms → 40ms → … capped at 1s, 8 attempts by default). Exhaustion
 * throws SqliteRetryExhaustedError with attempt count and underlying code.
 */
function resolveRetryParams(options: SqliteRetryOptions): {
  baseDelayMs: number;
  maxDelayMs: number;
  maxAttempts: number;
} {
  const baseDelayMs = options.baseDelayMs ?? SQLITE_RETRY_DEFAULTS.baseDelayMs;
  const maxDelayMs = options.maxDelayMs ?? SQLITE_RETRY_DEFAULTS.maxDelayMs;
  const maxAttempts = options.maxAttempts ?? SQLITE_RETRY_DEFAULTS.maxAttempts;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(`maxAttempts 必须是 >= 1 的整数，收到 ${JSON.stringify(maxAttempts)}`);
  }
  if (typeof baseDelayMs !== 'number' || !Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
    throw new RangeError(`baseDelayMs 必须是非负有限数字，收到 ${JSON.stringify(baseDelayMs)}`);
  }
  if (typeof maxDelayMs !== 'number' || !Number.isFinite(maxDelayMs) || maxDelayMs < 0) {
    throw new RangeError(`maxDelayMs 必须是非负有限数字，收到 ${JSON.stringify(maxDelayMs)}`);
  }
  return { baseDelayMs, maxDelayMs, maxAttempts };
}

export function withSqliteRetrySync<T>(operation: () => T, options: SqliteRetryOptions = {}): T {
  const { baseDelayMs, maxDelayMs, maxAttempts } = resolveRetryParams(options);
  const sleepSync = options.sleepSync ?? defaultSleepSync;
  const isRetryable = options.isRetryable ?? isRetryableSqliteError;
  let attempt = 0;
  let lastError: unknown;
  while (attempt < maxAttempts) {
    attempt += 1;
    try {
      return operation();
    } catch (error) {
      lastError = error;
      if (!isRetryable(error) || attempt >= maxAttempts) {
        if (isRetryable(error)) {
          throw new SqliteRetryExhaustedError(
            `SQLite 操作在 ${attempt} 次尝试后仍失败（${errorCode(error) ?? 'unknown'}）：${
              error instanceof Error ? error.message : String(error)
            }`,
            attempt,
            error,
          );
        }
        throw error;
      }
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      sleepSync(delay);
    }
  }
  throw new SqliteRetryExhaustedError(
    `SQLite 操作重试耗尽（${maxAttempts} 次）`,
    maxAttempts,
    lastError,
  );
}

/** Async wrapper around the same exponential-backoff policy. */
export async function withSqliteRetry<T>(
  operation: () => Promise<T> | T,
  options: SqliteRetryOptions = {},
): Promise<T> {
  const { baseDelayMs, maxDelayMs, maxAttempts } = resolveRetryParams(options);
  const isRetryable = options.isRetryable ?? isRetryableSqliteError;
  const sleep =
    options.sleepSync ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let attempt = 0;
  let lastError: unknown;
  while (attempt < maxAttempts) {
    attempt += 1;
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isRetryable(error) || attempt >= maxAttempts) {
        if (isRetryable(error)) {
          throw new SqliteRetryExhaustedError(
            `SQLite 操作在 ${attempt} 次尝试后仍失败（${errorCode(error) ?? 'unknown'}）：${
              error instanceof Error ? error.message : String(error)
            }`,
            attempt,
            error,
          );
        }
        throw error;
      }
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      await sleep(delay);
    }
  }
  throw new SqliteRetryExhaustedError(
    `SQLite 操作重试耗尽（${maxAttempts} 次）`,
    maxAttempts,
    lastError,
  );
}

export interface SqliteOwnerOptions {
  readonly busyTimeoutMs?: number;
  readonly walAutocheckpointPages?: number;
  readonly readonly?: boolean;
  readonly fileMustExist?: boolean;
}

export interface CheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
  readonly mode: string;
}

const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5000;
const DEFAULT_WAL_AUTOCHECKPOINT_PAGES = 1000;

/**
 * Single-connection owner for the workflow database. Every module (records,
 * node contexts, LangGraph SqliteSaver, future server) goes through one owner
 * per database path; opening raw connections elsewhere is prohibited.
 */
export class SqliteConnectionOwner {
  readonly path: string;
  private database: BetterSqliteDatabase | null;
  private readonly options: Required<SqliteOwnerOptions>;
  private readonly statementCache = new Map<string, Statement>();

  constructor(dbPath: string, options: SqliteOwnerOptions = {}) {
    this.path = dbPath;
    this.options = {
      busyTimeoutMs: options.busyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
      walAutocheckpointPages: options.walAutocheckpointPages ?? DEFAULT_WAL_AUTOCHECKPOINT_PAGES,
      readonly: options.readonly ?? false,
      fileMustExist: options.fileMustExist ?? false,
    };
    if (dbPath !== ':memory:' && !this.options.readonly) {
      const dir = path.dirname(path.resolve(dbPath));
      fs.mkdirSync(dir, { recursive: true });
    }
    this.database = withSqliteRetrySync(
      () =>
        new Database(dbPath, {
          readonly: this.options.readonly,
          fileMustExist: this.options.fileMustExist,
        }),
    );
    try {
      withSqliteRetrySync(() => this.applyPragmas());
    } catch (error) {
      this.statementCache.clear();
      this.database.close();
      this.database = null;
      throw error;
    }
  }

  /** Effective connection options (for single-owner conflict checks/tests). */
  get config(): Readonly<Required<SqliteOwnerOptions>> {
    return { ...this.options };
  }

  private applyPragmas(): void {
    const db = this.requireDb();
    if (this.options.readonly) {
      // Read-only connections cannot change journal mode; still honor timeout.
      db.pragma(`busy_timeout = ${this.options.busyTimeoutMs}`);
      db.pragma('foreign_keys = ON');
      return;
    }
    db.pragma('journal_mode = WAL');
    db.pragma(`busy_timeout = ${this.options.busyTimeoutMs}`);
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = NORMAL');
    db.pragma(`wal_autocheckpoint = ${this.options.walAutocheckpointPages}`);
  }

  private requireDb(): BetterSqliteDatabase {
    if (this.database === null) {
      throw new Error(`SQLite 连接已关闭：${this.path}`);
    }
    return this.database;
  }

  /** Raw better-sqlite3 handle for adapters (e.g. LangGraph SqliteSaver) that need it. */
  get raw(): BetterSqliteDatabase {
    return this.requireDb();
  }

  get closed(): boolean {
    return this.database === null;
  }

  exec(sql: string): void {
    this.requireDb().exec(sql);
  }

  prepare(sql: string): Statement {
    const cached = this.statementCache.get(sql);
    if (cached !== undefined) return cached;
    const statement = this.requireDb().prepare(sql);
    this.statementCache.set(sql, statement);
    return statement;
  }

  /**
   * Runs `fn` inside a single IMMEDIATE transaction, rolling back on error.
   * Only BEGIN/COMMIT lock-contention errors are retried; `fn` itself is never
   * re-run so non-DB side effects inside the callback cannot be duplicated.
   * Nested calls keep better-sqlite3 savepoint semantics.
   */
  transaction<T>(fn: () => T, options: SqliteTransactionOptions = {}): T {
    const db = this.requireDb();
    if (db.inTransaction) {
      return db.transaction(fn).immediate();
    }
    const retryOptions = options.retryOptions ?? {};
    const retry = <R>(operation: () => R): R =>
      options.retry === false ? operation() : withSqliteRetrySync(operation, retryOptions);
    retry(() => this.prepare('BEGIN IMMEDIATE').run());
    let result: T;
    try {
      result = fn();
      if (
        result !== null &&
        typeof result === 'object' &&
        typeof (result as { then?: unknown }).then === 'function'
      ) {
        throw new TypeError('Transaction function cannot return a promise');
      }
    } catch (error) {
      this.rollbackTransactionQuietly(db);
      throw error;
    }
    try {
      retry(() => this.prepare('COMMIT').run());
    } catch (error) {
      this.rollbackTransactionQuietly(db);
      throw error;
    }
    return result;
  }

  private rollbackTransactionQuietly(db: BetterSqliteDatabase): void {
    if (!db.inTransaction) return;
    try {
      withSqliteRetrySync(
        () => {
          if (db.inTransaction) db.prepare('ROLLBACK').run();
        },
        { maxAttempts: 3, sleepSync: () => {} },
      );
    } catch {
      // Original error (or failed COMMIT) takes precedence; closing the
      // connection discards any uncommitted state.
    }
  }

  pragma<T = unknown>(pragma: string): T {
    return this.requireDb().pragma(pragma) as T;
  }

  /** Reads back the configured pragma values (for diagnostics/tests). */
  readPragmas(): {
    journalMode: string;
    busyTimeout: number;
    foreignKeys: number;
    synchronous: number;
    walAutocheckpoint: number;
  } {
    const journal = this.pragma<Array<{ journal_mode?: string }> | string>('journal_mode');
    const journalMode = Array.isArray(journal)
      ? String(journal[0]?.journal_mode ?? '')
      : String(journal ?? '');
    const toNumber = (value: unknown): number => {
      if (typeof value === 'number') return value;
      if (typeof value === 'string') return Number(value);
      if (Array.isArray(value) && value.length > 0) {
        const first = value[0] as unknown;
        if (first && typeof first === 'object') {
          const firstValue = Object.values(first as Record<string, unknown>)[0];
          return Number(firstValue);
        }
        return Number(first);
      }
      if (value && typeof value === 'object') {
        const first = Object.values(value as Record<string, unknown>)[0];
        return Number(first);
      }
      return Number.NaN;
    };
    return {
      journalMode,
      busyTimeout: toNumber(this.pragma('busy_timeout')),
      foreignKeys: toNumber(this.pragma('foreign_keys')),
      synchronous: toNumber(this.pragma('synchronous')),
      walAutocheckpoint: toNumber(this.pragma('wal_autocheckpoint')),
    };
  }

  /**
   * Runs a WAL checkpoint in the requested mode. Default `PASSIVE` never
   * blocks readers; used on idle/close (Design §10.3).
   */
  checkpoint(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'PASSIVE'): CheckpointResult {
    if (this.options.readonly) {
      return { busy: 0, log: 0, checkpointed: 0, mode };
    }
    const rows = this.pragma<Array<Record<string, number>>>(`wal_checkpoint(${mode})`);
    const row = rows[0] ?? {};
    return {
      busy: Number(row.busy ?? 0),
      log: Number(row.log ?? 0),
      checkpointed: Number(row.checkpointed ?? 0),
      mode,
    };
  }

  /** Runs a PASSIVE checkpoint with Windows lock retry. */
  checkpointWithRetry(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'PASSIVE', options?: SqliteRetryOptions): CheckpointResult {
    return withSqliteRetrySync(() => this.checkpoint(mode), options);
  }

  /** PASSIVE checkpoint then closes the connection; idempotent. */
  close(): void {
    if (this.database === null) return;
    const db = this.database;
    try {
      if (!this.options.readonly) {
        try {
          this.checkpoint('PASSIVE');
        } catch {
          // Closing must still release the handle; diagnostics stay best-effort.
        }
      }
    } finally {
      this.statementCache.clear();
      db.close();
      this.database = null;
    }
  }
}

const ownerRegistry = new Map<string, SqliteConnectionOwner>();

function registryKey(dbPath: string): string {
  if (dbPath === ':memory:') return '';
  const resolved = path.resolve(dbPath);
  // Resolve the nearest existing ancestor so aliases through a symlink or
  // Windows junction share one key even before the database file exists.
  let current = resolved;
  const tail: string[] = [];
  for (;;) {
    try {
      if (fs.existsSync(current)) {
        const real = fs.realpathSync.native(current);
        return tail.length === 0 ? real : path.join(real, ...tail.reverse());
      }
    } catch {
      // fall through to the parent directory
    }
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    tail.push(path.basename(current));
    current = parent;
  }
}

function resolvedOwnerOptions(options: SqliteOwnerOptions = {}): Required<SqliteOwnerOptions> {
  return {
    busyTimeoutMs: options.busyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
    walAutocheckpointPages: options.walAutocheckpointPages ?? DEFAULT_WAL_AUTOCHECKPOINT_PAGES,
    readonly: options.readonly ?? false,
    fileMustExist: options.fileMustExist ?? false,
  };
}

/**
 * Returns the process-wide single connection owner for a database file path.
 * `:memory:` databases are never shared.
 */
export function getSqliteOwner(dbPath: string, options?: SqliteOwnerOptions): SqliteConnectionOwner {
  if (dbPath === ':memory:') {
    return new SqliteConnectionOwner(dbPath, options);
  }
  const key = registryKey(dbPath);
  const existing = ownerRegistry.get(key);
  if (existing !== undefined && !existing.closed) {
    const requested = resolvedOwnerOptions(options);
    const current = existing.config;
    const conflicts = (Object.keys(requested) as Array<keyof typeof requested>).filter(
      (field) => requested[field] !== current[field],
    );
    if (conflicts.length > 0) {
      throw new Error(
        `SQLite 单连接所有者已以不同选项打开（${key}）：冲突字段 ${conflicts.join(', ')}`,
      );
    }
    return existing;
  }
  const owner = new SqliteConnectionOwner(key, options);
  ownerRegistry.set(key, owner);
  return owner;
}

/** Closes and unregisters the owner for a path (idempotent). */
export function closeSqliteOwner(dbPath: string): void {
  if (dbPath === ':memory:') return;
  const key = registryKey(dbPath);
  const existing = ownerRegistry.get(key);
  if (existing === undefined) return;
  existing.close();
  ownerRegistry.delete(key);
}

/** Closes every registered owner (shutdown/tests). */
export function closeAllSqliteOwners(): void {
  for (const [key, owner] of ownerRegistry) {
    owner.close();
    ownerRegistry.delete(key);
  }
}

/** Returns the number of open registered owners (diagnostics/tests). */
export function openSqliteOwnerCount(): number {
  return ownerRegistry.size;
}

// ---------------------------------------------------------------------------
// Schema migrations (M1 base tables)
// ---------------------------------------------------------------------------

export const CURRENT_SCHEMA_VERSION = 7;

/** Tables created by workflow migrations (checkpoint tables are created by SqliteSaver.setup). */
export const ALL_SQLITE_SCHEMA_TABLES = [
  'schema_migrations',
  'node_contexts',
  'node_context_epochs',
  'node_messages',
  'work_logs',
  'runs',
  'run_events',
  'node_attempts',
  'step_journal',
  'approvals',
  'deletion_approvals',
  'budget_ledger',
  'budget_reservations',
  'code_versions',
  'plan_records',
  'run_locks',
  'spec_revisions',
  'role_memory_events',
  'role_memory_entries',
  'role_memory_fts',
  'role_memory_projection',
  'role_memory_compactions',
  'role_memory_locks',
  'sessions',
] as const;

const MIGRATION_1 = `
CREATE TABLE IF NOT EXISTS node_contexts (
  context_key TEXT PRIMARY KEY,
  session_id TEXT,
  run_id TEXT,
  node_id TEXT NOT NULL,
  current_epoch INTEGER NOT NULL,
  binding_spec_hash TEXT NOT NULL,
  binding_role_prompt_hash TEXT NOT NULL,
  binding_tool_schema_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS node_context_epochs (
  context_key TEXT NOT NULL,
  epoch_no INTEGER NOT NULL,
  binding_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
  archived_covers_seq_json TEXT,
  old_role_prefix_fp TEXT,
  new_role_prefix_fp TEXT,
  old_request_prefix_fp TEXT,
  new_request_prefix_fp TEXT,
  old_tokens INTEGER,
  new_tokens INTEGER,
  summary_message_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (context_key, epoch_no),
  FOREIGN KEY (context_key) REFERENCES node_contexts(context_key) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS node_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  context_key TEXT NOT NULL,
  epoch_no INTEGER NOT NULL,
  execution_key TEXT NOT NULL,
  attempt_key TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  content_ref TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('committed', 'abandoned')),
  created_at TEXT NOT NULL,
  UNIQUE (context_key, epoch_no, seq),
  FOREIGN KEY (context_key, epoch_no)
    REFERENCES node_context_epochs(context_key, epoch_no) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_node_messages_attempt
  ON node_messages (context_key, epoch_no, attempt_key);

CREATE TABLE IF NOT EXISTS work_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  record_id TEXT NOT NULL UNIQUE,
  execution_key TEXT NOT NULL,
  attempt_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  record_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (run_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_work_logs_run_seq ON work_logs (run_id, seq);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  parent_run_id TEXT,
  status TEXT NOT NULL,
  spec_id TEXT NOT NULL,
  spec_revision TEXT,
  spec_hash TEXT NOT NULL,
  record_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (run_id, seq)
);
`;

const MIGRATION_2 = `
CREATE TABLE IF NOT EXISTS node_attempts (
  run_id TEXT NOT NULL,
  attempt_key TEXT NOT NULL,
  context_key TEXT NOT NULL,
  execution_key TEXT NOT NULL,
  execution_no INTEGER NOT NULL,
  attempt_no INTEGER NOT NULL,
  node_id TEXT NOT NULL,
  node_type TEXT NOT NULL,
  spec_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('started', 'completed', 'failed', 'abandoned', 'cancelled')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  error_json TEXT,
  result_json TEXT,
  PRIMARY KEY (run_id, attempt_key)
);

CREATE INDEX IF NOT EXISTS idx_node_attempts_run_node
  ON node_attempts (run_id, node_id, execution_no, attempt_no);

CREATE TABLE IF NOT EXISTS step_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  context_key TEXT NOT NULL,
  execution_key TEXT NOT NULL,
  attempt_key TEXT NOT NULL,
  step_kind TEXT NOT NULL,
  step_seq INTEGER NOT NULL,
  call_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  request_fingerprint TEXT NOT NULL,
  intent_json TEXT,
  result_json TEXT,
  result_ref TEXT,
  status TEXT NOT NULL CHECK (status IN ('intent', 'completed', 'failed', 'interrupted')),
  error_json TEXT,
  created_at TEXT NOT NULL,
  committed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_step_journal_attempt
  ON step_journal (run_id, attempt_key, step_seq);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  execution_no INTEGER NOT NULL,
  attempt_no INTEGER NOT NULL,
  tool_call_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'cancelled')),
  decision_json TEXT,
  consumed_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (run_id, node_id, execution_no, attempt_no, tool_call_id)
);

CREATE TABLE IF NOT EXISTS deletion_approvals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  reason TEXT NOT NULL,
  finding_id TEXT,
  execution_key TEXT,
  attempt_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied')),
  decision_json TEXT,
  applied_at TEXT,
  applied_version TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deletion_approvals_run
  ON deletion_approvals (run_id, node_id, path);

CREATE TABLE IF NOT EXISTS budget_ledger (
  run_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  max_tokens INTEGER,
  max_tool_rounds INTEGER,
  max_node_executions INTEGER,
  reserved_tokens INTEGER NOT NULL DEFAULT 0,
  spent_tokens INTEGER NOT NULL DEFAULT 0,
  tool_rounds INTEGER NOT NULL DEFAULT 0,
  node_executions INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, scope_kind, scope_id)
);

CREATE TABLE IF NOT EXISTS budget_reservations (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('tokens', 'tool_rounds', 'node_executions')),
  amount INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('held', 'settled', 'released')),
  idempotency_key TEXT,
  created_at TEXT NOT NULL,
  settled_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_budget_reservations_idempotency
  ON budget_reservations (run_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS code_versions (
  run_id TEXT NOT NULL,
  version_name TEXT NOT NULL,
  version_no INTEGER,
  fingerprint TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  commit_key TEXT,
  approval_id TEXT,
  execution_key TEXT,
  attempt_key TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, version_name),
  UNIQUE (run_id, version_no)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_code_versions_commit_key
  ON code_versions (run_id, commit_key) WHERE commit_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS plan_records (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('proposed', 'approved', 'rejected', 'executed', 'failed')),
  plan_json TEXT NOT NULL,
  spec_hash TEXT,
  spec_json TEXT,
  child_run_id TEXT,
  parent_run_id TEXT,
  parent_spec_hash TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  decision_json TEXT,
  reason TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);

CREATE TABLE IF NOT EXISTS run_locks (
  run_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS spec_revisions (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  parent_revision_id TEXT,
  spec_json TEXT NOT NULL,
  spec_hash TEXT NOT NULL,
  patch_json TEXT,
  diff TEXT,
  actor TEXT NOT NULL,
  rationale TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('proposed', 'approved', 'rejected')),
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT
);
`;

interface Migration {
  readonly version: number;
  readonly sql: string;
}

const MIGRATION_3 = `
CREATE TABLE IF NOT EXISTS role_memory_events (
  role TEXT NOT NULL,
  event_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  event_type TEXT NOT NULL,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  entry_id TEXT,
  target_id TEXT,
  actor TEXT NOT NULL,
  batch_id TEXT,
  ts TEXT NOT NULL,
  line_no INTEGER NOT NULL,
  event_json TEXT NOT NULL,
  UNIQUE (role, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_role_memory_events_scope
  ON role_memory_events (role, scope, scope_id, line_no);

CREATE TABLE IF NOT EXISTS role_memory_entries (
  entry_id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  memory_key TEXT NOT NULL,
  content TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'expired')),
  supersedes TEXT,
  valid_from TEXT,
  valid_until TEXT,
  importance REAL NOT NULL,
  authored_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_used_at TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  batch_id TEXT,
  source_event_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_role_memory_entries_scope
  ON role_memory_entries (role, scope, scope_id, status);

CREATE VIRTUAL TABLE IF NOT EXISTS role_memory_fts USING fts5(
  entry_id UNINDEXED,
  role UNINDEXED,
  scope UNINDEXED,
  scope_id UNINDEXED,
  memory_key,
  content,
  tokenize='trigram'
);

CREATE TABLE IF NOT EXISTS role_memory_projection (
  role TEXT PRIMARY KEY,
  byte_offset INTEGER NOT NULL,
  line_count INTEGER NOT NULL,
  checksum TEXT NOT NULL,
  event_count INTEGER NOT NULL,
  entry_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS role_memory_compactions (
  batch_id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  reason TEXT,
  summary_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  rolled_back_at TEXT
);

CREATE TABLE IF NOT EXISTS role_memory_locks (
  role TEXT NOT NULL,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (role, scope, scope_id)
);
`;

const MIGRATION_4 = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  latest_version TEXT,
  settings_json TEXT NOT NULL,
  record_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions (updated_at);

ALTER TABLE spec_revisions ADD COLUMN reason TEXT;
`;

const MIGRATION_5 = `
ALTER TABLE run_locks ADD COLUMN owner_pid INTEGER;
ALTER TABLE run_locks ADD COLUMN owner_host TEXT;
`;

const MIGRATION_6 = `
CREATE TABLE role_memory_events_v6 (
  role TEXT NOT NULL,
  event_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  event_type TEXT NOT NULL,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  entry_id TEXT,
  target_id TEXT,
  actor TEXT NOT NULL,
  batch_id TEXT,
  ts TEXT NOT NULL,
  line_no INTEGER NOT NULL,
  event_json TEXT NOT NULL,
  UNIQUE (role, scope, scope_id, idempotency_key)
);

INSERT INTO role_memory_events_v6
  (role, event_id, idempotency_key, event_type, scope, scope_id, entry_id, target_id, actor, batch_id, ts, line_no, event_json)
SELECT role, event_id, idempotency_key, event_type, scope, scope_id, entry_id, target_id, actor, batch_id, ts, line_no, event_json
FROM role_memory_events;

DROP TABLE role_memory_events;
ALTER TABLE role_memory_events_v6 RENAME TO role_memory_events;

CREATE INDEX IF NOT EXISTS idx_role_memory_events_scope
  ON role_memory_events (role, scope, scope_id, line_no);
`;

const MIGRATION_7 = `
ALTER TABLE runs ADD COLUMN previous_run_id TEXT;

UPDATE runs
SET previous_run_id = parent_run_id,
    parent_run_id = NULL,
    record_json = json_remove(
      json_set(record_json, '$.previousRunId', json_extract(record_json, '$.parentRunId')),
      '$.parentRunId'
    )
WHERE parent_run_id IS NOT NULL
  AND json_valid(record_json)
  AND json_extract(record_json, '$.kind') = 'session_round'
  AND json_extract(record_json, '$.parentRunId') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_runs_previous_run ON runs (previous_run_id);
CREATE INDEX IF NOT EXISTS idx_runs_parent_run ON runs (parent_run_id);
`;

const MIGRATIONS: readonly Migration[] = [
  { version: 1, sql: MIGRATION_1 },
  { version: 2, sql: MIGRATION_2 },
  { version: 3, sql: MIGRATION_3 },
  { version: 4, sql: MIGRATION_4 },
  { version: 5, sql: MIGRATION_5 },
  { version: 6, sql: MIGRATION_6 },
  { version: 7, sql: MIGRATION_7 },
];

export interface MigrationResult {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly applied: readonly number[];
}

/** Applies pending forward-only migrations inside a transaction. */
export function migrateSqliteSchema(owner: SqliteConnectionOwner): MigrationResult {
  withSqliteRetrySync(() => {
    owner.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    )`);
  });
  const readCurrentVersion = (): number => {
    const currentRow = owner
      .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')
      .get() as { version: number } | undefined;
    return currentRow?.version ?? 0;
  };
  const fromVersion = withSqliteRetrySync(readCurrentVersion);
  const applied: number[] = [];
  for (const migration of MIGRATIONS) {
    if (migration.version <= fromVersion) continue;
    const didApply = owner.transaction(() => {
      // Re-check inside the IMMEDIATE transaction: another process may have
      // applied this migration while we waited for the write lock.
      if (migration.version <= readCurrentVersion()) return false;
      owner.exec(migration.sql);
      owner
        .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
        .run(migration.version, new Date().toISOString());
      return true;
    });
    if (didApply) applied.push(migration.version);
  }
  const finalVersion = withSqliteRetrySync(readCurrentVersion);
  const toVersion = Math.max(fromVersion, finalVersion, ...applied, 0);
  return { fromVersion, toVersion, applied };
}
