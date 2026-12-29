import { normalizeForCompare } from '../workspace/path-utils.js';

export interface ReadRecord {
  path: string;
  mtimeMs: number;
  size: number;
  hash: string;
  readAt: string;
}

export interface FileState {
  mtimeMs: number;
  size: number;
  hash: string;
}

export interface FreshnessCheck {
  tracked: boolean;
  fresh: boolean;
  reason?: string;
}

/**
 * In-memory per-session read tracker used for stale-write detection
 * (mtime/hash). M3/M4 can persist or scope it per session.
 */
export class ReadTracker {
  private readonly records = new Map<string, ReadRecord>();
  private readonly clock: () => Date;

  constructor(clock: () => Date = () => new Date()) {
    this.clock = clock;
  }

  private key(sessionId: string, absolutePath: string): string {
    return `${sessionId}\u0000${normalizeForCompare(absolutePath)}`;
  }

  record(sessionId: string, absolutePath: string, state: FileState): ReadRecord {
    const record: ReadRecord = {
      path: absolutePath,
      mtimeMs: state.mtimeMs,
      size: state.size,
      hash: state.hash,
      readAt: this.clock().toISOString(),
    };
    this.records.set(this.key(sessionId, absolutePath), record);
    return record;
  }

  get(sessionId: string, absolutePath: string): ReadRecord | undefined {
    return this.records.get(this.key(sessionId, absolutePath));
  }

  forget(sessionId: string, absolutePath: string): void {
    this.records.delete(this.key(sessionId, absolutePath));
  }

  clear(sessionId?: string): void {
    if (sessionId === undefined) {
      this.records.clear();
      return;
    }
    const prefix = `${sessionId}\u0000`;
    for (const key of [...this.records.keys()]) {
      if (key.startsWith(prefix)) {
        this.records.delete(key);
      }
    }
  }

  /** Compares the current file state against the last recorded read. */
  checkFresh(sessionId: string, absolutePath: string, current: FileState): FreshnessCheck {
    const record = this.get(sessionId, absolutePath);
    if (record === undefined) {
      return { tracked: false, fresh: true };
    }
    if (record.hash !== current.hash || record.size !== current.size) {
      return {
        tracked: true,
        fresh: false,
        reason: '文件在读取后已被修改，请重新读取',
      };
    }
    return { tracked: true, fresh: true };
  }
}
