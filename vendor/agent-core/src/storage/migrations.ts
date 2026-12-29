import type Database from 'better-sqlite3';
import { StorageError } from './errors.js';

export interface Migration {
  version: number;
  name: string;
  statements: readonly string[];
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
