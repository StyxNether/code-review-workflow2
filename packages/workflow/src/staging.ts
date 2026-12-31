import fs from 'node:fs';
import path from 'node:path';
import type { SqliteConnectionOwner } from './sqlite.js';
import {
  DEFAULT_STAGING_LIMITS,
  STAGING_META_PREFIX,
  StagingError,
  assertKeySegment,
  assertVersionName,
  computeManifestFromEntries,
  decodeUtf8Text,
  isPathInside,
  normalizeVersionPath,
  parseVersionManifest,
  sha256Buffer,
  sha256Hex,
  type StagingCommitResult,
  type StagingLimits,
  type VersionManifest,
} from './staging-manifest.js';
import { withFsRetrySync, writeFileWithRetry } from './staging-fs.js';

export {
  DEFAULT_STAGING_LIMITS,
  StagingError,
  assertVersionName,
  computeManifestFingerprint,
  computeManifestFromEntries,
  countTextLines,
  manifestArtifactRef,
  manifestRefFromDirectory,
  normalizeVersionPath,
  parseVersionManifest,
  sha256Buffer,
  type ManifestFile,
  type StagingCommitResult,
  type StagingErrorCode,
  type StagingLimits,
  type VersionManifest,
} from './staging-manifest.js';
export { withFsRetrySync } from './staging-fs.js';

/**
 * Version directory & staging (Design §5.6): every node attempt writes only to
 * `.staging/<executionKey>/<attemptKey>/` as a copy-on-write overlay on a fixed
 * base version. Commits validate limits, build a deterministic manifest, and
 * atomically allocate `code_v(N+1)` (tmp dir + rename) inside a SQLite
 * transaction so concurrent fixers never interleave version numbers.
 */

const DELETIONS_META_FILE = '.crw2-deletions.json';
const COMMIT_META_FILE = '.crw2-commit.json';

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

