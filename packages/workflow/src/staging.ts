import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson } from '@cra2/protocol';
import { isRetryableSqliteError, withSqliteRetrySync, type SqliteConnectionOwner } from './sqlite.js';
import type { ArtifactRef } from './state.js';

/**
 * Version directory & staging (Design §5.6): every node attempt writes only to
 * `.staging/<executionKey>/<attemptKey>/` as a copy-on-write overlay on a fixed
 * base version. Commits validate limits, build a deterministic manifest, and
 * atomically allocate `code_v(N+1)` (tmp dir + rename) inside a SQLite
 * transaction so concurrent fixers never interleave version numbers.
 */

export const DEFAULT_STAGING_LIMITS = {
  maxFiles: 20,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 1024 * 1024,
} as const;

export interface StagingLimits {
  readonly maxFiles: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
}

const STAGING_META_PREFIX = '.crw2-';
const DELETIONS_META_FILE = '.crw2-deletions.json';
const COMMIT_META_FILE = '.crw2-commit.json';

export type StagingErrorCode =
  | 'path_invalid'
  | 'limit_exceeded'
  | 'binary_file'
  | 'version_conflict'
  | 'version_missing'
  | 'write_forbidden'
  | 'manifest_invalid';

export class StagingError extends Error {
  readonly code: StagingErrorCode;
  constructor(code: StagingErrorCode, message: string) {
    super(message);
    this.name = 'StagingError';
    this.code = code;
  }
}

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

export function sha256Buffer(data: Buffer | string): string {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Normalizes and validates a version-internal relative file path. Rejects
 * absolute paths, drive letters, `..`, `.`, NUL/control chars and reserved
 * Windows device names. Returns a forward-slash path.
 */
export function normalizeVersionPath(input: string): string {
  if (typeof input !== 'string' || input.length === 0) {
    throw new StagingError('path_invalid', '文件路径不能为空');
  }
  if (input.includes('\u0000')) {
    throw new StagingError('path_invalid', `文件路径包含 NUL 字符：${JSON.stringify(input)}`);
  }
  const normalized = input.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new StagingError('path_invalid', `不允许绝对路径：${JSON.stringify(input)}`);
  }
  const segments = normalized.split('/');
  const safeSegments: string[] = [];
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      throw new StagingError('path_invalid', `路径包含非法片段：${JSON.stringify(input)}`);
    }
    if (/[\u0000-\u001f]/.test(segment) || /[<>:"|?*]/.test(segment)) {
      throw new StagingError('path_invalid', `路径包含非法字符：${JSON.stringify(input)}`);
    }
    if (segment.endsWith('.') || segment.endsWith(' ')) {
      throw new StagingError('path_invalid', `路径片段不能以点或空格结尾：${JSON.stringify(input)}`);
    }
    const baseName = segment.split('.')[0]!.toUpperCase();
    if (
      /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(baseName) ||
      segment.toLowerCase().startsWith(STAGING_META_PREFIX)
    ) {
      throw new StagingError('path_invalid', `路径使用了保留名称：${JSON.stringify(input)}`);
    }
    safeSegments.push(segment);
  }
  const normalizedResult = safeSegments.join('/');
  if (normalizedResult === 'manifest.json') {
    throw new StagingError('path_invalid', '根 manifest.json 为版本保留文件，不能由节点写入');
  }
  return normalizedResult;
}

/** Validates a version/directory name (e.g. `code_v1`, `code_input`). */
export function assertVersionName(name: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)) {
    throw new StagingError('path_invalid', `无效的版本名：${JSON.stringify(name)}`);
  }
  return name;
}

function assertKeySegment(executionKey: string, attemptKey: string): void {
  if (!/^[A-Za-z][A-Za-z0-9_-]*@[1-9]\d{0,14}$/.test(executionKey)) {
    throw new StagingError('path_invalid', `无效的 executionKey：${JSON.stringify(executionKey)}`);
  }
  if (!attemptKey.startsWith(`${executionKey}@`) || !/^[A-Za-z][A-Za-z0-9_-]*@[1-9]\d{0,14}@[1-9]\d{0,14}$/.test(attemptKey)) {
    throw new StagingError('path_invalid', `无效的 attemptKey：${JSON.stringify(attemptKey)}`);
  }
}

function isPathInside(root: string, candidate: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  const relative = path.relative(resolvedRoot, resolved);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function decodeUtf8Text(buffer: Buffer, label: string): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new StagingError('binary_file', `${label} 不是可解码的 UTF-8 文本`);
  }
  if (text.includes('\u0000')) {
    throw new StagingError('binary_file', `${label} 包含 NUL 字节，不是文本文件`);
  }
  return text;
}

export function countTextLines(text: string): number {
  if (text.length === 0) return 0;
  const newlines = (text.match(/\n/g) ?? []).length;
  return newlines + (text.endsWith('\n') ? 0 : 1);
}

export interface ManifestFile {
  readonly path: string;
  readonly sha256: string;
  readonly lines: number;
  readonly bytes: number;
}

export interface VersionManifest {
  readonly version: string;
  readonly files: readonly ManifestFile[];
  readonly totalBytes: number;
  readonly fingerprint: string;
}

export function computeManifestFingerprint(
  files: readonly Pick<ManifestFile, 'path' | 'sha256' | 'lines' | 'bytes'>[],
): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return `sha256:${sha256Hex(
    canonicalJson(
      sorted.map((file) => ({
        path: file.path,
        sha256: file.sha256,
        lines: file.lines,
        bytes: file.bytes,
      })) as unknown as Record<string, unknown>[],
    ),
  )}`;
}

export function computeManifestFromEntries(
  version: string,
  entries: ReadonlyArray<{ readonly path: string; readonly content: Buffer }>,
  limits: StagingLimits = DEFAULT_STAGING_LIMITS,
): VersionManifest {
  assertVersionName(version);
  if (entries.length > limits.maxFiles) {
    throw new StagingError(
      'limit_exceeded',
      `文件数 ${entries.length} 超过限额 ${limits.maxFiles}`,
    );
  }
  const seen = new Set<string>();
  const files: ManifestFile[] = [];
  let totalBytes = 0;
  for (const entry of entries) {
    const normalized = normalizeVersionPath(entry.path);
    if (seen.has(normalized) || seen.has(normalized.toLowerCase())) {
      throw new StagingError('path_invalid', `重复或大小写冲突的文件路径：${normalized}`);
    }
    seen.add(normalized);
    seen.add(normalized.toLowerCase());
    if (entry.content.length > limits.maxFileBytes) {
      throw new StagingError(
        'limit_exceeded',
        `文件 "${normalized}" 大小 ${entry.content.length} 超过单文件限额 ${limits.maxFileBytes}`,
      );
    }
    totalBytes += entry.content.length;
    if (totalBytes > limits.maxTotalBytes) {
      throw new StagingError(
        'limit_exceeded',
        `版本总量 ${totalBytes} 超过限额 ${limits.maxTotalBytes}`,
      );
    }
    const text = decodeUtf8Text(entry.content, `文件 "${normalized}"`);
    files.push({
      path: normalized,
      sha256: sha256Buffer(entry.content),
      lines: countTextLines(text),
      bytes: entry.content.length,
    });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    version,
    files,
    totalBytes,
    fingerprint: computeManifestFingerprint(files),
  };
}

