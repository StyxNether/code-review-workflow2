import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ConfigError } from './errors.js';

export interface JsonReadResult {
  exists: boolean;
  data?: unknown;
  error?: string;
}

/**
 * Reads and parses a JSON file without throwing for missing files. Invalid JSON
 * or IO errors are returned as readable error strings so callers can degrade.
 */
export function readJsonFile(filePath: string): JsonReadResult {
  if (!existsSync(filePath)) {
    return { exists: false };
  }
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return { exists: true, data: JSON.parse(raw) as unknown };
  } catch (error) {
    return {
      exists: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function backupFile(filePath: string): void {
  if (!existsSync(filePath)) {
    return;
  }
  try {
    const backupPath = `${filePath}.bak`;
    copyFileSync(filePath, backupPath);
    tightenPermissions(backupPath);
  } catch (error) {
    throw new ConfigError(
      `无法备份 ${filePath}：${error instanceof Error ? error.message : String(error)}`,
      'io_error',
      { cause: error },
    );
  }
}

function tightenPermissions(filePath: string): void {
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best-effort only (Windows/POSIX platform differences); never blocks writes.
  }
}

/**
 * Atomically replaces `filePath` with pretty-printed JSON. The previous file is
 * preserved as `<filePath>.bak`. The temp file lives beside the target so the
 * final rename stays on the same filesystem.
 */
export function writeJsonFileAtomic(filePath: string, value: unknown): void {
  const directory = path.dirname(filePath);
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    backupFile(filePath);
    const content = `${JSON.stringify(value, null, 2)}\n`;
    writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 });
    tightenPermissions(tempPath);
    renameSync(tempPath, filePath);
    tightenPermissions(filePath);
  } catch (error) {
    try {
      if (existsSync(tempPath)) {
        unlinkSync(tempPath);
      }
    } catch {
      // Cleanup failure must not hide the original write error.
    }
    if (error instanceof ConfigError) {
      throw error;
    }
    throw new ConfigError(
      `写入 ${filePath} 失败：${error instanceof Error ? error.message : String(error)}`,
      'io_error',
      { cause: error },
    );
  }
}
