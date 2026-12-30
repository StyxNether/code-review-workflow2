import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ToolArtifactIdSchema } from '@cra2/protocol';

/** SHA-256 hex digest of raw bytes. */
export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Replaces characters that are unsafe in artifact file names. */
export function safeFileSegment(value: string, fallback = 'unknown'): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  // A sanitized segment must never collapse to a dot segment (path traversal).
  if (cleaned === '' || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned.slice(0, 120);
}

/** File-name segment for tool-output artifacts (≤ 120 chars). */
export function artifactFileSegment(value: string, fallback = 'unknown'): string {
  if (ToolArtifactIdSchema.safeParse(value).success) {
    return value;
  }
  // Prefix `_` so a sanitized name can never collide with a whitelisted id
  // (which cannot start with `_`), and append a short hash so distinct invalid
  // ids do not overwrite each other either.
  const hash = sha256Hex(value).slice(0, 8);
  const base = safeFileSegment(value, fallback).slice(0, 120 - 10);
  return `_${base}_${hash}`;
}

/**
 * Atomically replaces `filePath` with `data` via a same-directory temp file and
 * rename. Parent directories are created on demand.
 */
export function atomicWriteBytes(filePath: string, data: Buffer | string): void {
  const directory = path.dirname(filePath);
  mkdirSync(directory, { recursive: true });
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  // Preserve existing POSIX permission bits (e.g. executable scripts) across
  // the temp-file + rename replacement.
  let existingMode: number | undefined;
  try {
    if (existsSync(filePath)) {
      existingMode = statSync(filePath).mode & 0o777;
    }
  } catch {
    existingMode = undefined;
  }
  try {
    writeFileSync(tempPath, data, existingMode !== undefined ? { mode: existingMode } : undefined);
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      if (existsSync(tempPath)) {
        unlinkSync(tempPath);
      }
    } catch {
      // Cleanup failure must not hide the original write error.
    }
    throw error;
  }
}
