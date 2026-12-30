import type Database from 'better-sqlite3';
import {
  ReviewFileSchema,
  ReviewResultSchema,
  ReviewTargetSchema,
  type ReviewFile,
} from '@cra2/protocol';
import { StorageError } from './errors.js';

export interface Migration {
  version: number;
  name: string;
  statements: readonly string[];
  /**
   * Optional data transform for migrations that need row-by-row inspection
   * (runs inside the migration transaction after `statements`).
   */
  run?: (sqlite: Database.Database) => void;
}

function parseJsonForMigration(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function legacyTargetFiles(targetJson: string): string[] {
  const parsed = ReviewTargetSchema.safeParse(parseJsonForMigration(targetJson));
  return parsed.success ? parsed.data.files : [];
}

/**
 * Normalizes legacy `reviews.result_json` rows written before ReviewResult
 * required non-empty `files`/`summary` (v1 allowed `{files:[],summary:''}`).
 * Rows invalid for any other reason stay untouched so reads keep surfacing
 * `invalid_data` instead of silently rewriting arbitrary data.
 */
function normalizeLegacyReviewResultJson(
  resultJson: string,
  targetJson: string,
): string | undefined {
  const raw = parseJsonForMigration(resultJson);
  if (raw === undefined || ReviewResultSchema.safeParse(raw).success) {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const candidate = raw as { files?: unknown; summary?: unknown };
  const keys = Object.keys(raw);
  if (
    keys.length !== 2 ||
    !keys.includes('files') ||
    !keys.includes('summary') ||
    !Array.isArray(candidate.files) ||
    typeof candidate.summary !== 'string'
  ) {
    return undefined;
  }
  const files: ReviewFile[] = [];
  for (const entry of candidate.files) {
    const parsedFile = ReviewFileSchema.safeParse(entry);
    if (!parsedFile.success) {
      return undefined;
    }
    files.push(parsedFile.data);
  }
  const summary =
    candidate.summary.trim() !== ''
      ? candidate.summary
      : '历史审查记录（旧版摘要为空，已迁移为占位摘要）';
  const targetFiles = legacyTargetFiles(targetJson);
  const fallbackNames = targetFiles.length > 0 ? targetFiles : ['<unknown>'];
  const normalizedFiles =
    files.length > 0
      ? files
      : fallbackNames.map((file): ReviewFile => ({
          file,
          findings: [],
          summary: '历史审查记录（旧版空结果迁移）',
        }));
  const validated = ReviewResultSchema.safeParse({ files: normalizedFiles, summary });
  return validated.success ? JSON.stringify(validated.data) : undefined;
}

/**
 * Versioned schema migrations. M2 owns the storage foundation tables; M3/M4
 * append later versions without editing existing entries.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'm2_storage_foundation',
    statements: [
      `CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        path_real TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        args_json TEXT NOT NULL,
        purpose TEXT,
        command TEXT,
        preview_json TEXT,
        risk_json TEXT NOT NULL,
        status TEXT NOT NULL,
        decision_json TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        timeout_ms INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status)`,
      `CREATE INDEX IF NOT EXISTS idx_approvals_session ON approvals(session_id)`,
      `CREATE TABLE IF NOT EXISTS file_snapshots (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT,
        turn_id TEXT,
        path TEXT NOT NULL,
        before_exists INTEGER NOT NULL,
        before_hash TEXT,
        after_hash TEXT,
        backup_path TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_file_snapshots_session_turn ON file_snapshots(session_id, turn_id)`,
      `CREATE INDEX IF NOT EXISTS idx_file_snapshots_session ON file_snapshots(session_id)`,
      `CREATE TABLE IF NOT EXISTS patch_journal (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT,
        tool_call_id TEXT,
        status TEXT NOT NULL,
        entries_json TEXT NOT NULL,
        journal_path TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_patch_journal_status ON patch_journal(status)`,
    ],
  },
  {
    version: 2,
    name: 'm3_sessions_context_memory',
    statements: [
      `CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT,
        title TEXT NOT NULL,
        model_ref TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        static_prefix_fingerprint TEXT,
        context_epoch INTEGER NOT NULL DEFAULT 0,
        max_context_tokens INTEGER,
        system_prompt TEXT,
        tools_canonical_json TEXT,
        last_request_static_prefix_fingerprint TEXT,
        last_request_prefix_fingerprint TEXT,
        last_request_history_json TEXT,
        last_request_epoch INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        content_json TEXT NOT NULL,
        tool_calls_json TEXT,
        tool_call_id TEXT,
        internal INTEGER NOT NULL DEFAULT 0,
        turn_id TEXT,
        epoch INTEGER NOT NULL DEFAULT 0,
        covers_seq_start INTEGER,
        covers_seq_end INTEGER,
        created_at TEXT NOT NULL,
        UNIQUE(session_id, seq)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_messages_session_epoch ON messages(session_id, epoch)`,
      `CREATE INDEX IF NOT EXISTS idx_messages_session_turn ON messages(session_id, turn_id)`,
      `CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT,
        user_message_id TEXT,
        client_message_id TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        finished_at TEXT,
        UNIQUE(session_id, client_message_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id)`,
      `CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        model TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        usage_json TEXT,
        error_json TEXT,
        permission_mode TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id)`,
      `CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status)`,
      `CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(session_id, seq)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_events_session_seq ON events(session_id, seq)`,
      `CREATE TABLE IF NOT EXISTS call_usage (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT,
        call_index INTEGER NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cached_tokens INTEGER,
        reasoning_tokens INTEGER,
        cache_hit_rate REAL,
        static_prefix_fingerprint TEXT,
        request_prefix_fingerprint TEXT,
        context_epoch INTEGER,
        duration_ms INTEGER,
        finish_reason TEXT,
        tool_call_count INTEGER,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_call_usage_session ON call_usage(session_id)`,
      `CREATE INDEX IF NOT EXISTS idx_call_usage_run ON call_usage(run_id)`,
      `CREATE TABLE IF NOT EXISTS context_snapshots (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        summary_message_id TEXT,
        retained_from_seq INTEGER,
        covers_seq_start INTEGER NOT NULL,
        covers_seq_end INTEGER NOT NULL,
        tokens_before INTEGER NOT NULL,
        tokens_after INTEGER NOT NULL,
        summary_tokens INTEGER NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_context_snapshots_session_epoch ON context_snapshots(session_id, epoch)`,
      `CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        project_id TEXT,
        kind TEXT NOT NULL,
        key TEXT NOT NULL,
        content TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        status TEXT NOT NULL,
        origin TEXT NOT NULL,
        quarantined INTEGER NOT NULL DEFAULT 0,
        supersedes_id TEXT,
        valid_from TEXT,
        valid_until TEXT,
        importance REAL NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_used_at TEXT,
        access_count INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_memories_scope_project_key ON memories(scope, project_id, key)`,
      `CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status)`,
      `CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        key,
        content,
        tokenize='trigram'
      )`,
      `CREATE TABLE IF NOT EXISTS memory_events (
        id TEXT PRIMARY KEY,
        memory_id TEXT NOT NULL,
        session_id TEXT,
        action TEXT NOT NULL,
        before_json TEXT,
        after_json TEXT,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_memory_events_memory ON memory_events(memory_id, created_at)`,
    ],
  },
  {
    version: 3,
    name: 'm4_reviews',
    statements: [
      `CREATE TABLE IF NOT EXISTS reviews (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        workspace_id TEXT,
        kind TEXT NOT NULL,
        target_json TEXT NOT NULL,
        result_json TEXT NOT NULL,
        report_path TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_reviews_run_id ON reviews(run_id)`,
      `CREATE INDEX IF NOT EXISTS idx_reviews_session ON reviews(session_id)`,
    ],
  },
  {
    version: 4,
    name: 'm7_session_memory_extraction',
    statements: [`ALTER TABLE sessions ADD COLUMN memory_extracted_at TEXT`],
  },
  {
    version: 5,
    name: 'm7_snapshot_redaction',
    statements: [`ALTER TABLE file_snapshots ADD COLUMN redacted INTEGER NOT NULL DEFAULT 0`],
  },
  {
    version: 6,
    name: 'm8_clear_legacy_context_budget',
    // Earlier versions materialized the global CRA2_MAX_CONTEXT_TOKENS value
    // into sessions.max_context_tokens on model switches; budgets are now
    // resolved dynamically per model, so clear those stale snapshots.
    statements: [`UPDATE sessions SET max_context_tokens = NULL`],
  },
  {
    version: 7,
    name: 'm9_normalize_legacy_review_results',
    // v1 ReviewResult allowed empty files/summary; normalize such persisted
    // rows so reading them stays compatible with the stricter schema.
    statements: [],
    run(sqlite) {
      const rows = sqlite
        .prepare('SELECT id, target_json, result_json FROM reviews')
        .all() as Array<{ id: string; target_json: string; result_json: string }>;
      const update = sqlite.prepare('UPDATE reviews SET result_json = ? WHERE id = ?');
      for (const row of rows) {
        const normalized = normalizeLegacyReviewResultJson(row.result_json, row.target_json);
        if (normalized !== undefined) {
          update.run(normalized, row.id);
        }
      }
    },
  },
];

export interface MigrationResult {
  appliedVersions: number[];
  currentVersion: number;
}

function validateMigrations(migrations: readonly Migration[]): void {
  const seen = new Set<number>();
  let previous = 0;
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version <= 0) {
      throw new StorageError(`迁移版本号必须为正整数：${String(migration.version)}`, 'migration_failed');
    }
    if (seen.has(migration.version)) {
      throw new StorageError(`迁移版本号重复：${migration.version}`, 'migration_failed');
    }
    if (migration.version <= previous) {
      throw new StorageError('迁移必须按版本号升序定义', 'migration_failed');
    }
    seen.add(migration.version);
    previous = migration.version;
  }
}

/**
 * Applies pending migrations in order, each inside its own transaction, and
 * records them in `schema_migrations`. Re-running is a no-op.
 */
export function runMigrations(
  sqlite: Database.Database,
  migrations: readonly Migration[] = MIGRATIONS,
  clock: () => Date = () => new Date(),
): MigrationResult {
  validateMigrations(migrations);
  sqlite.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    )`,
  );
  const rows = sqlite.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as {
    version: number;
  }[];
  const applied = new Set(rows.map((row) => row.version));
  const appliedVersions: number[] = [];

  for (const migration of migrations) {
    if (applied.has(migration.version)) {
      continue;
    }
    sqlite.exec('BEGIN IMMEDIATE');
    try {
      for (const statement of migration.statements) {
        sqlite.exec(statement);
      }
      migration.run?.(sqlite);
      sqlite
        .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
        .run(migration.version, clock().toISOString());
      sqlite.exec('COMMIT');
      appliedVersions.push(migration.version);
    } catch (error) {
      try {
        sqlite.exec('ROLLBACK');
      } catch {
        // Rollback failure must not hide the migration error.
      }
      throw new StorageError(
        `迁移 v${migration.version} (${migration.name}) 失败：${error instanceof Error ? error.message : String(error)}`,
        'migration_failed',
        { cause: error },
      );
    }
  }

  const current = sqlite
    .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')
    .get() as { version: number };
  return { appliedVersions, currentVersion: current.version };
}
