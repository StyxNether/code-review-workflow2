import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { atomicWriteBytes, sha256Hex } from '../util/fs.js';
import { isCredentialPath } from '../workspace/credentials.js';
import type { StorageDatabase } from './database.js';
import { StorageError } from './errors.js';
import { fileSnapshotsTable } from './schema.js';

export interface FileSnapshotRecord {
  id: string;
  sessionId: string;
  runId?: string;
  turnId?: string;
  path: string;
  beforeExists: boolean;
  beforeHash?: string;
  afterHash?: string;
  backupPath?: string;
  /** True when the snapshot intentionally omitted recoverable plaintext (credential paths). */
  redacted?: boolean;
  createdAt: string;
}

export interface RecordSnapshotInput {
  sessionId: string;
  runId?: string;
  turnId?: string;
  /** Absolute path of the affected file. */
  path: string;
  /** Original bytes, or null when the file did not exist before the write. */
  beforeBytes: Buffer | null;
  /** New bytes when known (stored as a hash only). */
  afterBytes?: Buffer | null;
  /**
   * True when the target is a credential-class path (resolved by Workspace).
   * Credential snapshots never persist recoverable plaintext to artifacts.
   */
  credential?: boolean;
}

export interface RestoreSnapshotResult {
  snapshot: FileSnapshotRecord;
  action: 'restored' | 'deleted';
  path: string;
}

/** Storage port for pre-write file snapshots and turn-level rollback. */
export interface SnapshotStore {
  recordSnapshot(input: RecordSnapshotInput): FileSnapshotRecord;
  get(id: string): FileSnapshotRecord | undefined;
  listBySession(sessionId: string): FileSnapshotRecord[];
  listByTurn(sessionId: string, turnId: string): FileSnapshotRecord[];
  restoreSnapshot(id: string): RestoreSnapshotResult;
  /** Restores every file touched in a turn to its state before the turn. */
  restoreTurn(sessionId: string, turnId: string): RestoreSnapshotResult[];
}

type SnapshotRow = typeof fileSnapshotsTable.$inferSelect;

function rowToRecord(row: SnapshotRow): FileSnapshotRecord {
  return {
    id: row.id,
    sessionId: row.sessionId,
    ...(row.runId !== null ? { runId: row.runId } : {}),
    ...(row.turnId !== null ? { turnId: row.turnId } : {}),
    path: row.path,
    beforeExists: row.beforeExists !== 0,
    ...(row.beforeHash !== null ? { beforeHash: row.beforeHash } : {}),
    ...(row.afterHash !== null ? { afterHash: row.afterHash } : {}),
    ...(row.backupPath !== null ? { backupPath: row.backupPath } : {}),
    ...(row.redacted !== 0 ? { redacted: true } : {}),
    createdAt: row.createdAt,
  };
}

/** SQLite + artifacts-backed snapshot store. */
export function createSnapshotStore(database: StorageDatabase): SnapshotStore {
  const { orm } = database;
  const snapshotsDir = path.join(database.dataDir, 'artifacts', 'snapshots');

  function selectById(id: string): FileSnapshotRecord | undefined {
    const row = orm.select().from(fileSnapshotsTable).where(eq(fileSnapshotsTable.id, id)).get();
    return row === undefined ? undefined : rowToRecord(row);
  }

  function selectBySession(sessionId: string): FileSnapshotRecord[] {
    return orm
      .select()
      .from(fileSnapshotsTable)
      .where(eq(fileSnapshotsTable.sessionId, sessionId))
      .orderBy(asc(fileSnapshotsTable.createdAt))
      .all()
      .map(rowToRecord);
  }

  const store: SnapshotStore = {
    recordSnapshot(input) {
      const id = randomUUID();
      const beforeExists = input.beforeBytes !== null;
      const credential = input.credential === true || isCredentialPath(input.path);
      let backupPath: string | undefined;
      let beforeHash: string | undefined;
      if (input.beforeBytes !== null) {
        beforeHash = sha256Hex(input.beforeBytes);
        if (!credential) {
          mkdirSync(snapshotsDir, { recursive: true, mode: 0o700 });
          backupPath = path.join(snapshotsDir, `${id}.bin`);
          writeFileSync(backupPath, input.beforeBytes);
        }
      }
      const record: FileSnapshotRecord = {
        id,
        sessionId: input.sessionId,
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
        path: input.path,
        beforeExists,
        ...(beforeHash !== undefined ? { beforeHash } : {}),
        ...(input.afterBytes !== undefined && input.afterBytes !== null
          ? { afterHash: sha256Hex(input.afterBytes) }
          : {}),
        ...(backupPath !== undefined ? { backupPath } : {}),
        ...(credential ? { redacted: true } : {}),
        createdAt: database.now(),
      };
      orm
        .insert(fileSnapshotsTable)
        .values({
          id: record.id,
          sessionId: record.sessionId,
          runId: record.runId ?? null,
          turnId: record.turnId ?? null,
          path: record.path,
          beforeExists: record.beforeExists ? 1 : 0,
          beforeHash: record.beforeHash ?? null,
          afterHash: record.afterHash ?? null,
          backupPath: record.backupPath ?? null,
          redacted: credential ? 1 : 0,
          createdAt: record.createdAt,
        })
        .run();
      return record;
    },
    get(id) {
      return selectById(id);
    },
    listBySession(sessionId) {
      return selectBySession(sessionId);
    },
    listByTurn(sessionId, turnId) {
      return selectBySession(sessionId).filter((record) => record.turnId === turnId);
    },
    restoreSnapshot(id) {
      const snapshot = selectById(id);
      if (snapshot === undefined) {
        throw new StorageError(`快照不存在：${id}`, 'not_found');
      }
      if (!snapshot.beforeExists) {
        if (existsSync(snapshot.path)) {
          unlinkSync(snapshot.path);
        }
        return { snapshot, action: 'deleted', path: snapshot.path };
      }
      if (snapshot.backupPath === undefined) {
        if (snapshot.redacted === true || isCredentialPath(snapshot.path)) {
          throw new StorageError(
            `凭证类文件写前快照不保存可恢复原文，无法回滚该文件：${snapshot.path}`,
            'unrecoverable',
          );
        }
        throw new StorageError(`快照备份文件缺失：${snapshot.path}`, 'not_found');
      }
      if (!existsSync(snapshot.backupPath)) {
        throw new StorageError(`快照备份文件缺失：${snapshot.backupPath}`, 'not_found');
      }
      const bytes = readFileSync(snapshot.backupPath);
      atomicWriteBytes(snapshot.path, bytes);
      return { snapshot, action: 'restored', path: snapshot.path };
    },
    restoreTurn(sessionId, turnId) {
      const records = store.listByTurn(sessionId, turnId);
      const results: RestoreSnapshotResult[] = [];
      // Reverse chronological order: the earliest snapshot of each file wins,
      // restoring the state before the turn started.
      for (const record of [...records].reverse()) {
        results.push(store.restoreSnapshot(record.id));
      }
      return results;
    },
  };
  return store;
}
