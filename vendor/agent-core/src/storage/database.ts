import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { StorageError } from './errors.js';
import { runMigrations, type Migration, type MigrationResult } from './migrations.js';
import { storageSchema } from './schema.js';

export const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
export const DEFAULT_DB_FILENAME = 'db.sqlite';

export interface StorageDatabaseOptions {
  /** Injected data directory (already resolved by the config layer). */
  dataDir: string;
  /** Injected clock for migration timestamps. */
  clock?: () => Date;
  /** Database filename inside dataDir (default `db.sqlite`). */
  filename?: string;
  /** SQLite busy timeout in milliseconds (default 5000). */
  busyTimeoutMs?: number;
  /** Override migrations (tests). */
  migrations?: readonly Migration[];
}

export interface StorageDatabase {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly sqlite: Database.Database;
  readonly orm: BetterSQLite3Database<typeof storageSchema>;
  readonly clock: () => Date;
  readonly migrationResult: MigrationResult;
  /** Current ISO timestamp from the injected clock. */
  now(): string;
  /** Synchronous write transaction (nested calls join the outer transaction). */
  transaction<T>(fn: () => T): T;
  /**
   * Serialized single-writer transaction. Concurrent callers queue behind each
   * other so writes never interleave; the transaction spans async callbacks.
   */
  writeTransaction<T>(fn: () => T | Promise<T>): Promise<T>;
  close(): void;
}

class StorageDatabaseImpl implements StorageDatabase {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly sqlite: Database.Database;
  readonly orm: BetterSQLite3Database<typeof storageSchema>;
  readonly clock: () => Date;
  readonly migrationResult: MigrationResult;
  private writeTail: Promise<void> = Promise.resolve();
  private readonly writeContext = new AsyncLocalStorage<boolean>();
  private closed = false;

  constructor(options: StorageDatabaseOptions) {
    const rawDataDir = options.dataDir?.trim() ?? '';
    if (rawDataDir === '' || !path.isAbsolute(rawDataDir)) {
      throw new StorageError(`dataDir 必须是非空绝对路径，得到：${options.dataDir}`, 'open_failed');
    }
    this.dataDir = path.resolve(rawDataDir);
    this.clock = options.clock ?? (() => new Date());
    const filename = options.filename ?? DEFAULT_DB_FILENAME;
    this.dbPath = path.join(this.dataDir, filename);
    try {
      mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new StorageError(
        `无法创建数据目录 ${this.dataDir}：${error instanceof Error ? error.message : String(error)}`,
        'open_failed',
        { cause: error },
      );
    }
    try {
      this.sqlite = new Database(this.dbPath);
    } catch (error) {
      throw new StorageError(
        `无法打开 SQLite 数据库 ${this.dbPath}：${error instanceof Error ? error.message : String(error)}`,
        'open_failed',
        { cause: error },
      );
    }
    try {
      this.sqlite.pragma('journal_mode = WAL');
      this.sqlite.pragma('foreign_keys = ON');
      this.sqlite.pragma(`busy_timeout = ${Math.max(0, Math.floor(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS))}`);
      this.sqlite.pragma('synchronous = NORMAL');
      assertSqliteSupportsTrigram(this.sqlite);
      this.migrationResult = runMigrations(this.sqlite, options.migrations, this.clock);
    } catch (error) {
      try {
        this.sqlite.close();
      } catch {
        // Closing failure must not hide the initialization error.
      }
      if (error instanceof StorageError) {
        throw error;
      }
      throw new StorageError(
        `初始化数据库失败：${error instanceof Error ? error.message : String(error)}`,
        'open_failed',
        { cause: error },
      );
    }
    this.orm = drizzle(this.sqlite, { schema: storageSchema });
  }

  now(): string {
    return this.clock().toISOString();
  }

  transaction<T>(fn: () => T): T {
    if (this.sqlite.inTransaction) {
      return fn();
    }
    return this.sqlite.transaction(fn)();
  }

  writeTransaction<T>(fn: () => T | Promise<T>): Promise<T> {
    if (this.writeContext.getStore() === true) {
      // Nested call inside the same async transaction chain joins the active
      // transaction. External concurrent callers have no store and always
      // queue behind the single writer, even while a transaction is open.
      return Promise.resolve(fn());
    }
    const run = async (): Promise<T> => {
      if (this.closed) {
        throw new StorageError('数据库已关闭', 'open_failed');
      }
      this.sqlite.exec('BEGIN IMMEDIATE');
      try {
        const result = await this.writeContext.run(true, fn);
        this.sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          this.sqlite.exec('ROLLBACK');
        } catch {
          // Rollback failure must not hide the original error.
        }
        throw error;
      }
    };
    const result = this.writeTail.then(run, run);
    this.writeTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.sqlite.close();
  }
}

/** FTS5 trigram tokenization (Design §9.2) requires SQLite >= 3.34. */
function assertSqliteSupportsTrigram(sqlite: Database.Database): void {
  const row = sqlite.prepare('SELECT sqlite_version() AS version').get() as { version: string };
  const [majorRaw = '0', minorRaw = '0'] = row.version.split('.');
  const major = Number(majorRaw);
  const minor = Number(minorRaw);
  if (!(major > 3 || (major === 3 && minor >= 34))) {
    throw new StorageError(
      `SQLite ${row.version} 版本过旧：记忆检索需要 >= 3.34 以支持 FTS5 trigram 分词器`,
      'open_failed',
    );
  }
}

/** Opens (or creates) the SQLite database with WAL, foreign keys and migrations. */
export function openStorageDatabase(options: StorageDatabaseOptions): StorageDatabase {
  return new StorageDatabaseImpl(options);
}
