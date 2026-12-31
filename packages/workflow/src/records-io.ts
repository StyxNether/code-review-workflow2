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
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { withSqliteRetrySync } from './sqlite.js';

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
