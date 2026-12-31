import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

function canCreateDirSymlink(): boolean {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crw2-symlink-probe-'));
  try {
    mkdirSync(path.join(dir, 'target'));
    symlinkSync(
      path.join(dir, 'target'),
      path.join(dir, 'link'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const DIR_SYMLINK_AVAILABLE = canCreateDirSymlink();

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

  it('re-checks the schema version inside each migration transaction for concurrent upgrades', () => {
    const dbPath = path.join(makeTempDir(), 'concurrent.sqlite');
    const setupOwner = new SqliteConnectionOwner(dbPath);
    migrateSqliteSchema(setupOwner);
    setupOwner.exec('ALTER TABLE run_locks DROP COLUMN owner_pid');
    setupOwner.exec('ALTER TABLE run_locks DROP COLUMN owner_host');
    setupOwner.exec('DROP INDEX idx_runs_previous_run');
    setupOwner.exec('ALTER TABLE runs DROP COLUMN previous_run_id');
    setupOwner.prepare('DELETE FROM schema_migrations WHERE version >= ?').run(CURRENT_SCHEMA_VERSION - 2);
    setupOwner.close();

    const first = new SqliteConnectionOwner(dbPath);
    const second = new SqliteConnectionOwner(dbPath);
    let simulated = false;
    const originalTransaction = first.transaction.bind(first);
    const proxied = new Proxy(first, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return <T>(fn: () => T): T => {
            if (!simulated) {
              simulated = true;
              // Another process finishes the upgrade before this one takes the write lock.
              migrateSqliteSchema(second);
            }
            return originalTransaction(fn);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const result = migrateSqliteSchema(proxied);
    expect(simulated).toBe(true);
    expect(result.fromVersion).toBe(CURRENT_SCHEMA_VERSION - 3);
    expect(result.applied).toEqual([]);
    expect(result.toVersion).toBe(CURRENT_SCHEMA_VERSION);
    const columns = second.prepare('PRAGMA table_info(run_locks)').all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toEqual(
      expect.arrayContaining(['owner_pid', 'owner_host']),
    );
    const version = second
      .prepare('SELECT MAX(version) AS v FROM schema_migrations')
      .get() as { v: number };
    expect(version.v).toBe(CURRENT_SCHEMA_VERSION);
    expect(migrateSqliteSchema(first).applied).toEqual([]);
    first.close();
    second.close();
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

  it('upgrades v5 role_memory_events to scope-namespaced idempotency keys (migration v6)', () => {
    const dbPath = path.join(makeTempDir(), 'migrate-v6.sqlite');
    const owner = new SqliteConnectionOwner(dbPath);
    migrateSqliteSchema(owner);
    owner.exec('DROP TABLE role_memory_events');
    owner.exec(`CREATE TABLE role_memory_events (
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
    )`);
    const insert = owner.prepare(
      `INSERT INTO role_memory_events
        (role, event_id, idempotency_key, event_type, scope, scope_id, entry_id, target_id, actor, batch_id, ts, line_no, event_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      'reviewer',
      'me_v5event001',
      'shared-key',
      'add',
      'project',
      'proj-1',
      null,
      null,
      'system',
      null,
      '2026-03-01T00:00:00.000Z',
      1,
      '{}',
    );
    owner.exec('DROP INDEX idx_runs_previous_run');
    owner.exec('ALTER TABLE runs DROP COLUMN previous_run_id');
    owner.prepare('DELETE FROM schema_migrations WHERE version >= 6').run();
    const migrated = migrateSqliteSchema(owner);
    expect(migrated.fromVersion).toBe(5);
    expect(migrated.applied).toEqual([6, 7]);
    expect(owner.prepare('SELECT COUNT(*) AS count FROM role_memory_events').get()).toEqual({ count: 1 });
    insert.run(
      'reviewer',
      'me_v6event001',
      'shared-key',
      'add',
      'project',
      'proj-2',
      null,
      null,
      'system',
      null,
      '2026-03-01T00:01:00.000Z',
      2,
      '{}',
    );
    expect(() =>
      insert.run(
        'reviewer',
        'me_v6event002',
        'shared-key',
        'add',
        'project',
        'proj-2',
        null,
        null,
        'system',
        null,
        '2026-03-01T00:02:00.000Z',
        3,
        '{}',
      ),
    ).toThrow(/UNIQUE/);
    owner.close();
  });


  it('migrates session-round run lineage from parent_run_id to previous_run_id (migration v7)', () => {
    const dbPath = path.join(makeTempDir(), 'migrate-v7.sqlite');
    const owner = new SqliteConnectionOwner(dbPath);
    owner.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE runs (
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
    `);
    owner.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (6, ?)').run('2026-01-01T00:00:00.000Z');
    const previous = {
      recordVersion: 1,
      id: 'r-20260101-0001',
      kind: 'run',
      status: 'completed',
      specId: 's',
      specHash: 'h',
      startedAt: '2026-01-01T00:00:00.000Z',
    };
    const sessionRound = {
      ...previous,
      id: 'r-20260101-0002',
      kind: 'session_round',
      sessionId: 's-20260101-abcd',
      parentRunId: 'r-20260101-0001',
    };
    const child = {
      ...previous,
      id: 'r-20260101-0003',
      kind: 'subworkflow',
      parentRunId: 'r-20260101-0002',
    };
    const insert = owner.prepare(
      'INSERT INTO runs (id, session_id, parent_run_id, status, spec_id, spec_hash, record_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insert.run(previous.id, null, null, 'completed', 's', 'h', JSON.stringify(previous), '2026-01-01T00:00:00.000Z');
    insert.run(sessionRound.id, sessionRound.sessionId, previous.id, 'completed', 's', 'h', JSON.stringify(sessionRound), '2026-01-01T00:00:00.000Z');
    insert.run(child.id, sessionRound.sessionId, sessionRound.id, 'completed', 's', 'h', JSON.stringify(child), '2026-01-01T00:00:00.000Z');

    const migrated = migrateSqliteSchema(owner);
    expect(migrated.applied).toEqual([7]);
    const rows = owner.prepare('SELECT id, parent_run_id, previous_run_id, record_json FROM runs ORDER BY id').all() as Array<{
      id: string;
      parent_run_id: string | null;
      previous_run_id: string | null;
      record_json: string;
    }>;
    expect(rows.find((row) => row.id === sessionRound.id)).toMatchObject({
      parent_run_id: null,
      previous_run_id: previous.id,
    });
    const migratedRecord = JSON.parse(rows.find((row) => row.id === sessionRound.id)!.record_json) as Record<string, unknown>;
    expect(migratedRecord.previousRunId).toBe(previous.id);
    expect(migratedRecord.parentRunId).toBeUndefined();
    // True child runs keep parent_run_id and never inherit the session link.
    expect(rows.find((row) => row.id === child.id)).toMatchObject({
      parent_run_id: sessionRound.id,
      previous_run_id: null,
    });
    owner.close();
  });

  it.skipIf(!DIR_SYMLINK_AVAILABLE)(
    'shares one owner across symlink/junction parent aliases before the db file exists',
    () => {
      const root = makeTempDir();
      const realDir = path.join(root, 'real');
      mkdirSync(realDir);
      const linkDir = path.join(root, 'link');
      symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      const viaLink = getSqliteOwner(path.join(linkDir, 'alias.sqlite'));
      const viaReal = getSqliteOwner(path.join(realDir, 'alias.sqlite'));
      expect(viaLink).toBe(viaReal);
      expect(openSqliteOwnerCount()).toBe(1);
      closeAllSqliteOwners();
      const viaRealFirst = getSqliteOwner(path.join(realDir, 'alias.sqlite'));
      const viaLinkSecond = getSqliteOwner(path.join(linkDir, 'alias.sqlite'));
      expect(viaRealFirst).toBe(viaLinkSecond);
      expect(openSqliteOwnerCount()).toBe(1);
      closeAllSqliteOwners();
    },
  );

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

describe('SQLite transaction callback safety', () => {
  it('retries BEGIN busy without running the callback twice', () => {
    const dbPath = path.join(makeTempDir(), 'tx-begin.sqlite');
    const setup = new SqliteConnectionOwner(dbPath);
    setup.exec('CREATE TABLE t (v TEXT NOT NULL)');
    setup.close();
    const holder = new SqliteConnectionOwner(dbPath);
    const contender = new SqliteConnectionOwner(dbPath, { busyTimeoutMs: 0 });
    holder.exec('BEGIN IMMEDIATE');
    let calls = 0;
    let sleeps = 0;
    try {
      const result = contender.transaction(
        () => {
          calls += 1;
          contender.prepare('INSERT INTO t (v) VALUES (?)').run('once');
          return 'ok';
        },
        {
          retryOptions: {
            sleepSync: () => {
              sleeps += 1;
              if (sleeps === 1) holder.exec('COMMIT');
            },
          },
        },
      );
      expect(result).toBe('ok');
    } finally {
      contender.close();
      holder.close();
    }
    expect(calls).toBe(1);
    expect(sleeps).toBe(1);
  });

  it('does not retry a callback that throws SQLITE_BUSY and supports retry:false', () => {
    const dbPath = path.join(makeTempDir(), 'tx-callback.sqlite');
    const owner = new SqliteConnectionOwner(dbPath, { busyTimeoutMs: 0 });
    owner.exec('CREATE TABLE t (v TEXT NOT NULL)');
    let calls = 0;
    let sleeps = 0;
    expect(() =>
      owner.transaction(
        () => {
          calls += 1;
          owner.prepare('INSERT INTO t (v) VALUES (?)').run('x');
          throw codedError('SQLITE_BUSY');
        },
        { retryOptions: { sleepSync: () => (sleeps += 1) } },
      ),
    ).toThrow('SQLITE_BUSY');
    expect(calls).toBe(1);
    expect(sleeps).toBe(0);
    expect(owner.prepare('SELECT COUNT(*) AS count FROM t').get()).toEqual({ count: 0 });
    const holder = new SqliteConnectionOwner(dbPath, { busyTimeoutMs: 0 });
    holder.exec('BEGIN IMMEDIATE');
    let sleepsDisabled = 0;
    try {
      expect(() =>
        owner.transaction(() => 'never', {
          retry: false,
          retryOptions: { sleepSync: () => (sleepsDisabled += 1) },
        }),
      ).toThrow(/SQLITE_BUSY|locked/);
      expect(sleepsDisabled).toBe(0);
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
      owner.close();
    }
  });

  it('retries COMMIT busy without re-running the callback', () => {
    const dbPath = path.join(makeTempDir(), 'tx-commit.sqlite');
    const owner = new SqliteConnectionOwner(dbPath);
    owner.exec('CREATE TABLE t (v TEXT NOT NULL)');
    let calls = 0;
    let commitAttempts = 0;
    const originalPrepare = owner.prepare.bind(owner);
    const spy = vi.spyOn(owner, 'prepare').mockImplementation((sql: string) => {
      if (sql === 'COMMIT') {
        commitAttempts += 1;
        if (commitAttempts === 1) throw codedError('SQLITE_BUSY');
      }
      return originalPrepare(sql);
    });
    try {
      const result = owner.transaction(
        () => {
          calls += 1;
          owner.prepare('INSERT INTO t (v) VALUES (?)').run('once');
          return 'ok';
        },
        { retryOptions: { sleepSync: () => {} } },
      );
      expect(result).toBe('ok');
    } finally {
      spy.mockRestore();
      owner.close();
    }
    expect(calls).toBe(1);
    expect(commitAttempts).toBe(2);
  });
});
