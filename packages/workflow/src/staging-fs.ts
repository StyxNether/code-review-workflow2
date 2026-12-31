import fs from 'node:fs';
import path from 'node:path';
import { isRetryableSqliteError, withSqliteRetrySync } from './sqlite.js';
import { STAGING_META_PREFIX } from './staging-manifest.js';

/** Filesystem retry and atomic write helpers for staging (Windows lock retries). */

function isRetryableFsError(error: unknown): boolean {
  if (isRetryableSqliteError(error)) return true;
  const code =
    error !== null && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  return code === 'ENOTEMPTY' || code === 'EACCES' || code === 'EAGAIN';
}

/** Filesystem retry wrapper using the same backoff as SQLite (Windows locks). */
export function withFsRetrySync<T>(operation: () => T): T {
  return withSqliteRetrySync(operation, { isRetryable: isRetryableFsError });
}

/**
 * Writes via a temp file in the target directory, fsyncs it, then atomically
 * renames with retry. The target is never removed beforehand, so readers see
 * either the old complete file or the new complete file (no visibility gap).
 */
export function writeFileWithRetry(target: string, content: string | Buffer): void {
  const tmp = path.join(
    path.dirname(target),
    `${STAGING_META_PREFIX}tmp-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const buffer = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
  let fd: number | null = null;
  try {
    withFsRetrySync(() => {
      fd = fs.openSync(tmp, 'w');
      let offset = 0;
      while (offset < buffer.length) {
        const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
        if (written <= 0) throw new Error('writeSync 未写入任何字节');
        offset += written;
      }
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
    });
    withFsRetrySync(() => fs.renameSync(tmp, target));
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort cleanup
      }
    }
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}
