import { lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { ToolArtifactIdSchema } from '@cra2/protocol';
import { safeFileSegment } from '../util/fs.js';
import { isPathInside, normalizeForCompare } from '../workspace/path-utils.js';
import type { StorageDatabase } from './database.js';

export interface SessionArtifactFileRef {
  path: string;
  /** Exact basenames owned by the referencing DB row (rejects forged cross-session paths). */
  allowedNames: readonly string[];
}

export interface SessionArtifactCandidates {
  /** Snapshot backup files referenced by `file_snapshots.backup_path`. */
  snapshotFiles: SessionArtifactFileRef[];
  /** Patch journal recovery logs and fallback backups referenced by `patch_journal`. */
  journalFiles: SessionArtifactFileRef[];
  /** Review report files referenced by `reviews.report_path`. */
  reviewFiles: SessionArtifactFileRef[];
}

export interface SessionArtifactCleanupErrorInfo {
  path: string;
  error: unknown;
}

export interface SessionArtifactCleanupResult {
  removed: string[];
  skipped: string[];
  errors: SessionArtifactCleanupErrorInfo[];
}

/** Shared artifact subdirectories whose direct children may be referenced by DB rows. */
const SNAPSHOTS_DIR = 'snapshots';
const PATCH_JOURNALS_DIR = 'patch-journals';
const REVIEWS_DIR = 'reviews';
const RESERVED_ARTIFACT_DIRS = new Set([SNAPSHOTS_DIR, PATCH_JOURNALS_DIR, REVIEWS_DIR]);

function addCandidate(
  list: SessionArtifactFileRef[],
  value: unknown,
  allowedNames: readonly string[],
): void {
  if (typeof value === 'string' && value.trim() !== '') {
    list.push({ path: value, allowedNames });
  }
}

/**
 * Collects artifact file paths owned by a session from its DB rows before the
 * rows are deleted (Design §11.2). Each reference carries the exact filename
 * derived from its owning row id/run_id so forged cross-session paths are
 * skipped; cleanup still re-checks directory containment before unlinking.
 */
export function collectSessionArtifactCandidates(
  database: StorageDatabase,
  sessionId: string,
): SessionArtifactCandidates {
  const sqlite = database.sqlite;
  const snapshotFiles: SessionArtifactFileRef[] = [];
  const snapshotRows = sqlite
    .prepare('SELECT id, backup_path FROM file_snapshots WHERE session_id = ?')
    .all(sessionId) as Array<{ id: string; backup_path: string | null }>;
  for (const row of snapshotRows) {
    addCandidate(snapshotFiles, row.backup_path, [`${row.id}.bin`]);
  }

  const journalFiles: SessionArtifactFileRef[] = [];
  const journalRows = sqlite
    .prepare('SELECT id, journal_path, entries_json FROM patch_journal WHERE session_id = ?')
    .all(sessionId) as Array<{
    id: string;
    journal_path: string | null;
    entries_json: string | null;
  }>;
  for (const row of journalRows) {
    addCandidate(journalFiles, row.journal_path, [`${row.id}.json`]);
    if (row.entries_json === null) {
      continue;
    }
    try {
      const entries = JSON.parse(row.entries_json) as unknown;
      if (Array.isArray(entries)) {
        for (const [index, entry] of entries.entries()) {
          if (typeof entry === 'object' && entry !== null) {
            addCandidate(journalFiles, (entry as { backupPath?: unknown }).backupPath, [
              `${row.id}-${String(index)}.bak`,
            ]);
          }
        }
      }
    } catch {
      // Corrupt journal metadata must not block session deletion; only the
      // untrusted entry paths are dropped while journal_path is still cleaned.
    }
  }

  const reviewFiles: SessionArtifactFileRef[] = [];
  const reviewRows = sqlite
    .prepare('SELECT run_id, report_path FROM reviews WHERE session_id = ?')
    .all(sessionId) as Array<{ run_id: string; report_path: string | null }>;
  for (const row of reviewRows) {
    addCandidate(reviewFiles, row.report_path, [`${row.run_id}.md`, `${row.run_id}.json`]);
  }

  return { snapshotFiles, journalFiles, reviewFiles };
}

function realPathOrUndefined(target: string): string | undefined {
  try {
    return realpathSync.native(target);
  } catch {
    try {
      return realpathSync(target);
    } catch {
      return undefined;
    }
  }
}

function samePath(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

function isStrictlyInside(child: string, parent: string): boolean {
  return !samePath(child, parent) && isPathInside(child, parent);
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null
    ? ((error as { code?: unknown }).code as string | undefined)
    : undefined;
}

function isMissingError(error: unknown): boolean {
  return errorCode(error) === 'ENOENT';
}

/** Returns the real artifacts root only when it exists and is not a link. */
function realArtifactsRoot(artifactsRoot: string): string | undefined {
  let stat;
  try {
    stat = lstatSync(artifactsRoot);
  } catch {
    return undefined;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return undefined;
  }
  return realPathOrUndefined(artifactsRoot);
}

/**
 * Removes a directory tree without following symlinks/junctions. Any linked
 * entry is skipped (leaving its target untouched) and reported; the directory
 * itself is removed only when empty.
 */
function removeTreeNoFollow(
  directory: string,
  realRoot: string,
  result: SessionArtifactCleanupResult,
): void {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (!isMissingError(error)) {
      result.errors.push({ path: directory, error });
    }
    return;
  }
  for (const entry of entries) {
    const child = path.join(directory, entry.name);
    let childStat;
    try {
      childStat = lstatSync(child);
    } catch (error) {
      if (!isMissingError(error)) {
        result.errors.push({ path: child, error });
      }
      continue;
    }
    if (childStat.isSymbolicLink()) {
      result.skipped.push(child);
      continue;
    }
    if (childStat.isDirectory()) {
      const realChild = realPathOrUndefined(child);
      if (
        realChild === undefined ||
        !isStrictlyInside(realChild, realRoot) ||
        path.basename(realChild) !== entry.name
      ) {
        result.skipped.push(child);
        continue;
      }
      removeTreeNoFollow(child, realRoot, result);
      continue;
    }
    if (!childStat.isFile()) {
      result.skipped.push(child);
      continue;
    }
    const realChild = realPathOrUndefined(child);
    if (
      realChild === undefined ||
      !isStrictlyInside(realChild, realRoot) ||
      path.basename(realChild) !== entry.name
    ) {
      result.skipped.push(child);
      continue;
    }
    try {
      unlinkSync(child);
      result.removed.push(child);
    } catch (error) {
      if (!isMissingError(error)) {
        result.errors.push({ path: child, error });
      }
    }
  }
  try {
    rmdirSync(directory);
    result.removed.push(directory);
  } catch (error) {
    const code = errorCode(error);
    if (!isMissingError(error) && code !== 'ENOTEMPTY' && code !== 'EEXIST') {
      result.errors.push({ path: directory, error });
    }
  }
}

/** Cleans `<dataDir>/artifacts/<sessionId>/` (tool outputs / command artifacts). */
function removeSessionOutputDirectory(
  artifactsRoot: string,
  artifactsRootReal: string,
  sessionId: string,
  result: SessionArtifactCleanupResult,
): void {
  // Only delete directories whose name is an exact safe artifact segment and
  // not one of the shared artifact subdirectories; malformed/custom ids are
  // left untouched rather than risking collisions.
  if (
    !ToolArtifactIdSchema.safeParse(sessionId).success ||
    safeFileSegment(sessionId) !== sessionId ||
    RESERVED_ARTIFACT_DIRS.has(sessionId.toLowerCase())
  ) {
    result.skipped.push(sessionId);
    return;
  }
  const directory = path.resolve(artifactsRoot, sessionId);
  if (!isStrictlyInside(directory, artifactsRoot)) {
    result.skipped.push(directory);
    return;
  }
  let stat;
  try {
    stat = lstatSync(directory);
  } catch {
    return;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    result.skipped.push(directory);
    return;
  }
  const realDirectory = realPathOrUndefined(directory);
  if (
    realDirectory === undefined ||
    !isStrictlyInside(realDirectory, artifactsRootReal) ||
    path.basename(realDirectory) !== sessionId
  ) {
    result.skipped.push(directory);
    return;
  }
  removeTreeNoFollow(directory, realDirectory, result);
}

/** Removes DB-referenced files that are direct children of a shared artifacts dir. */
function removeCandidateFiles(
  artifactsRoot: string,
  artifactsRootReal: string,
  subdirName: string,
  candidates: readonly SessionArtifactFileRef[],
  result: SessionArtifactCleanupResult,
): void {
  if (candidates.length === 0) {
    return;
  }
  const sharedDir = path.resolve(artifactsRoot, subdirName);
  let dirStat;
  try {
    dirStat = lstatSync(sharedDir);
  } catch {
    result.skipped.push(...candidates.map((candidate) => candidate.path));
    return;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    result.skipped.push(...candidates.map((candidate) => candidate.path));
    return;
  }
  const realSharedDir = realPathOrUndefined(sharedDir);
  if (
    !isStrictlyInside(sharedDir, artifactsRoot) ||
    realSharedDir === undefined ||
    !isStrictlyInside(realSharedDir, artifactsRootReal)
  ) {
    result.skipped.push(...candidates.map((candidate) => candidate.path));
    return;
  }
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate.path)) {
      result.skipped.push(candidate.path);
      continue;
    }
    const lexical = path.resolve(candidate.path);
    const name = path.basename(lexical);
    if (
      !candidate.allowedNames.includes(name) ||
      !isStrictlyInside(lexical, artifactsRoot) ||
      !samePath(path.dirname(lexical), sharedDir)
    ) {
      result.skipped.push(candidate.path);
      continue;
    }
    const key = normalizeForCompare(lexical);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    let stat;
    try {
      stat = lstatSync(lexical);
    } catch (error) {
      if (!isMissingError(error)) {
        result.errors.push({ path: lexical, error });
      }
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      result.skipped.push(lexical);
      continue;
    }
    const real = realPathOrUndefined(lexical);
    if (
      real === undefined ||
      !isStrictlyInside(real, realSharedDir) ||
      !samePath(path.dirname(real), realSharedDir) ||
      path.basename(real) !== name
    ) {
      result.skipped.push(lexical);
      continue;
    }
    try {
      unlinkSync(lexical);
      result.removed.push(lexical);
    } catch (error) {
      if (!isMissingError(error)) {
        result.errors.push({ path: lexical, error });
      }
    }
  }
}

/**
 * Removes filesystem artifacts owned by a deleted session (tool output
 * directory, snapshot backups, patch journal logs/backups, review reports).
 * Only files inside `<dataDir>/artifacts` are touched; links are never
 * followed and missing artifacts are ignored (Design §11.2).
 */
export function cleanupSessionArtifacts(
  dataDir: string,
  sessionId: string,
  candidates: SessionArtifactCandidates,
): SessionArtifactCleanupResult {
  const result: SessionArtifactCleanupResult = { removed: [], skipped: [], errors: [] };
  const artifactsRoot = path.resolve(dataDir, 'artifacts');
  const rootReal = realArtifactsRoot(artifactsRoot);
  if (rootReal === undefined) {
    return result;
  }
  removeSessionOutputDirectory(artifactsRoot, rootReal, sessionId, result);
  removeCandidateFiles(artifactsRoot, rootReal, SNAPSHOTS_DIR, candidates.snapshotFiles, result);
  removeCandidateFiles(artifactsRoot, rootReal, PATCH_JOURNALS_DIR, candidates.journalFiles, result);
  removeCandidateFiles(artifactsRoot, rootReal, REVIEWS_DIR, candidates.reviewFiles, result);
  return result;
}