function readFilePrefix(filePath: string, maxBytes: number): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    let offset = 0;
    while (offset < maxBytes) {
      const read = fs.readSync(fd, buffer, offset, maxBytes - offset, null);
      if (read <= 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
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

function readManifestStrict(dir: string, versionName: string): VersionManifest | undefined {
  const manifestPath = path.join(dir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    throw new StagingError('manifest_invalid', `版本 ${versionName} 的 manifest.json 不是有效 JSON`);
  }
  const manifest = parseVersionManifest(raw);
  if (manifest.version !== versionName) {
    throw new StagingError(
      'manifest_invalid',
      `版本 ${versionName} 的 manifest.version="${manifest.version}" 与目录名不一致`,
    );
  }
  return manifest;
}

interface CommitMeta {
  /** undefined = legacy meta without field; null = committed without base. */
  readonly baseVersion?: string | null;
  readonly changedPaths?: readonly string[];
  readonly deletedPaths?: readonly string[];
  readonly fingerprint?: string;
}

function readCommitMeta(dir: string): CommitMeta {
  const metaPath = path.join(dir, COMMIT_META_FILE);
  if (!fs.existsSync(metaPath)) return {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const readStringArray = (value: unknown): readonly string[] | undefined =>
      Array.isArray(value) && value.every((item): item is string => typeof item === 'string')
        ? value
        : undefined;
    const hasBaseVersion = Object.hasOwn(record, 'baseVersion');
    const baseVersion =
      record.baseVersion === null || typeof record.baseVersion === 'string'
        ? record.baseVersion
        : undefined;
    return {
      ...(hasBaseVersion && baseVersion !== undefined ? { baseVersion } : {}),
      ...(readStringArray(record.changedPaths) !== undefined
        ? { changedPaths: readStringArray(record.changedPaths) }
        : {}),
      ...(readStringArray(record.deletedPaths) !== undefined
        ? { deletedPaths: readStringArray(record.deletedPaths) }
        : {}),
      ...(typeof record.fingerprint === 'string' ? { fingerprint: record.fingerprint } : {}),
    };
  } catch {
    return {};
  }
}

function deriveCommitDiff(
  manifest: VersionManifest,
  baseFiles: ReadonlyMap<string, Buffer> | undefined,
): { readonly changedPaths: readonly string[]; readonly deletedPaths: readonly string[] } {
  const changed: string[] = [];
  const manifestPaths = new Set<string>();
  for (const file of manifest.files) {
    manifestPaths.add(file.path);
    const base = baseFiles?.get(file.path);
    if (
      base === undefined ||
      base.length !== file.bytes ||
      sha256Buffer(base) !== file.sha256
    ) {
      changed.push(file.path);
    }
  }
  const deleted: string[] = [];
  for (const filePath of baseFiles?.keys() ?? []) {
    if (!manifestPaths.has(filePath)) deleted.push(filePath);
  }
  return { changedPaths: changed.sort(), deletedPaths: deleted.sort() };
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
  const manifest = parseVersionManifest(JSON.parse(row.manifest_json));
  if (row.fingerprint !== manifest.fingerprint) {
    throw new StagingError(
      'manifest_invalid',
      `版本索引行 fingerprint 与 manifest 不一致：${row.version_name}`,
    );
  }
  return {
    runId: row.run_id,
    versionName: row.version_name,
    versionNo: row.version_no,
    fingerprint: row.fingerprint,
    manifest,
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

/** Before/after content hashes recorded in the step journal for replay safety. */
export interface StagingFileHashPlan {
  readonly path: string;
  readonly beforeHash: string | null;
  readonly afterHash: string;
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
    const manifest = readManifestStrict(dir, versionName);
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
    const lstatIfExists = (candidate: string): fs.Stats | undefined => {
      try {
        return fs.lstatSync(candidate);
      } catch (error) {
        const code =
          error !== null && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code ?? '')
            : '';
        if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
        throw error;
      }
    };
    const rootStat = lstatIfExists(root);
    if (rootStat !== undefined && rootStat.isSymbolicLink()) {
      throw new StagingError('path_invalid', 'staging 根不能是符号链接');
    }
    let current = root;
    for (const segment of normalized.split('/')) {
      current = path.join(current, segment);
      // lstat (not existsSync) so dangling symlinks are still detected and rejected.
      const stat = lstatIfExists(current);
      if (stat === undefined) break;
      if (stat.isSymbolicLink()) {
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
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    } catch {
      throw new StagingError(
        'manifest_invalid',
        `staging 删除元数据损坏：${DELETIONS_META_FILE} 不是有效 JSON`,
      );
    }
    if (!Array.isArray(parsed) || !parsed.every((item): item is string => typeof item === 'string')) {
      throw new StagingError(
        'manifest_invalid',
        `staging 删除元数据损坏：${DELETIONS_META_FILE} 必须是路径字符串数组`,
      );
    }
    return parsed.map(normalizeVersionPath);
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

  stageDeletion(stagingDir: string, relativePath: string, baseVersion?: string): void {
    const normalized = normalizeVersionPath(relativePath);
    fs.mkdirSync(stagingDir, { recursive: true });
    const tombstones = new Set(this.listStagingTombstones(stagingDir));
    if (tombstones.has(normalized)) return;
    const stagedFiles = readDirectoryFiles(stagingDir);
    let exists = stagedFiles.has(normalized);
    if (!exists && baseVersion !== undefined) {
      const base = this.readVersion(baseVersion);
      if (base === undefined) {
        throw new StagingError('version_missing', `base 版本不存在：${baseVersion}`);
      }
      exists = base.files.has(normalized);
    }
    if (!exists) {
      throw new StagingError('version_missing', `删除目标不存在：${normalized}`);
    }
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
    if (this.listStagingTombstones(stagingDir).includes(normalized)) return undefined;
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

  /**
   * Reads an effective file up to `maxBytes` without loading the whole staging
   * file into memory; returns `truncated: true` when more bytes exist on disk.
   */
  readEffectiveFileBounded(
    stagingDir: string,
    relativePath: string,
    baseVersion: string | undefined,
    maxBytes: number,
  ): { readonly text: string; readonly truncated: boolean } | undefined {
    const normalized = normalizeVersionPath(relativePath);
    if (this.listStagingTombstones(stagingDir).includes(normalized)) return undefined;
    const stagedTarget = this.safeStagingTarget(stagingDir, normalized);
    let buffer: Buffer | undefined;
    let truncated = false;
    if (fs.existsSync(stagedTarget)) {
      const stat = fs.statSync(stagedTarget);
      if (!stat.isFile()) {
        throw new StagingError('path_invalid', `目标不是普通文件：${relativePath}`);
      }
      if (stat.size > maxBytes) {
        buffer = readFilePrefix(stagedTarget, maxBytes);
        truncated = true;
      } else {
        buffer = fs.readFileSync(stagedTarget);
      }
    }
    if (buffer === undefined) {
      if (baseVersion === undefined) return undefined;
      const base = this.readVersion(baseVersion);
      const full = base?.files.get(normalized);
      if (full === undefined) return undefined;
      if (full.length > maxBytes) {
        buffer = full.subarray(0, maxBytes);
        truncated = true;
      } else {
        buffer = full;
      }
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
      if (!truncated) {
        throw new StagingError('binary_file', `文件 "${normalized}" 不是可解码的 UTF-8 文本`);
      }
      let decoded: string | undefined;
      // A byte-bounded prefix may cut a UTF-8 sequence at the boundary; trim up to 3 bytes.
      for (let cut = 1; cut <= 3 && cut < buffer.length; cut += 1) {
        try {
          decoded = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, buffer.length - cut));
          break;
        } catch {
          // try a shorter prefix
        }
      }
      if (decoded === undefined) {
        throw new StagingError('binary_file', `文件 "${normalized}" 不是可解码的 UTF-8 文本`);
      }
      text = decoded;
    }
    if (text.includes('\u0000')) {
      throw new StagingError('binary_file', `文件 "${normalized}" 包含 NUL 字节，不是文本文件`);
    }
    return { text, truncated };
  }

  /** Validates a prospective staging write against limits before any disk mutation. */
  assertStagingWriteAllowed(
    stagingDir: string,
    relativePath: string,
    content: string,
    baseVersion?: string,
  ): void {
    const normalized = normalizeVersionPath(relativePath);
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > this.limits.maxFileBytes) {
      throw new StagingError(
        'limit_exceeded',
        `文件 "${normalized}" 大小 ${bytes} 超过单文件限额 ${this.limits.maxFileBytes}`,
      );
    }
    const { files } = this.effectiveFiles(stagingDir, baseVersion);
    if (!files.has(normalized) && files.size + 1 > this.limits.maxFiles) {
      throw new StagingError(
        'limit_exceeded',
        `文件数 ${files.size + 1} 超过限额 ${this.limits.maxFiles}`,
      );
    }
    let totalBytes = 0;
    for (const [filePath, buffer] of files) {
      if (filePath === normalized) continue;
      totalBytes += buffer.length;
    }
    totalBytes += bytes;
    if (totalBytes > this.limits.maxTotalBytes) {
      throw new StagingError(
        'limit_exceeded',
        `版本总量 ${totalBytes} 超过限额 ${this.limits.maxTotalBytes}`,
      );
    }
  }

  writeStagingFile(
    stagingDir: string,
    relativePath: string,
    content: string,
    baseVersion?: string,
  ): void {
    const normalized = normalizeVersionPath(relativePath);
    this.assertStagingWriteAllowed(stagingDir, normalized, content, baseVersion);
    const target = this.safeStagingTarget(stagingDir, normalized);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    writeFileWithRetry(target, content);
    const tombstones = this.listStagingTombstones(stagingDir);
    if (tombstones.includes(normalized)) {
      this.writeTombstones(
        stagingDir,
        tombstones.filter((item) => item !== normalized),
      );
    }
  }

  previewEditStagingFile(
    stagingDir: string,
    relativePath: string,
    oldText: string,
    newText: string,
    replaceAll = false,
    baseVersion?: string,
  ): string {
    if (oldText.length === 0) {
      throw new StagingError('write_forbidden', 'edit_file: oldText 不能为空');
    }
    const normalized = normalizeVersionPath(relativePath);
    if (this.listStagingTombstones(stagingDir).includes(normalized)) {
      throw new StagingError('write_forbidden', `目标文件已删除，不能编辑复活：${normalized}`);
    }
    const current = this.readEffectiveFile(stagingDir, normalized, baseVersion);
    if (current === undefined) {
      throw new StagingError('version_missing', `文件不存在：${relativePath}`);
    }
    if (!current.includes(oldText)) {
      throw new Error(`edit_file: 未找到要替换的文本（${relativePath}）`);
    }
    const next = replaceAll ? current.split(oldText).join(newText) : current.replace(oldText, () => newText);
    this.assertStagingWriteAllowed(stagingDir, normalized, next, baseVersion);
    return next;
  }

  editStagingFile(
    stagingDir: string,
    relativePath: string,
    oldText: string,
    newText: string,
    replaceAll = false,
    baseVersion?: string,
  ): void {
    const next = this.previewEditStagingFile(
      stagingDir,
      relativePath,
      oldText,
      newText,
      replaceAll,
      baseVersion,
    );
    this.writeStagingFile(stagingDir, relativePath, next, baseVersion);
  }

  /**
   * Applies a unified diff to the staging workspace. Supports `---`/`+++`
   * headers, `@@` hunks, context/removal/addition lines and file deletion
   * (`+++ /dev/null`) only when explicitly allowed (deletions require the
   * separate approval workflow, so agent patches default to rejecting them).
   */
  applyPatchToStaging(
    stagingDir: string,
    patchText: string,
    baseVersion?: string,
    options: { readonly allowDeletion?: boolean; readonly replay?: readonly StagingFileHashPlan[] } = {},
  ): string[] {
    const sections = parseUnifiedDiffSections(patchText);
    if (sections.length === 0) throw new Error('apply_patch: 未找到有效的 unified diff 文件段');
    const allowDeletion = options.allowDeletion === true;
    // Reject the whole patch before touching staging so a mixed edit+delete
    // patch cannot leave earlier sections written while the tool reports failure.
    if (!allowDeletion && sections.some((section) => section.newPath === null)) {
      throw new StagingError(
        'write_forbidden',
        'apply_patch 不允许删除文件；删除只能通过 fix_result.deleted 提案并经过独立审批',
      );
    }
    const tombstones = new Set(this.listStagingTombstones(stagingDir));
    const order: string[] = [];
    const edits = new Map<string, DiffSection[]>();
    const deletions = new Set<string>();
    for (const section of sections) {
      if (section.newPath === null) {
        const pathKey = normalizeVersionPath(section.oldPath);
        if (!deletions.has(pathKey)) {
          if (!order.includes(pathKey)) order.push(pathKey);
          deletions.add(pathKey);
        }
        continue;
      }
      const pathKey = normalizeVersionPath(section.newPath);
      const list = edits.get(pathKey);
      if (list === undefined) {
        if (!order.includes(pathKey)) order.push(pathKey);
        edits.set(pathKey, [section]);
      } else {
        list.push(section);
      }
    }
    for (const pathKey of order) {
      if (deletions.has(pathKey) && edits.has(pathKey)) {
        throw new Error(`apply_patch: 同一文件 "${pathKey}" 不能同时删除与修改`);
      }
    }
    const replayMap = new Map<string, StagingFileHashPlan>(
      (options.replay ?? []).map((plan) => [normalizeVersionPath(plan.path), plan]),
    );
    // Validate and compute every transition in memory before writing anything so
    // a failing later section cannot leave a partially applied patch on disk.
    const writes: Array<{ readonly path: string; readonly content: string }> = [];
    const toDelete: string[] = [];
    const touched: string[] = [];
    for (const pathKey of order) {
      if (deletions.has(pathKey)) {
        toDelete.push(pathKey);
        touched.push(pathKey);
        continue;
      }
      if (tombstones.has(pathKey)) {
        throw new StagingError(
          'write_forbidden',
          `目标文件已删除，不能通过补丁复活：${pathKey}`,
        );
      }
      const current = this.readEffectiveFile(stagingDir, pathKey, baseVersion);
      const currentHash = current === undefined ? null : sha256Buffer(Buffer.from(current, 'utf8'));
      const plan = replayMap.get(pathKey);
      if (plan !== undefined && currentHash === plan.afterHash) {
        touched.push(pathKey);
        continue;
      }
      if (plan !== undefined && currentHash !== plan.beforeHash) {
        throw new StagingError(
          'replay_conflict',
          `apply_patch: 文件 "${pathKey}" 当前内容与重放记录的修改前后哈希均不匹配`,
        );
      }
      let next = current ?? '';
      for (const section of edits.get(pathKey)!) {
        next = applyHunksToContent(next, section.hunks);
      }
      if (plan !== undefined) {
        const nextHash = sha256Buffer(Buffer.from(next, 'utf8'));
        if (nextHash !== plan.afterHash) {
          throw new StagingError(
            'replay_conflict',
            `apply_patch: 文件 "${pathKey}" 重放结果哈希与记录不一致`,
          );
        }
      }
      writes.push({ path: pathKey, content: next });
      touched.push(pathKey);
    }
    for (const write of writes) this.writeStagingFile(stagingDir, write.path, write.content, baseVersion);
    for (const pathKey of toDelete) this.stageDeletion(stagingDir, pathKey, baseVersion);
    return touched;
  }

  /**
   * Computes before/after content hashes for an agent apply_patch without
   * writing anything; recorded in the step journal for crash replay detection.
   */
  planApplyPatchStaging(
    stagingDir: string,
    patchText: string,
    baseVersion?: string,
  ): StagingFileHashPlan[] {
    const sections = parseUnifiedDiffSections(patchText);
    if (sections.length === 0) throw new Error('apply_patch: 未找到有效的 unified diff 文件段');
    if (sections.some((section) => section.newPath === null)) {
      throw new StagingError(
        'write_forbidden',
        'apply_patch 不允许删除文件；删除只能通过 fix_result.deleted 提案并经过独立审批',
      );
    }
    const order: string[] = [];
    const edits = new Map<string, DiffSection[]>();
    for (const section of sections) {
      const pathKey = normalizeVersionPath(section.newPath!);
      const list = edits.get(pathKey);
      if (list === undefined) {
        order.push(pathKey);
        edits.set(pathKey, [section]);
      } else {
        list.push(section);
      }
    }
    const plans: StagingFileHashPlan[] = [];
    for (const pathKey of order) {
      const previous = this.readEffectiveFile(stagingDir, pathKey, baseVersion);
      let next = previous ?? '';
      for (const section of edits.get(pathKey)!) {
        next = applyHunksToContent(next, section.hunks);
      }
      plans.push({
        path: pathKey,
        beforeHash: previous === undefined ? null : sha256Buffer(Buffer.from(previous, 'utf8')),
        afterHash: sha256Buffer(Buffer.from(next, 'utf8')),
      });
    }
    return plans;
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
    // With a base version, only tombstones that removed a real base file count as
    // deletions; a file created then deleted in staging is not a base change.
    const deletedPaths = [...tombstones]
      .filter((filePath) => baseVersion === undefined || baseFiles.has(filePath))
      .sort();
    return { manifest, files, changedPaths: changedPaths.sort(), deletedPaths };
  }

  /**
   * Commits staging into a new immutable `code_vN` version. When `commitKey`
   * already produced a version (retry/replay/crash recovery), returns that
   * existing version without allocating a new number (exactly-once). Replaying
   * a key with a different base or staging fingerprint is a conflict.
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
        return this.replayCommittedVersion(input, existing, stagingDir);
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
      // Retry idempotency without commitKey: a previous transaction attempt may
      // have renamed the version directory before the index insert was rolled
      // back by a SQLITE_BUSY retry; sync above indexed it, so reuse that row.
      const retried = this.findVersionByAttempt(
        input.executionKey,
        input.attemptKey,
        preliminary.manifest.fingerprint,
      );
      if (retried !== undefined) {
        return { existing: retried };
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
        baseVersion: input.baseVersion ?? null,
        changedPaths: preliminary.changedPaths,
        deletedPaths: preliminary.deletedPaths,
        fingerprint: manifest.fingerprint,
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
      return this.replayCommittedVersion(input, committed.existing, stagingDir);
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

  private replayCommittedVersion(
    input: {
      readonly executionKey: string;
      readonly attemptKey: string;
      readonly baseVersion?: string;
      readonly commitKey?: string;
    },
    existing: VersionRow,
    stagingDir: string,
  ): StagingCommitResult {
    const dir = this.versionDir(existing.versionName);
    const meta = readCommitMeta(dir);
    if (meta.baseVersion !== undefined) {
      const recordedBase = meta.baseVersion ?? undefined;
      if (recordedBase !== input.baseVersion) {
        throw new StagingError(
          'version_conflict',
          `commitKey "${input.commitKey ?? ''}" 已绑定 base ${String(recordedBase)}，与本次 ${String(input.baseVersion)} 不一致`,
        );
      }
    }
    if (fs.existsSync(stagingDir)) {
      const staging = this.effectiveFiles(stagingDir, input.baseVersion);
      const currentFingerprint = computeManifestFromEntries(
        existing.versionName,
        [...staging.files.entries()].map(([filePath, content]) => ({ path: filePath, content })),
        this.limits,
      ).fingerprint;
      if (currentFingerprint !== existing.fingerprint) {
        throw new StagingError(
          'version_conflict',
          `commitKey "${input.commitKey ?? ''}" 复用时 staging 内容指纹与已提交版本 ${existing.versionName} 不一致`,
        );
      }
    }
    let baseFiles: ReadonlyMap<string, Buffer> | undefined;
    if (input.baseVersion !== undefined) {
      const base = this.readVersion(input.baseVersion);
      if (base === undefined) {
        throw new StagingError('version_missing', `base 版本不存在：${input.baseVersion}`);
      }
      baseFiles = base.files;
    }
    const derived = deriveCommitDiff(existing.manifest, baseFiles);
    const changedPaths = meta.changedPaths !== undefined ? [...meta.changedPaths].sort() : derived.changedPaths;
    const deletedPaths = meta.deletedPaths !== undefined ? [...meta.deletedPaths].sort() : derived.deletedPaths;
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
      dir,
      alreadyCommitted: true,
      changedPaths,
      deletedPaths,
    };
  }

  /**
   * Copies an existing version directory into a named version (tool
   * `copy_version`). Idempotent when target already has the same fingerprint.
   */
  copyVersion(sourceVersion: string, targetVersion: string): VersionRow {
    assertVersionName(sourceVersion);
    assertVersionName(targetVersion);
    if (/^code_v\d+$/i.test(targetVersion)) {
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
    // Reserved numeric names are only valid in canonical lowercase form; on
    // case-insensitive filesystems `CODE_V1` would alias `code_v1`.
    if (/^code_v\d+$/i.test(input.targetName) && !/^code_v\d+$/.test(input.targetName)) {
      throw new StagingError('path_invalid', `版本名大小写不规范：${input.targetName}（保留名必须为 ${input.targetName.toLowerCase()}）`);
    }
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
    return row === undefined ? undefined : rowToVersion(row);
  }

  private findVersionByAttempt(
    executionKey: string,
    attemptKey: string,
    fingerprint: string,
  ): VersionRow | undefined {
    const row = this.owner
      .prepare(
        `SELECT * FROM code_versions
         WHERE run_id = ? AND execution_key = ? AND attempt_key = ? AND fingerprint = ?
         ORDER BY COALESCE(version_no, 0) DESC LIMIT 1`,
      )
      .get(this.runId, executionKey, attemptKey, fingerprint) as VersionDbRow | undefined;
    return row === undefined ? undefined : rowToVersion(row);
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
    if (options.startLine === undefined && options.endLine === undefined) {
      return this.readLimited(relativePath, Number.POSITIVE_INFINITY).text;
    }
    const content = this.readLimited(relativePath, Number.POSITIVE_INFINITY).text;
    const lines = content.split('\n');
    const start = Math.max(1, options.startLine ?? 1);
    const end = Math.min(lines.length, options.endLine ?? lines.length);
    return lines.slice(start - 1, end).join('\n');
  }

  /** Reads up to `maxBytes` of the effective file without loading the rest. */
  readLimited(relativePath: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
    const bounded =
      Number.isFinite(maxBytes)
        ? this.store.readEffectiveFileBounded(this.stagingDir, relativePath, this.baseVersion, maxBytes)
        : undefined;
    if (bounded !== undefined) return bounded;
    const content = this.store.readEffectiveFile(this.stagingDir, relativePath, this.baseVersion);
    if (content === undefined) throw new Error(`文件不存在：${relativePath}`);
    if (!Number.isFinite(maxBytes)) return { text: content, truncated: false };
    const truncated = content.length > maxBytes;
    return { text: truncated ? content.slice(0, maxBytes) : content, truncated };
  }

  write(relativePath: string, content: string): string {
    this.ensure();
    this.store.writeStagingFile(this.stagingDir, relativePath, content, this.baseVersion);
    return relativePath;
  }

  /** Validates a write against staging limits without touching disk. */
  checkWrite(relativePath: string, content: string): void {
    this.store.assertStagingWriteAllowed(this.stagingDir, relativePath, content, this.baseVersion);
  }

  /** Validates an edit (including resulting content limits) without touching disk. */
  previewEdit(relativePath: string, oldText: string, newText: string, replaceAll = false): string {
    return this.store.previewEditStagingFile(
      this.stagingDir,
      relativePath,
      oldText,
      newText,
      replaceAll,
      this.baseVersion,
    );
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

  applyPatch(
    patch: string,
    options: { readonly allowDeletion?: boolean; readonly replay?: readonly StagingFileHashPlan[] } = {},
  ): string[] {
    this.ensure();
    return this.store.applyPatchToStaging(this.stagingDir, patch, this.baseVersion, options);
  }

  /** Computes patch before/after hashes without touching staging. */
  planPatch(patch: string): StagingFileHashPlan[] {
    return this.store.planApplyPatchStaging(this.stagingDir, patch, this.baseVersion);
  }

  delete(relativePath: string): void {
    this.ensure();
    this.store.stageDeletion(this.stagingDir, relativePath, this.baseVersion);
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
  const lines = patchText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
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
      let oldRemaining = oldLines;
      let newRemaining = newLines;
      cursor += 1;
      // Hunk boundaries come from the header counts, so body lines such as
      // "--- note" (deleting a line that starts with "-- ") are never mistaken
      // for file headers.
      while (oldRemaining > 0 || newRemaining > 0) {
        if (cursor >= lines.length) {
          throw new Error(
            `apply_patch: hunk 行数与头部计数不一致（位置 -${oldStart},+${newStart} 缺少 old=${oldRemaining} new=${newRemaining} 行）`,
          );
        }
        const candidate = lines[cursor] ?? '';
        if (candidate.startsWith('\\ No newline')) {
          cursor += 1;
          continue;
        }
        if (candidate.startsWith(' ')) {
          hunkLines.push(candidate);
          oldRemaining -= 1;
          newRemaining -= 1;
        } else if (candidate.startsWith('-')) {
          hunkLines.push(candidate);
          oldRemaining -= 1;
        } else if (candidate.startsWith('+')) {
          hunkLines.push(candidate);
          newRemaining -= 1;
        } else if (candidate === '' && cursor < lines.length - 1) {
          // Some generators strip the single leading space of an empty context line.
          hunkLines.push(' ');
          oldRemaining -= 1;
          newRemaining -= 1;
        } else {
          throw new Error(
            `apply_patch: hunk 行数与头部计数不一致（无法识别的行 ${JSON.stringify(candidate)}）`,
          );
        }
        if (oldRemaining < 0 || newRemaining < 0) {
          throw new Error('apply_patch: hunk 行数与头部计数不一致（行数超出头部声明）');
        }
        cursor += 1;
      }
      while (cursor < lines.length && (lines[cursor] ?? '').startsWith('\\ No newline')) {
        cursor += 1;
      }
      current.hunks.push({ oldStart, oldLines, newStart, newLines, lines: hunkLines });
      continue;
    }
    cursor += 1;
  }
  return sections;
}

function applyHunksToContent(content: string, hunks: readonly DiffHunk[]): string {
  // Patches are parsed with LF line endings; normalize the file side the same
  // way for matching, then restore the original file's line ending on output.
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const normalized = content.replace(/\r\n/g, '\n');
  const originalLines = normalized.length === 0 ? [] : normalized.split('\n');
  const trailingNewline = normalized.endsWith('\n');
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
      const text = line.slice(1).replace(/\r$/, '');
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
      } else {
        throw new Error(`apply_patch: 无法识别的 hunk 行前缀 ${JSON.stringify(line)}`);
      }
    }
  }
  while (originalIndex < originalLines.length) {
    output.push(originalLines[originalIndex]!);
    originalIndex += 1;
  }
  const joined = output.join(eol);
  return joined.length > 0 && trailingNewline ? `${joined}${eol}` : joined;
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
