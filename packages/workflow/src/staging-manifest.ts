import { createHash } from 'node:crypto';
import path from 'node:path';
import { canonicalJson } from '@cra2/protocol';
import type { ArtifactRef } from './state.js';

/**
 * Version manifest, fingerprint and path-validation helpers (Design §5.6):
 * deterministic manifests, canonical fingerprints and safe version-internal
 * paths shared by the staging store.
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

export const STAGING_META_PREFIX = '.crw2-';

export type StagingErrorCode =
  | 'path_invalid'
  | 'limit_exceeded'
  | 'binary_file'
  | 'version_conflict'
  | 'version_missing'
  | 'write_forbidden'
  | 'manifest_invalid'
  | 'replay_conflict';

export class StagingError extends Error {
  readonly code: StagingErrorCode;
  constructor(code: StagingErrorCode, message: string) {
    super(message);
    this.name = 'StagingError';
    this.code = code;
  }
}

export function sha256Buffer(data: Buffer | string): string {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

export function sha256Hex(data: Buffer | string): string {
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
  if (normalizedResult.toLowerCase() === 'manifest.json') {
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

export function assertKeySegment(executionKey: string, attemptKey: string): void {
  if (!/^[A-Za-z][A-Za-z0-9_-]*@[1-9]\d{0,14}$/.test(executionKey)) {
    throw new StagingError('path_invalid', `无效的 executionKey：${JSON.stringify(executionKey)}`);
  }
  if (!attemptKey.startsWith(`${executionKey}@`) || !/^[A-Za-z][A-Za-z0-9_-]*@[1-9]\d{0,14}@[1-9]\d{0,14}$/.test(attemptKey)) {
    throw new StagingError('path_invalid', `无效的 attemptKey：${JSON.stringify(attemptKey)}`);
  }
}

export function isPathInside(root: string, candidate: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  const relative = path.relative(resolvedRoot, resolved);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function decodeUtf8Text(buffer: Buffer, label: string): string {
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
  const seenPaths = new Set<string>();
  let sumBytes = 0;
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
    if (f.sha256.length === 0) {
      throw new StagingError('manifest_invalid', `manifest.files 项 sha256 不能为空：${f.path}`);
    }
    if (!Number.isInteger(f.lines) || f.lines < 0) {
      throw new StagingError(
        'manifest_invalid',
        `manifest.files 项 lines 必须是非负整数：${f.path}`,
      );
    }
    if (!Number.isInteger(f.bytes) || f.bytes < 0) {
      throw new StagingError(
        'manifest_invalid',
        `manifest.files 项 bytes 必须是非负整数：${f.path}`,
      );
    }
    const normalizedPath = normalizeVersionPath(f.path);
    const folded = normalizedPath.toLowerCase();
    if (seenPaths.has(normalizedPath) || seenPaths.has(folded)) {
      throw new StagingError(
        'manifest_invalid',
        `manifest 含重复或大小写冲突的文件路径：${normalizedPath}`,
      );
    }
    seenPaths.add(normalizedPath);
    seenPaths.add(folded);
    sumBytes += f.bytes;
    files.push({
      path: normalizedPath,
      sha256: f.sha256,
      lines: f.lines,
      bytes: f.bytes,
    });
  }
  const totalBytesRaw = record.totalBytes;
  if (typeof totalBytesRaw !== 'number' || !Number.isInteger(totalBytesRaw) || totalBytesRaw < 0) {
    throw new StagingError('manifest_invalid', 'manifest.totalBytes 必须是非负整数');
  }
  if (totalBytesRaw !== sumBytes) {
    throw new StagingError(
      'manifest_invalid',
      `manifest.totalBytes=${totalBytesRaw} 与文件字节总和 ${sumBytes} 不一致`,
    );
  }
  const expected = computeManifestFingerprint(files);
  if (record.fingerprint !== expected) {
    throw new StagingError('manifest_invalid', 'manifest.fingerprint 与文件列表不一致');
  }
  return {
    version: record.version,
    files,
    totalBytes: totalBytesRaw,
    fingerprint: expected,
  };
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

export function manifestArtifactRef(result: StagingCommitResult): ArtifactRef {
  return { kind: 'version', ref: result.version, sha256: result.fingerprint };
}

/** Builds a safe ArtifactRef for a manifest file reference. */
export function manifestRefFromDirectory(versionName: string, manifest: VersionManifest): ArtifactRef {
  return { kind: 'manifest', ref: `${versionName}/manifest.json`, sha256: manifest.fingerprint };
}