export function parseVersionManifest(raw: unknown): VersionManifest {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new StagingError('manifest_invalid', 'manifest 必须是对象');
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.version !== 'string') {
    throw new StagingError('manifest_invalid', 'manifest.version 必须是字符串');
  }
  assertVersionName(record.version);
  if (!Array.isArray(record.files)) {
    throw new StagingError('manifest_invalid', 'manifest.files 必须是数组');
  }
  const files: ManifestFile[] = [];
  for (const item of record.files) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new StagingError('manifest_invalid', 'manifest.files 项必须是对象');
    }
    const f = item as Record<string, unknown>;
    if (
      typeof f.path !== 'string' ||
      typeof f.sha256 !== 'string' ||
      typeof f.lines !== 'number' ||
      typeof f.bytes !== 'number'
    ) {
      throw new StagingError('manifest_invalid', 'manifest.files 项字段不完整');
    }
    files.push({
      path: normalizeVersionPath(f.path),
      sha256: f.sha256,
      lines: f.lines,
      bytes: f.bytes,
    });
  }
  if (typeof record.totalBytes !== 'number') {
    throw new StagingError('manifest_invalid', 'manifest.totalBytes 必须是数字');
  }
  const expected = computeManifestFingerprint(files);
  if (record.fingerprint !== expected) {
    throw new StagingError('manifest_invalid', 'manifest.fingerprint 与文件列表不一致');
  }
  return {
    version: record.version,
    files,
    totalBytes: record.totalBytes,
    fingerprint: expected,
  };
}

function readDirectoryFiles(root: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  if (!fs.existsSync(root)) return files;
  const walk = (dir: string, prefix: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name.startsWith(STAGING_META_PREFIX) ||
        (prefix.length === 0 && entry.name === 'manifest.json')
      ) {
        continue;
      }
      const full = path.join(dir, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new StagingError('path_invalid', `不允许符号链接：${prefix}${entry.name}`);
      }
      const relative = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
      if (stat.isDirectory()) {
        walk(full, relative);
      } else if (stat.isFile()) {
        files.set(normalizeVersionPath(relative), fs.readFileSync(full));
      }
    }
  };
  walk(root, '');
  return files;
}

