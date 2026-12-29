import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ALL_SQLITE_SCHEMA_TABLES,
  CURRENT_SCHEMA_VERSION,
  SqliteConnectionOwner,
  SqliteRetryExhaustedError,
  closeAllSqliteOwners,
  closeSqliteOwner,
  getSqliteOwner,
  isRetryableSqliteError,
  migrateSqliteSchema,
  openSqliteOwnerCount,
  withSqliteRetry,
  withSqliteRetrySync,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crw2-sqlite-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

function codedError(code: string): Error & { code: string } {
  return Object.assign(new Error(`${code}: simulated lock`), { code });
}

describe('SQLite single connection owner', () => {
  it('returns one owner per normalized path and unregisters on close', () => {
    const dbPath = path.join(makeTempDir(), 'owner.sqlite');
    const a = getSqliteOwner(dbPath);
    const b = getSqliteOwner(path.resolve(dbPath));
    expect(a).toBe(b);
    expect(openSqliteOwnerCount()).toBe(1);
    a.exec('SELECT 1');
    closeSqliteOwner(dbPath);
    expect(a.closed).toBe(true);
    expect(openSqliteOwnerCount()).toBe(0);
    closeSqliteOwner(dbPath); // idempotent
    const c = getSqliteOwner(dbPath);
    expect(c).not.toBe(a);
    expect(c.closed).toBe(false);
    closeSqliteOwner(dbPath);
  });

  it('never shares :memory: owners', () => {
    const a = new SqliteConnectionOwner(':memory:');
    const b = new SqliteConnectionOwner(':memory:');
    expect(a).not.toBe(b);
    a.close();
    b.close();
    expect(() => a.prepare('SELECT 1')).toThrow(/连接已关闭/);
  });

  it('configures WAL, busy_timeout=5000, foreign_keys=ON, synchronous=NORMAL, wal_autocheckpoint=1000', () => {
    const dbPath = path.join(makeTempDir(), 'pragmas.sqlite');
    const owner = getSqliteOwner(dbPath);
    const pragmas = owner.readPragmas();
    expect(pragmas.journalMode.toLowerCase()).toBe('wal');
    expect(pragmas.busyTimeout).toBe(5000);
    expect(pragmas.foreignKeys).toBe(1);
    expect(pragmas.synchronous).toBe(1);
    expect(pragmas.walAutocheckpoint).toBe(1000);
    owner.close();
  });

  it('applies forward-only migrations idempotently and creates M1 tables', () => {
    const dbPath = path.join(makeTempDir(), 'schema.sqlite');
    const owner = getSqliteOwner(dbPath);
    const first = migrateSqliteSchema(owner);
    expect(first.fromVersion).toBe(0);
    expect(first.toVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(first.applied).toEqual(Array.from({ length: CURRENT_SCHEMA_VERSION }, (_, index) => index + 1));
    const second = migrateSqliteSchema(owner);
    expect(second.applied).toEqual([]);
    expect(second.toVersion).toBe(CURRENT_SCHEMA_VERSION);
    const tables = owner
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = tables.map((row) => row.name);
    for (const table of ALL_SQLITE_SCHEMA_TABLES) {
      expect(names, table).toContain(table);
    }
    const version = owner.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as {
      v: number;
    };
    expect(version.v).toBe(CURRENT_SCHEMA_VERSION);
    owner.close();
  });

  it('rolls back transactions on error and commits successful transactions', () => {
    const owner = new SqliteConnectionOwner(':memory:');
    migrateSqliteSchema(owner);
    owner.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    owner.transaction(() => {
      owner.prepare('INSERT INTO t (value) VALUES (?)').run('a');
    });
    expect(() =>
      owner.transaction(() => {
        owner.prepare('INSERT INTO t (value) VALUES (?)').run('b');
        throw new Error('boom');
      }),
    ).toThrow('boom');
    const rows = owner.prepare('SELECT value FROM t ORDER BY id').all() as Array<{ value: string }>;
    expect(rows.map((row) => row.value)).toEqual(['a']);
    owner.close();
  });

  it('runs PASSIVE checkpoint and closes idempotently', () => {
    const dbPath = path.join(makeTempDir(), 'wal.sqlite');
    const owner = getSqliteOwner(dbPath);
    migrateSqliteSchema(owner);
    owner.prepare('INSERT INTO runs (id, status, spec_id, spec_hash, record_json, updated_at) VALUES (?,?,?,?,?,?)').run(
      'r-20260101-aaaa',
      'completed',
      'x',
      'hash',
      '{}',
      '2026-01-01T00:00:00.000Z',
    );
    const result = owner.checkpointWithRetry('PASSIVE');
    expect(result.mode).toBe('PASSIVE');
    expect(result.busy).toBe(0);
    expect(result.log).toBeGreaterThanOrEqual(0);
    owner.close();
    owner.close();
    expect(owner.closed).toBe(true);
    expect(() => owner.exec('SELECT 1')).toThrow(/已关闭/);
  });
});

describe('Windows EPERM/EBUSY and SQLITE_BUSY retry policy', () => {
  it('recognizes retryable error codes and ignores others', () => {
    expect(isRetryableSqliteError(codedError('EPERM'))).toBe(true);
    expect(isRetryableSqliteError(codedError('EBUSY'))).toBe(true);
    expect(isRetryableSqliteError(codedError('SQLITE_BUSY'))).toBe(true);
    expect(isRetryableSqliteError(new Error('database is locked'))).toBe(true);
    expect(isRetryableSqliteError(codedError('ENOENT'))).toBe(false);
    expect(isRetryableSqliteError(new Error('syntax error'))).toBe(false);
  });

  it('retries with exponential backoff (20ms → 40ms → …) and returns the result', () => {
    const delays: number[] = [];
    let calls = 0;
    const value = withSqliteRetrySync(
      () => {
        calls += 1;
        if (calls < 3) throw codedError(calls === 1 ? 'EPERM' : 'EBUSY');
        return 'ok';
      },
      {
        sleepSync: (ms) => delays.push(ms),
      },
    );
    expect(value).toBe('ok');
    expect(calls).toBe(3);
    expect(delays).toEqual([20, 40]);
  });

  it('caps backoff at maxDelayMs and throws a diagnostic after maxAttempts', () => {
    const delays: number[] = [];
    expect(() =>
      withSqliteRetrySync(
        () => {
          throw codedError('EBUSY');
        },
        { maxAttempts: 5, baseDelayMs: 20, maxDelayMs: 50, sleepSync: (ms) => delays.push(ms) },
      ),
    ).toThrow(SqliteRetryExhaustedError);
    expect(delays).toEqual([20, 40, 50, 50]);
    try {
      withSqliteRetrySync(() => {
        throw codedError('SQLITE_BUSY');
      }, { maxAttempts: 2, sleepSync: () => {} });
      throw new Error('should not reach');
    } catch (error) {
      expect(error).toBeInstanceOf(SqliteRetryExhaustedError);
      const exhausted = error as SqliteRetryExhaustedError;
      expect(exhausted.attempts).toBe(2);
      expect(exhausted.causeCode).toBe('SQLITE_BUSY');
      expect(exhausted.message).toContain('SQLITE_BUSY');
    }
  });

  it('does not retry non-retryable errors', () => {
    let calls = 0;
    expect(() =>
      withSqliteRetrySync(
        () => {
          calls += 1;
          throw codedError('ENOENT');
        },
        { sleepSync: () => {} },
      ),
    ).toThrow('ENOENT');
    expect(calls).toBe(1);
  });

  it('supports async retry with the same backoff policy', async () => {
    const delays: number[] = [];
    let calls = 0;
    const result = await withSqliteRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw codedError('EPERM');
        return 42;
      },
      { sleepSync: (ms) => delays.push(ms) },
    );
    expect(result).toBe(42);
    expect(delays).toEqual([20, 40]);
  });
});
