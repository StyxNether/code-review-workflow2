import os from 'node:os';
import type { SqliteConnectionOwner } from './sqlite.js';

// ---------------------------------------------------------------------------
// Run locks
// ---------------------------------------------------------------------------

export class RunLockConflictError extends Error {
  readonly code = 'run_locked';
  constructor(message: string) {
    super(message);
    this.name = 'RunLockConflictError';
  }
}

export interface RunLockRow {
  readonly runId: string;
  readonly ownerId: string;
  readonly acquiredAt: string;
  readonly heartbeatAt: string;
  readonly ownerPid?: number;
  readonly ownerHost?: string;
}

interface StoredRunLockRow {
  run_id: string;
  owner_id: string;
  acquired_at: string;
  heartbeat_at: string;
  owner_pid: number | null;
  owner_host: string | null;
}

/** Returns true when a PID exists on this host (EPERM still means alive). */
function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code =
      error !== null && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
    return code === 'EPERM';
  }
}

/**
 * A lock left by a dead process on the same host is stale immediately, even
 * when its heartbeat is recent (hard crash / power loss), while locks from
 * another host or legacy rows without PID fall back to the heartbeat TTL.
 */
export function isRunLockOwnerDead(
  ownerPid: number | null | undefined,
  ownerHost: string | null | undefined,
): boolean {
  if (ownerPid === null || ownerPid === undefined) return false;
  if (ownerHost === null || ownerHost === undefined) return false;
  if (ownerHost !== os.hostname()) return false;
  return !isProcessAlive(ownerPid);
}

function isDeadSameHostOwner(row: StoredRunLockRow): boolean {
  return isRunLockOwnerDead(row.owner_pid, row.owner_host);
}

function storedLockToRow(row: StoredRunLockRow): RunLockRow {
  return {
    runId: row.run_id,
    ownerId: row.owner_id,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    ...(row.owner_pid !== null && row.owner_pid !== undefined ? { ownerPid: row.owner_pid } : {}),
    ...(row.owner_host !== null && row.owner_host !== undefined ? { ownerHost: row.owner_host } : {}),
  };
}

const DEFAULT_LOCK_TTL_MS = 30 * 60 * 1000;

function assertValidTtl(ttlMs: number): void {
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError(`锁租约 ttlMs 必须是有限正数，收到 ${JSON.stringify(ttlMs)}`);
  }
}

export class RunLockService {
  constructor(
    private readonly owner: SqliteConnectionOwner,
    private readonly now: () => Date = () => new Date(),
  ) {}

  acquire(runId: string, ownerId: string, ttlMs = DEFAULT_LOCK_TTL_MS): RunLockRow {
    assertValidTtl(ttlMs);
    const now = this.now();
    const nowIso = now.toISOString();
    const ownerPid = process.pid;
    const ownerHost = os.hostname();
    return this.owner.transaction(() => {
      const row = this.owner
        .prepare('SELECT * FROM run_locks WHERE run_id = ?')
        .get(runId) as StoredRunLockRow | undefined;
      if (row !== undefined) {
        const heartbeat = Date.parse(row.heartbeat_at);
        const staleByHeartbeat = !Number.isFinite(heartbeat) || now.getTime() - heartbeat > ttlMs;
        const stale = staleByHeartbeat || isDeadSameHostOwner(row);
        const sameProcess =
          (row.owner_pid === null ||
            row.owner_pid === undefined ||
            row.owner_pid === ownerPid) &&
          (row.owner_host === null ||
            row.owner_host === undefined ||
            row.owner_host === ownerHost);
        if (!stale && (row.owner_id !== ownerId || !sameProcess)) {
          throw new RunLockConflictError(
            `run ${runId} 已被 ${row.owner_id} 锁定（心跳 ${row.heartbeat_at}）`,
          );
        }
        this.owner
          .prepare(
            `UPDATE run_locks SET owner_id = ?, owner_pid = ?, owner_host = ?, acquired_at = ?, heartbeat_at = ? WHERE run_id = ?`,
          )
          .run(
            ownerId,
            ownerPid,
            ownerHost,
            row.owner_id === ownerId && sameProcess ? row.acquired_at : nowIso,
            nowIso,
            runId,
          );
      } else {
        this.owner
          .prepare(
            'INSERT INTO run_locks (run_id, owner_id, acquired_at, heartbeat_at, owner_pid, owner_host) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(runId, ownerId, nowIso, nowIso, ownerPid, ownerHost);
      }
      const stored = this.owner
        .prepare('SELECT * FROM run_locks WHERE run_id = ?')
        .get(runId) as StoredRunLockRow;
      return storedLockToRow(stored);
    });
  }

  renew(runId: string, ownerId: string, ttlMs = DEFAULT_LOCK_TTL_MS): void {
    assertValidTtl(ttlMs);
    const now = this.now();
    const nowIso = now.toISOString();
    this.owner.transaction(() => {
      const row = this.owner
        .prepare('SELECT * FROM run_locks WHERE run_id = ?')
        .get(runId) as StoredRunLockRow | undefined;
      if (row === undefined || row.owner_id !== ownerId) {
        throw new RunLockConflictError(`run ${runId} 的锁不属于 ${ownerId}`);
      }
      const sameProcess =
        (row.owner_pid === null ||
          row.owner_pid === undefined ||
          row.owner_pid === process.pid) &&
        (row.owner_host === null ||
          row.owner_host === undefined ||
          row.owner_host === os.hostname());
      if (!sameProcess) {
        throw new RunLockConflictError(`run ${runId} 的锁属于其他进程，不能由 ${ownerId} 续约`);
      }
      const heartbeat = Date.parse(row.heartbeat_at);
      const expired = !Number.isFinite(heartbeat) || now.getTime() - heartbeat > ttlMs;
      if (expired || isDeadSameHostOwner(row)) {
        throw new RunLockConflictError(`run ${runId} 的锁租约已过期，不能续约`);
      }
      const result = this.owner
        .prepare(
          'UPDATE run_locks SET heartbeat_at = ? WHERE run_id = ? AND owner_id = ? AND owner_pid IS ? AND owner_host IS ?',
        )
        .run(nowIso, runId, ownerId, row.owner_pid, row.owner_host);
      if (Number(result.changes) === 0) {
        throw new RunLockConflictError(`run ${runId} 的锁不属于 ${ownerId}`);
      }
    });
  }

  release(runId: string, ownerId: string): void {
    this.owner
      .prepare('DELETE FROM run_locks WHERE run_id = ? AND owner_id = ?')
      .run(runId, ownerId);
  }

  get(runId: string): RunLockRow | undefined {
    const row = this.owner
      .prepare('SELECT * FROM run_locks WHERE run_id = ?')
      .get(runId) as StoredRunLockRow | undefined;
    return row === undefined ? undefined : storedLockToRow(row);
  }
}


/**
 * Keeps an exclusive run/session lock fresh during long executions so a
 * healthy holder is never mistaken for a stale (>30 min heartbeat) lock.
 * The returned interval is unref'd and must be cleared with clearInterval.
 */
export function startRunLockHeartbeat(
  locks: RunLockService,
  lockKey: string,
  ownerId: string,
  intervalMs = 60_000,
): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    try {
      locks.renew(lockKey, ownerId);
    } catch {
      // Renewal failures surface when the lock is next needed/released.
    }
  }, intervalMs);
  const handle = timer as { unref?: () => void };
  handle.unref?.();
  return timer;
}