function readManifestFile(dir: string): VersionManifest | undefined {
  const manifestPath = path.join(dir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return undefined;
  try {
    return parseVersionManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
  } catch {
    return undefined;
  }
}

export interface StagingCommitResult {
  readonly version: string;
  readonly versionNo: number;
  readonly manifest: VersionManifest;
  readonly fingerprint: string;
  readonly dir: string;
  readonly alreadyCommitted: boolean;
  readonly changedPaths: readonly string[];
  readonly deletedPaths: readonly string[];
}

export interface VersionRow {
  readonly runId: string;
  readonly versionName: string;
  readonly versionNo: number | null;
  readonly fingerprint: string;
  readonly manifest: VersionManifest;
  readonly commitKey?: string;
  readonly approvalId?: string;
  readonly createdAt: string;
}

interface VersionDbRow {
  run_id: string;
  version_name: string;
  version_no: number | null;
  fingerprint: string;
  manifest_json: string;
  commit_key: string | null;
  approval_id: string | null;
  created_at: string;
}

function rowToVersion(row: VersionDbRow): VersionRow {
  return {
    runId: row.run_id,
    versionName: row.version_name,
    versionNo: row.version_no,
    fingerprint: row.fingerprint,
    manifest: parseVersionManifest(JSON.parse(row.manifest_json)),
    ...(row.commit_key !== null ? { commitKey: row.commit_key } : {}),
    ...(row.approval_id !== null ? { approvalId: row.approval_id } : {}),
    createdAt: row.created_at,
  };
}

export interface VersionStoreOptions {
  readonly runDir: string;
  readonly runId: string;
  readonly owner: SqliteConnectionOwner;
  readonly limits?: StagingLimits;
  readonly now?: () => Date;
}

/** Cross-run version seed spec (session continuity / restart-from-version). */
export interface SeededVersionSpec {
  readonly sourceRunDir: string;
  readonly sourceVersion: string;
  readonly targetName: string;
}

/**
 * Owns a run's workspace (`workspace/code_vN`), staging overlays and the
 * SQLite version index. Old versions are never written by the API; every new
 * version is built in a temporary directory and renamed into place.
 */
export class VersionStore {
  readonly runDir: string;
  readonly runId: string;
  readonly owner: SqliteConnectionOwner;
  readonly limits: StagingLimits;
  readonly workspaceDir: string;
  readonly stagingRoot: string;
  private readonly now: () => Date;

  constructor(options: VersionStoreOptions) {
    this.runDir = path.resolve(options.runDir);
    this.runId = options.runId;
    this.owner = options.owner;
    this.limits = options.limits ?? DEFAULT_STAGING_LIMITS;
    this.workspaceDir = path.join(this.runDir, 'workspace');
    this.stagingRoot = path.join(this.runDir, '.staging');
    this.now = options.now ?? (() => new Date());
  }

  versionDir(name: string): string {
    assertVersionName(name);
    const dir = path.resolve(this.workspaceDir, name);
    if (!isPathInside(this.workspaceDir, dir) || path.dirname(dir) !== path.resolve(this.workspaceDir)) {
      throw new StagingError('path_invalid', `版本目录越界：${JSON.stringify(name)}`);
    }
    return dir;
  }

  stagingDirFor(executionKey: string, attemptKey: string): string {
    assertKeySegment(executionKey, attemptKey);
    const dir = path.resolve(this.stagingRoot, executionKey, attemptKey);
    if (!isPathInside(this.stagingRoot, dir)) {
      throw new StagingError('path_invalid', 'staging 路径越界');
    }
    return dir;
  }

  ensureStaging(executionKey: string, attemptKey: string): string {
    const dir = this.stagingDirFor(executionKey, attemptKey);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Removes a single attempt's staging overlay (failure/abandon/discard). */
  discardStaging(executionKey: string, attemptKey: string): void {
    const dir = this.stagingDirFor(executionKey, attemptKey);
    if (fs.existsSync(dir)) {
      withFsRetrySync(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 }));
    }
    const parent = path.dirname(dir);
    try {
      if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
    } catch {
      // best-effort cleanup of empty parent
    }
  }

  /** Reads a version directory's files and manifest (or undefined when absent). */
  readVersion(
    versionName: string,
  ): { readonly manifest: VersionManifest; readonly files: Map<string, Buffer> } | undefined {
    const dir = this.versionDir(versionName);
    const manifest = readManifestFile(dir);
    if (manifest === undefined) return undefined;
    const files = readDirectoryFiles(dir);
    const expected = new Set(manifest.files.map((file) => file.path));
    for (const fileEntry of manifest.files) {
      const buffer = files.get(fileEntry.path);
      if (buffer === undefined) {
        throw new StagingError('manifest_invalid', `版本 ${versionName} 缺少 manifest 文件：${fileEntry.path}`);
      }
      if (buffer.length !== fileEntry.bytes || sha256Buffer(buffer) !== fileEntry.sha256) {
        throw new StagingError('manifest_invalid', `版本 ${versionName} 文件与 manifest 不一致：${fileEntry.path}`);
      }
    }
    for (const actualPath of files.keys()) {
      if (!expected.has(actualPath)) {
        throw new StagingError('manifest_invalid', `版本 ${versionName} 含 manifest 外文件：${actualPath}`);
      }
    }
    return { manifest, files };
  }

  readVersionFile(versionName: string, relativePath: string): string | undefined {
    const normalized = normalizeVersionPath(relativePath);
    const version = this.readVersion(versionName);
    const buffer = version?.files.get(normalized);
    return buffer === undefined ? undefined : decodeUtf8Text(buffer, `版本文件 "${normalized}"`);
  }

  private safeStagingTarget(stagingDir: string, relativePath: string): string {
    const normalized = normalizeVersionPath(relativePath);
    const root = path.resolve(stagingDir);
    const target = path.resolve(root, normalized);
    if (!isPathInside(root, target)) {
      throw new StagingError('path_invalid', `目标路径越界：${JSON.stringify(relativePath)}`);
    }
    if (fs.existsSync(root) && fs.lstatSync(root).isSymbolicLink()) {
      throw new StagingError('path_invalid', 'staging 根不能是符号链接');
    }
    let current = root;
    for (const segment of normalized.split('/')) {
      current = path.join(current, segment);
      if (!fs.existsSync(current)) break;
      if (fs.lstatSync(current).isSymbolicLink()) {
        throw new StagingError(
          'path_invalid',
          `staging 路径包含符号链接/目录联接：${JSON.stringify(relativePath)}`,
        );
      }
    }
    return target;
  }

  readStagingFilePath(stagingDir: string, relativePath: string): string {
    return this.safeStagingTarget(stagingDir, relativePath);
  }

  listStagingTombstones(stagingDir: string): string[] {
    const metaPath = path.join(stagingDir, DELETIONS_META_FILE);
    if (!fs.existsSync(metaPath)) return [];
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((item): item is string => typeof item === 'string').map(normalizeVersionPath);
    } catch {
      return [];
    }
  }

  private writeTombstones(stagingDir: string, paths: readonly string[]): void {
    const metaPath = path.join(stagingDir, DELETIONS_META_FILE);
    const unique = [...new Set(paths)].sort();
    if (unique.length === 0) {
      if (fs.existsSync(metaPath)) fs.rmSync(metaPath, { force: true });
      return;
    }
    writeFileWithRetry(metaPath, `${JSON.stringify(unique)}\n`);
  }

  stageDeletion(stagingDir: string, relativePath: string): void {
    const normalized = normalizeVersionPath(relativePath);
    fs.mkdirSync(stagingDir, { recursive: true });
    const tombstones = new Set(this.listStagingTombstones(stagingDir));
    tombstones.add(normalized);
    this.writeTombstones(stagingDir, [...tombstones]);
    const stagedFile = this.safeStagingTarget(stagingDir, normalized);
    if (fs.existsSync(stagedFile)) {
      withFsRetrySync(() => fs.rmSync(stagedFile, { force: true }));
    }
  }

  private effectiveFiles(
    stagingDir: string,
    baseVersion?: string,
  ): {
    files: Map<string, Buffer>;
    baseFiles: Map<string, Buffer>;
    tombstones: Set<string>;
  } {
    const base = baseVersion !== undefined ? this.readVersion(baseVersion) : undefined;
    if (baseVersion !== undefined && base === undefined) {
      throw new StagingError('version_missing', `base 版本不存在：${baseVersion}`);
    }
    const baseFiles = base?.files ?? new Map<string, Buffer>();
    const tombstones = new Set(this.listStagingTombstones(stagingDir));
    const staged = readDirectoryFiles(stagingDir);
    const files = new Map<string, Buffer>();
    for (const [filePath, buffer] of baseFiles) {
      if (!tombstones.has(filePath)) files.set(filePath, buffer);
    }
    for (const [filePath, buffer] of staged) {
      if (!tombstones.has(filePath)) files.set(filePath, buffer);
    }
    return { files, baseFiles, tombstones };
  }

  /** Lists effective files (base + staging overlay - tombstones). */
  listEffectiveFiles(stagingDir: string, baseVersion?: string): string[] {
    return [...this.effectiveFiles(stagingDir, baseVersion).files.keys()].sort();
  }

  readEffectiveFile(stagingDir: string, relativePath: string, baseVersion?: string): string | undefined {
    const normalized = normalizeVersionPath(relativePath);
    const stagedTarget = this.safeStagingTarget(stagingDir, normalized);
    if (fs.existsSync(stagedTarget)) {
      const stage = readDirectoryFiles(stagingDir);
      const buffer = stage.get(normalized);
      if (buffer !== undefined) return decodeUtf8Text(buffer, `staging 文件 "${normalized}"`);
    }
    if (baseVersion === undefined) return undefined;
    const base = this.readVersion(baseVersion);
    const buffer = base?.files.get(normalized);
    return buffer === undefined ? undefined : decodeUtf8Text(buffer, `版本文件 "${normalized}"`);
  }

  writeStagingFile(stagingDir: string, relativePath: string, content: string): void {
    const normalized = normalizeVersionPath(relativePath);
    const target = this.safeStagingTarget(stagingDir, normalized);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    writeFileWithRetry(target, content);
    const tombstones = this.listStagingTombstones(stagingDir).filter((item) => item !== normalized);
    if (tombstones.length !== this.listStagingTombstones(stagingDir).length) {
      this.writeTombstones(stagingDir, tombstones);
    }
  }

  editStagingFile(
    stagingDir: string,
    relativePath: string,
    oldText: string,
    newText: string,
    replaceAll = false,
    baseVersion?: string,
  ): void {
    const current = this.readEffectiveFile(stagingDir, relativePath, baseVersion);
    if (current === undefined) {
      throw new StagingError('version_missing', `文件不存在：${relativePath}`);
    }
    if (!current.includes(oldText)) {
      throw new Error(`edit_file: 未找到要替换的文本（${relativePath}）`);
    }
    const next = replaceAll ? current.split(oldText).join(newText) : current.replace(oldText, () => newText);
    this.writeStagingFile(stagingDir, relativePath, next);
  }

  /**
   * Applies a unified diff to the staging workspace. Supports `---`/`+++`
   * headers, `@@` hunks, context/removal/addition lines and file deletion
   * (`+++ /dev/null`).
   */
  applyPatchToStaging(stagingDir: string, patchText: string, baseVersion?: string): string[] {
    const sections = parseUnifiedDiffSections(patchText);
    if (sections.length === 0) throw new Error('apply_patch: 未找到有效的 unified diff 文件段');
    const touched: string[] = [];
    for (const section of sections) {
      if (section.newPath === null) {
        this.stageDeletion(stagingDir, section.oldPath);
        touched.push(section.oldPath);
        continue;
      }
      const targetPath = section.newPath;
      const previous = this.readEffectiveFile(stagingDir, targetPath, baseVersion) ?? '';
      const next = applyHunksToContent(previous, section.hunks);
      this.writeStagingFile(stagingDir, targetPath, next);
      touched.push(targetPath);
    }
    return touched;
  }

  /** Lists effective files matching a simple glob (`*`, `**`, `?`). */
  globEffectiveFiles(stagingDir: string, pattern: string, baseVersion?: string): string[] {
    const files = this.listEffectiveFiles(stagingDir, baseVersion);
    const matcher = globToRegExp(pattern);
    return files.filter((filePath) => matcher.test(filePath));
  }

  grepEffectiveFiles(
    stagingDir: string,
    pattern: string,
    baseVersion?: string,
    options: { readonly pathPrefix?: string; readonly glob?: string; readonly maxResults?: number } = {},
  ): Array<{ readonly path: string; readonly line: number; readonly text: string }> {
    let regex: RegExp;
    try {
      regex = new RegExp(pattern);
    } catch (error) {
      throw new Error(`grep 模式无效：${error instanceof Error ? error.message : String(error)}`);
    }
    const maxResults = options.maxResults ?? 200;
    const globMatcher = options.glob !== undefined ? globToRegExp(options.glob) : undefined;
    const results: Array<{ path: string; line: number; text: string }> = [];
    for (const filePath of this.listEffectiveFiles(stagingDir, baseVersion)) {
      if (options.pathPrefix !== undefined && !filePath.startsWith(options.pathPrefix.replace(/\\/g, '/'))) {
        continue;
      }
      if (globMatcher !== undefined && !globMatcher.test(filePath)) continue;
      const content = this.readEffectiveFile(stagingDir, filePath, baseVersion) ?? '';
      const lines = content.split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        if (regex.test(lines[index] ?? '')) {
          results.push({ path: filePath, line: index + 1, text: lines[index] ?? '' });
          if (results.length >= maxResults) return results;
        }
      }
    }
    return results;
  }

  /** Validates staging and computes effective manifest + changes against base. */
  validateStaging(
    stagingDir: string,
    baseVersion?: string,
    versionName = 'code_v1',
  ): {
    readonly manifest: VersionManifest;
    readonly files: Map<string, Buffer>;
    readonly changedPaths: readonly string[];
    readonly deletedPaths: readonly string[];
  } {
    const { files, baseFiles, tombstones } = this.effectiveFiles(stagingDir, baseVersion);
    const entries = [...files.entries()].map(([filePath, content]) => ({ path: filePath, content }));
    const manifest = computeManifestFromEntries(versionName, entries, this.limits);
    const changedPaths: string[] = [];
    for (const [filePath, content] of files) {
      const baseContent = baseFiles.get(filePath);
      if (baseContent === undefined || !baseContent.equals(content)) changedPaths.push(filePath);
    }
    const deletedPaths = [...tombstones].sort();
    return { manifest, files, changedPaths: changedPaths.sort(), deletedPaths };
  }

  /**
   * Commits staging into a new immutable `code_vN` version. When `commitKey`
   * already produced a version (retry/replay/crash recovery), returns that
   * existing version without allocating a new number (exactly-once).
   */
  commitStaging(input: {
    readonly executionKey: string;
    readonly attemptKey: string;
    readonly baseVersion?: string;
    readonly commitKey?: string;
    readonly approvalId?: string;
  }): StagingCommitResult {
    assertKeySegment(input.executionKey, input.attemptKey);
    const stagingDir = this.stagingDirFor(input.executionKey, input.attemptKey);
    if (input.commitKey !== undefined) {
      const existing = this.findVersionByCommitKey(input.commitKey);
      if (existing !== undefined) {
        const staging = this.effectiveFiles(stagingDir, input.baseVersion);
        const changedPaths = diffChangedPaths(staging.files, staging.baseFiles);
        const deletedPaths = [...staging.tombstones].sort();
        try {
          this.discardStaging(input.executionKey, input.attemptKey);
        } catch {
          // Staging cleanup is best-effort once a committed version exists.
        }
        return {
          version: existing.versionName,
          versionNo: existing.versionNo ?? 0,
          manifest: existing.manifest,
          fingerprint: existing.fingerprint,
          dir: this.versionDir(existing.versionName),
          alreadyCommitted: true,
          changedPaths,
          deletedPaths,
        };
      }
    }
    const preliminary = this.validateStaging(stagingDir, input.baseVersion, 'code_v1');
    const now = this.now().toISOString();
    const committed = this.owner.transaction(() => {
      if (input.commitKey !== undefined) {
        const existing = this.findVersionByCommitKey(input.commitKey);
        if (existing !== undefined) {
          return { existing };
        }
      }
      this.syncVersionIndexFromDisk();
      if (input.commitKey !== undefined) {
        const synced = this.findVersionByCommitKey(input.commitKey);
        if (synced !== undefined) {
          return { existing: synced };
        }
      }
      const numbers = this.owner
        .prepare(
          'SELECT COALESCE(MAX(version_no), 0) AS maxNo FROM code_versions WHERE run_id = ?',
        )
        .get(this.runId) as { maxNo: number };
      const diskMax = maxDiskVersionNumber(this.workspaceDir);
      const nextNo = Math.max(numbers.maxNo, diskMax) + 1;
      const versionName = `code_v${nextNo}`;
      const manifest = computeManifestFromEntries(
        versionName,
        [...preliminary.files.entries()].map(([filePath, content]) => ({ path: filePath, content })),
        this.limits,
      );
      const finalDir = this.versionDir(versionName);
      const tmpDir = path.join(
        this.workspaceDir,
        `${versionName}.tmp-${input.executionKey}-${input.attemptKey}`,
      );
      if (fs.existsSync(tmpDir)) {
        withFsRetrySync(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
      }
      fs.mkdirSync(tmpDir, { recursive: true });
      for (const [filePath, content] of preliminary.files) {
        const target = path.join(tmpDir, ...filePath.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        writeFileWithRetry(target, content);
      }
      writeFileWithRetry(path.join(tmpDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
      const commitMeta: Record<string, unknown> = {
        executionKey: input.executionKey,
        attemptKey: input.attemptKey,
        ...(input.commitKey !== undefined ? { commitKey: input.commitKey } : {}),
        ...(input.approvalId !== undefined ? { approvalId: input.approvalId } : {}),
      };
      writeFileWithRetry(
        path.join(tmpDir, COMMIT_META_FILE),
        `${JSON.stringify(commitMeta, null, 2)}\n`,
      );
      if (fs.existsSync(finalDir)) {
        throw new StagingError('version_conflict', `目标版本目录已存在：${versionName}`);
      }
      withFsRetrySync(() => fs.renameSync(tmpDir, finalDir));
      this.insertVersionRow({
        versionName,
        versionNo: nextNo,
        fingerprint: manifest.fingerprint,
        manifest,
        commitKey: input.commitKey,
        approvalId: input.approvalId,
        executionKey: input.executionKey,
        attemptKey: input.attemptKey,
        createdAt: now,
      });
      return { versionName, versionNo: nextNo, manifest };
    });
    if ('existing' in committed && committed.existing !== undefined) {
      const existing = committed.existing;
      try {
        this.discardStaging(input.executionKey, input.attemptKey);
      } catch {
        // best-effort staging cleanup
      }
      return {
        version: existing.versionName,
        versionNo: existing.versionNo ?? 0,
        manifest: existing.manifest,
        fingerprint: existing.fingerprint,
        dir: this.versionDir(existing.versionName),
        alreadyCommitted: true,
        changedPaths: preliminary.changedPaths,
        deletedPaths: preliminary.deletedPaths,
      };
    }
    try {
      this.discardStaging(input.executionKey, input.attemptKey);
    } catch {
      // best-effort staging cleanup
    }
    return {
      version: committed.versionName,
      versionNo: committed.versionNo,
      manifest: committed.manifest,
      fingerprint: committed.manifest.fingerprint,
      dir: this.versionDir(committed.versionName),
      alreadyCommitted: false,
      changedPaths: preliminary.changedPaths,
      deletedPaths: preliminary.deletedPaths,
    };
  }

  /**
   * Copies an existing version directory into a named version (tool
   * `copy_version`). Idempotent when target already has the same fingerprint.
   */
  copyVersion(sourceVersion: string, targetVersion: string): VersionRow {
    assertVersionName(sourceVersion);
    assertVersionName(targetVersion);
    if (/^code_v\d+$/.test(targetVersion)) {
      throw new StagingError('path_invalid', `copy_version 目标不能使用保留版本名 ${targetVersion}`);
    }
    const source = this.readVersion(sourceVersion);
    if (source === undefined) {
      throw new StagingError('version_missing', `源版本不存在：${sourceVersion}`);
    }
    let existingTarget: ReturnType<VersionStore['readVersion']>;
    if (fs.existsSync(this.versionDir(targetVersion))) {
      try {
        existingTarget = this.readVersion(targetVersion);
      } catch {
        throw new StagingError('version_conflict', `目标版本已存在但内容损坏：${targetVersion}`);
      }
    }
    const manifest = computeManifestFromEntries(
      targetVersion,
      [...source.files.entries()].map(([filePath, content]) => ({ path: filePath, content })),
      this.limits,
    );
    if (existingTarget !== undefined) {
      let actualFingerprint: string | undefined;
      try {
        actualFingerprint = computeManifestFromEntries(
          targetVersion,
          [...existingTarget.files.entries()].map(([filePath, content]) => ({ path: filePath, content })),
          this.limits,
        ).fingerprint;
      } catch {
        actualFingerprint = undefined;
      }
      if (
        existingTarget.manifest.fingerprint === manifest.fingerprint &&
        actualFingerprint === manifest.fingerprint
      ) {
        const row = this.getVersionRow(targetVersion);
        if (row !== undefined) return row;
        return this.insertVersionRow({
          versionName: targetVersion,
          versionNo: null,
          fingerprint: manifest.fingerprint,
          manifest,
          commitKey: null,
          approvalId: null,
          executionKey: null,
          attemptKey: null,
          createdAt: this.now().toISOString(),
        });
      }
      throw new StagingError('version_conflict', `目标版本已存在且内容不同：${targetVersion}`);
    }
    const finalDir = this.versionDir(targetVersion);
    const tmpDir = path.join(this.workspaceDir, `${targetVersion}.tmp-copy-${sha256Hex(targetVersion).slice(0, 8)}`);
    if (fs.existsSync(tmpDir)) {
      withFsRetrySync(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    }
    fs.mkdirSync(tmpDir, { recursive: true });
    for (const [filePath, content] of source.files) {
      const target = path.join(tmpDir, ...filePath.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      writeFileWithRetry(target, content);
    }
    writeFileWithRetry(path.join(tmpDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    withFsRetrySync(() => fs.renameSync(tmpDir, finalDir));
    return this.insertVersionRow({
      versionName: targetVersion,
      versionNo: null,
      fingerprint: manifest.fingerprint,
      manifest,
      commitKey: null,
      approvalId: null,
      executionKey: null,
      attemptKey: null,
      createdAt: this.now().toISOString(),
    });
  }

  /**
   * Seeds a version into this run's workspace from another run directory
   * (session round continuity / restart-from-version). The source manifest and
   * file hashes are verified first; the target manifest is recomputed under
   * the target version name so numeric `code_vN` names keep allocating N+1.
   */
  seedVersionFromDir(input: {
    readonly sourceRunDir: string;
    readonly sourceVersion: string;
    readonly targetName: string;
  }): VersionRow {
    assertVersionName(input.sourceVersion);
    assertVersionName(input.targetName);
    const resolvedSourceRunDir = path.resolve(input.sourceRunDir);
    const sourceStore =
      resolvedSourceRunDir === this.runDir
        ? this
        : new VersionStore({
            runDir: resolvedSourceRunDir,
            runId: 'seed-source',
            owner: this.owner,
            limits: this.limits,
            now: this.now,
          });
    const source = sourceStore.readVersion(input.sourceVersion);
    if (source === undefined) {
      throw new StagingError(
        'version_missing',
        `源版本不存在：${input.sourceVersion}（${resolvedSourceRunDir}）`,
      );
    }
    const entries = [...source.files.entries()].map(([filePath, content]) => ({
      path: filePath,
      content,
    }));
    return this.seedVersionFromEntries({
      targetName: input.targetName,
      entries,
      idempotencyKey: `${resolvedSourceRunDir}|${input.sourceVersion}|${input.targetName}`,
    });
  }

  /**
   * Seeds a version from in-memory files (CLI `-f` / session initial code).
   * Idempotent when the target already exists with the same fingerprint.
   */
  seedVersionFromEntries(input: {
    readonly targetName: string;
    readonly entries: ReadonlyArray<{ readonly path: string; readonly content: Buffer }>;
    readonly idempotencyKey?: string;
  }): VersionRow {
    assertVersionName(input.targetName);
    const manifest = computeManifestFromEntries(input.targetName, input.entries, this.limits);
    const existingRow = this.getVersionRow(input.targetName);
    if (fs.existsSync(this.versionDir(input.targetName))) {
      const existing = this.readVersion(input.targetName);
      if (existing === undefined || existing.manifest.fingerprint !== manifest.fingerprint) {
        throw new StagingError(
          'version_conflict',
          `目标版本已存在且内容不同：${input.targetName}`,
        );
      }
      if (existingRow !== undefined) {
        if (existingRow.fingerprint !== manifest.fingerprint) {
          throw new StagingError(
            'version_conflict',
            `目标版本索引指纹与目录不一致：${input.targetName}`,
          );
        }
        return existingRow;
      }
      const match = /^code_v(\d+)$/.exec(input.targetName);
      return this.insertVersionRow({
        versionName: input.targetName,
        versionNo: match !== null ? Number(match[1]) : null,
        fingerprint: manifest.fingerprint,
        manifest,
        commitKey: null,
        approvalId: null,
        executionKey: null,
        attemptKey: null,
        createdAt: this.now().toISOString(),
      });
    }
    if (existingRow !== undefined) {
      throw new StagingError(
        'version_conflict',
        `目标版本索引已存在但目录缺失：${input.targetName}`,
      );
    }
    const contentByPath = new Map<string, Buffer>();
    for (const entry of input.entries) {
      contentByPath.set(normalizeVersionPath(entry.path), entry.content);
    }
    const finalDir = this.versionDir(input.targetName);
    const sourceKey = `${input.idempotencyKey ?? input.entries.map((entry) => entry.path).join(',')}|${manifest.fingerprint}`;
    const tmpDir = path.join(
      this.workspaceDir,
      `${input.targetName}.tmp-seed-${sha256Hex(sourceKey).slice(0, 8)}`,
    );
    if (fs.existsSync(tmpDir)) {
      withFsRetrySync(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    }
    let renamed = false;
    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      for (const file of manifest.files) {
        const content = contentByPath.get(file.path);
        if (content === undefined) continue;
        const target = path.join(tmpDir, ...file.path.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        writeFileWithRetry(target, content);
      }
      writeFileWithRetry(path.join(tmpDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
      withFsRetrySync(() => fs.renameSync(tmpDir, finalDir));
      renamed = true;
      const match = /^code_v(\d+)$/.exec(input.targetName);
      return this.insertVersionRow({
        versionName: input.targetName,
        versionNo: match !== null ? Number(match[1]) : null,
        fingerprint: manifest.fingerprint,
        manifest,
        commitKey: null,
        approvalId: null,
        executionKey: null,
        attemptKey: null,
        createdAt: this.now().toISOString(),
      });
    } catch (error) {
      try {
        if (fs.existsSync(tmpDir)) {
          withFsRetrySync(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
        }
        if (renamed && fs.existsSync(finalDir)) {
          withFsRetrySync(() => fs.rmSync(finalDir, { recursive: true, force: true }));
        }
      } catch {
        // Best-effort cleanup; the original error is more actionable.
      }
      throw error;
    }
  }

  /** Finds a committed version by its idempotency key. */
  findVersionByCommitKey(commitKey: string): VersionRow | undefined {
    const row = this.owner
      .prepare('SELECT * FROM code_versions WHERE run_id = ? AND commit_key = ?')
      .get(this.runId, commitKey) as VersionDbRow | undefined;
    if (row === undefined) return undefined;
    try {
      return rowToVersion(row);
    } catch {
      return undefined;
    }
  }

  getVersionRow(versionName: string): VersionRow | undefined {
    const row = this.owner
      .prepare('SELECT * FROM code_versions WHERE run_id = ? AND version_name = ?')
      .get(this.runId, versionName) as VersionDbRow | undefined;
    return row === undefined ? undefined : rowToVersion(row);
  }

  listVersions(): VersionRow[] {
    const rows = this.owner
      .prepare('SELECT * FROM code_versions WHERE run_id = ? ORDER BY COALESCE(version_no, 0) ASC, version_name ASC')
      .all(this.runId) as VersionDbRow[];
    return rows.map(rowToVersion);
  }

  /** Latest numeric `code_vN` version (by disk/index), if any. */
  latestVersion(): VersionRow | undefined {
    this.syncVersionIndexFromDisk();
    const row = this.owner
      .prepare(
        `SELECT * FROM code_versions WHERE run_id = ? AND version_no IS NOT NULL
         ORDER BY version_no DESC LIMIT 1`,
      )
      .get(this.runId) as VersionDbRow | undefined;
    return row === undefined ? undefined : rowToVersion(row);
  }

  /** Rebuilds the SQLite version index from `workspace/code_vN` manifests (no renumbering). */
  syncVersionIndexFromDisk(): number {
    if (!fs.existsSync(this.workspaceDir)) return 0;
    let inserted = 0;
    const entries = fs.readdirSync(this.workspaceDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.includes('.tmp-')) continue;
      let versionName: string;
      try {
        versionName = assertVersionName(entry.name);
      } catch {
        continue;
      }
      const dir = path.join(this.workspaceDir, entry.name);
      const manifest = readManifestFile(dir);
      if (manifest === undefined) continue;
      const existing = this.getVersionRow(versionName);
      if (existing !== undefined) continue;
      const match = /^code_v(\d+)$/.exec(versionName);
      const versionNo = match !== null ? Number(match[1]) : null;
      let commitMeta: Record<string, unknown> = {};
      const metaPath = path.join(dir, COMMIT_META_FILE);
      if (fs.existsSync(metaPath)) {
        try {
          const parsed: unknown = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            commitMeta = parsed as Record<string, unknown>;
          }
        } catch {
          commitMeta = {};
        }
      }
      this.insertVersionRow({
        versionName,
        versionNo,
        fingerprint: manifest.fingerprint,
        manifest,
        commitKey: typeof commitMeta.commitKey === 'string' ? commitMeta.commitKey : undefined,
        approvalId: typeof commitMeta.approvalId === 'string' ? commitMeta.approvalId : undefined,
        executionKey: typeof commitMeta.executionKey === 'string' ? commitMeta.executionKey : undefined,
        attemptKey: typeof commitMeta.attemptKey === 'string' ? commitMeta.attemptKey : undefined,
        createdAt: this.now().toISOString(),
      });
      inserted += 1;
    }
    return inserted;
  }

  private insertVersionRow(input: {
    readonly versionName: string;
    readonly versionNo: number | null;
    readonly fingerprint: string;
    readonly manifest: VersionManifest;
    readonly commitKey?: string | null;
    readonly approvalId?: string | null;
    readonly executionKey?: string | null;
    readonly attemptKey?: string | null;
    readonly createdAt: string;
  }): VersionRow {
    this.owner
      .prepare(
        `INSERT INTO code_versions
          (run_id, version_name, version_no, fingerprint, manifest_json, commit_key, approval_id, execution_key, attempt_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.runId,
        input.versionName,
        input.versionNo,
        input.fingerprint,
        JSON.stringify(input.manifest),
        input.commitKey ?? null,
        input.approvalId ?? null,
        input.executionKey ?? null,
        input.attemptKey ?? null,
        input.createdAt,
      );
    return {
      runId: this.runId,
      versionName: input.versionName,
      versionNo: input.versionNo,
      fingerprint: input.fingerprint,
      manifest: input.manifest,
      ...(typeof input.commitKey === 'string' ? { commitKey: input.commitKey } : {}),
      ...(typeof input.approvalId === 'string' ? { approvalId: input.approvalId } : {}),
      createdAt: input.createdAt,
    };
  }

  /**
   * Crash recovery cleanup: removes orphan staging overlays and tmp version
   * directories while preserving committed versions (Design §5.6).
   */
  cleanupOrphans(activeAttemptKeys: ReadonlySet<string> = new Set()): {
    readonly removedTmpDirs: readonly string[];
    readonly removedStagingDirs: readonly string[];
  } {
    const removedTmpDirs: string[] = [];
    const removedStagingDirs: string[] = [];
    if (fs.existsSync(this.workspaceDir)) {
      for (const entry of fs.readdirSync(this.workspaceDir, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.includes('.tmp-')) {
          withFsRetrySync(() =>
            fs.rmSync(path.join(this.workspaceDir, entry.name), { recursive: true, force: true }),
          );
          removedTmpDirs.push(entry.name);
        }
      }
    }
    if (fs.existsSync(this.stagingRoot)) {
      for (const execEntry of fs.readdirSync(this.stagingRoot, { withFileTypes: true })) {
        if (!execEntry.isDirectory()) continue;
        const execDir = path.join(this.stagingRoot, execEntry.name);
        for (const attemptEntry of fs.readdirSync(execDir, { withFileTypes: true })) {
          if (!attemptEntry.isDirectory()) continue;
          if (activeAttemptKeys.has(attemptEntry.name)) continue;
          withFsRetrySync(() =>
            fs.rmSync(path.join(execDir, attemptEntry.name), { recursive: true, force: true }),
          );
          removedStagingDirs.push(`${execEntry.name}/${attemptEntry.name}`);
        }
        try {
          if (fs.readdirSync(execDir).length === 0) fs.rmdirSync(execDir);
        } catch {
          // best effort
        }
      }
    }
    return { removedTmpDirs, removedStagingDirs };
  }
}

function diffChangedPaths(
  files: ReadonlyMap<string, Buffer>,
  baseFiles: ReadonlyMap<string, Buffer>,
): string[] {
  const changed = new Set<string>();
  for (const [filePath, content] of files) {
    const base = baseFiles.get(filePath);
    if (base === undefined || !base.equals(content)) changed.add(filePath);
  }
  for (const filePath of baseFiles.keys()) {
    if (!files.has(filePath)) changed.add(filePath);
  }
  return [...changed].sort();
}

function maxDiskVersionNumber(workspaceDir: string): number {
  if (!fs.existsSync(workspaceDir)) return 0;
  let max = 0;
  for (const entry of fs.readdirSync(workspaceDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const match = /^code_v(\d+)$/.exec(entry.name);
    if (match !== null) max = Math.max(max, Number(match[1]));
  }
  return max;
}

function writeFileWithRetry(target: string, content: string | Buffer): void {
  const tmp = path.join(
    path.dirname(target),
    `${STAGING_META_PREFIX}tmp-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(tmp, content);
  try {
    withFsRetrySync(() => {
      if (fs.existsSync(target)) fs.rmSync(target, { force: true });
      fs.renameSync(tmp, target);
    });
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

export interface ArtifactFragment {
  readonly path: string;
  readonly content: string;
}

/** Attempt-scoped workspace API used by staging/agent tools. */
export class AttemptWorkspace {
  constructor(
    readonly store: VersionStore,
    readonly executionKey: string,
    readonly attemptKey: string,
    readonly baseVersion?: string,
  ) {}

  get stagingDir(): string {
    return this.store.stagingDirFor(this.executionKey, this.attemptKey);
  }

  ensure(): void {
    this.store.ensureStaging(this.executionKey, this.attemptKey);
  }

  read(relativePath: string, options: { readonly startLine?: number; readonly endLine?: number } = {}): string {
    const content = this.store.readEffectiveFile(this.stagingDir, relativePath, this.baseVersion);
    if (content === undefined) throw new Error(`文件不存在：${relativePath}`);
    if (options.startLine === undefined && options.endLine === undefined) return content;
    const lines = content.split('\n');
    const start = Math.max(1, options.startLine ?? 1);
    const end = Math.min(lines.length, options.endLine ?? lines.length);
    return lines.slice(start - 1, end).join('\n');
  }

  write(relativePath: string, content: string): string {
    this.ensure();
    this.store.writeStagingFile(this.stagingDir, relativePath, content);
    return relativePath;
  }

  edit(relativePath: string, oldText: string, newText: string, replaceAll = false): void {
    this.ensure();
    this.store.editStagingFile(
      this.stagingDir,
      relativePath,
      oldText,
      newText,
      replaceAll,
      this.baseVersion,
    );
  }

  applyPatch(patch: string): string[] {
    this.ensure();
    return this.store.applyPatchToStaging(this.stagingDir, patch, this.baseVersion);
  }

  delete(relativePath: string): void {
    this.ensure();
    this.store.stageDeletion(this.stagingDir, relativePath);
  }

  listFiles(): string[] {
    return this.store.listEffectiveFiles(this.stagingDir, this.baseVersion);
  }

  glob(pattern: string): string[] {
    return this.store.globEffectiveFiles(this.stagingDir, pattern, this.baseVersion);
  }

  grep(
    pattern: string,
    options: { readonly pathPrefix?: string; readonly glob?: string; readonly maxResults?: number } = {},
  ): Array<{ readonly path: string; readonly line: number; readonly text: string }> {
    return this.store.grepEffectiveFiles(this.stagingDir, pattern, this.baseVersion, options);
  }

  changedPaths(): string[] {
    const validation = this.store.validateStaging(this.stagingDir, this.baseVersion, 'code_v1');
    return [...validation.changedPaths];
  }

  deletedPaths(): string[] {
    return [...this.store.validateStaging(this.stagingDir, this.baseVersion, 'code_v1').deletedPaths];
  }

  validation(): ReturnType<VersionStore['validateStaging']> {
    return this.store.validateStaging(this.stagingDir, this.baseVersion, 'code_v1');
  }

  commit(options: { readonly commitKey?: string; readonly approvalId?: string } = {}): StagingCommitResult {
    return this.store.commitStaging({
      executionKey: this.executionKey,
      attemptKey: this.attemptKey,
      ...(this.baseVersion !== undefined ? { baseVersion: this.baseVersion } : {}),
      ...(options.commitKey !== undefined ? { commitKey: options.commitKey } : {}),
      ...(options.approvalId !== undefined ? { approvalId: options.approvalId } : {}),
    });
  }

  discard(): void {
    this.store.discardStaging(this.executionKey, this.attemptKey);
  }
}

export function manifestArtifactRef(result: StagingCommitResult): ArtifactRef {
  return { kind: 'version', ref: result.version, sha256: result.fingerprint };
}

// ---------------------------------------------------------------------------
// Minimal unified diff & glob helpers (no external dependencies)
// ---------------------------------------------------------------------------

interface DiffHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: readonly string[];
}

interface DiffSection {
  readonly oldPath: string;
  readonly newPath: string | null;
  readonly hunks: readonly DiffHunk[];
}

function stripDiffPrefix(value: string): string {
  let cleaned = value.trim().split('\t')[0] ?? '';
  if (cleaned.startsWith('a/') || cleaned.startsWith('b/')) cleaned = cleaned.slice(2);
  return cleaned;
}

function parseUnifiedDiffSections(patchText: string): DiffSection[] {
  const lines = patchText.replace(/\r\n/g, '\n').split('\n');
  const sections: DiffSection[] = [];
  let current: { oldPath: string; newPath: string | null; hunks: DiffHunk[] } | undefined;
  let cursor = 0;
  const headerPattern = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
  while (cursor < lines.length) {
    const line = lines[cursor] ?? '';
    if (line.startsWith('--- ')) {
      const oldPath = stripDiffPrefix(line.slice(4));
      const nextLine = lines[cursor + 1] ?? '';
      if (!nextLine.startsWith('+++ ')) {
        throw new Error('apply_patch: "---" 头之后缺少 "+++" 头');
      }
      const rawNew = stripDiffPrefix(nextLine.slice(4));
      const newPath = rawNew === '/dev/null' ? null : rawNew;
      current = { oldPath, newPath, hunks: [] };
      sections.push(current);
      cursor += 2;
      continue;
    }
    const hunkMatch = headerPattern.exec(line);
    if (hunkMatch !== null) {
      if (current === undefined) throw new Error('apply_patch: hunk 在文件头之前出现');
      const oldStart = Number(hunkMatch[1]);
      const oldLines = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      const newStart = Number(hunkMatch[3]);
      const newLines = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      const hunkLines: string[] = [];
      cursor += 1;
      while (cursor < lines.length) {
        const candidate = lines[cursor] ?? '';
        if (candidate.startsWith('@@ ') || candidate.startsWith('--- ') || candidate.startsWith('diff ')) {
          break;
        }
        if (candidate.startsWith('\\ No newline')) {
          cursor += 1;
          continue;
        }
        if (
          candidate.startsWith(' ') ||
          candidate.startsWith('+') ||
          candidate.startsWith('-') ||
          candidate === ''
        ) {
          if (candidate === '' && cursor === lines.length - 1) break;
          hunkLines.push(candidate === '' ? ' ' : candidate);
          cursor += 1;
          continue;
        }
        break;
      }
      current.hunks.push({ oldStart, oldLines, newStart, newLines, lines: hunkLines });
      continue;
    }
    cursor += 1;
  }
  return sections;
}

function applyHunksToContent(content: string, hunks: readonly DiffHunk[]): string {
  const originalLines = content.length === 0 ? [] : content.split('\n');
  const trailingNewline = content.endsWith('\n');
  if (trailingNewline) originalLines.pop();
  const output: string[] = [];
  let originalIndex = 0;
  for (const hunk of hunks) {
    const hunkOldStart = Math.max(0, hunk.oldStart - 1);
    if (hunkOldStart < originalIndex) {
      throw new Error('apply_patch: hunk 顺序重叠');
    }
    while (originalIndex < hunkOldStart && originalIndex < originalLines.length) {
      output.push(originalLines[originalIndex]!);
      originalIndex += 1;
    }
    for (const line of hunk.lines) {
      const tag = line[0];
      const text = line.slice(1);
      if (tag === ' ') {
        if (originalLines[originalIndex] !== text) {
          throw new Error(
            `apply_patch: 上下文不匹配（第 ${originalIndex + 1} 行期望 ${JSON.stringify(text)}，实际 ${JSON.stringify(
              originalLines[originalIndex] ?? null,
            )}）`,
          );
        }
        output.push(originalLines[originalIndex]!);
        originalIndex += 1;
      } else if (tag === '-') {
        if (originalLines[originalIndex] !== text) {
          throw new Error(
            `apply_patch: 删除行不匹配（第 ${originalIndex + 1} 行期望 ${JSON.stringify(text)}，实际 ${JSON.stringify(
              originalLines[originalIndex] ?? null,
            )}）`,
          );
        }
        originalIndex += 1;
      } else if (tag === '+') {
        output.push(text);
      }
    }
  }
  while (originalIndex < originalLines.length) {
    output.push(originalLines[originalIndex]!);
    originalIndex += 1;
  }
  const joined = output.join('\n');
  return joined.length > 0 && trailingNewline ? `${joined}\n` : joined;
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let regex = '^';
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]!;
    if (char === '*') {
      if (normalized[index + 1] === '*') {
        if (normalized[index + 2] === '/') {
          regex += '(?:.*/)?';
          index += 2;
        } else {
          regex += '.*';
          index += 1;
        }
      } else {
        regex += '[^/]*';
      }
    } else if (char === '?') {
      regex += '[^/]';
    } else {
      regex += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  regex += '$';
  return new RegExp(regex);
}

/** Builds a safe ArtifactRef for a manifest file reference. */
export function manifestRefFromDirectory(versionName: string, manifest: VersionManifest): ArtifactRef {
  return { kind: 'manifest', ref: `${versionName}/manifest.json`, sha256: manifest.fingerprint };
}
