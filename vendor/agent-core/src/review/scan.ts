import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import type { ReviewKind } from '@cra2/protocol';
import { detectUnsupported, MAX_FILE_BYTES } from '../files/binary.js';
import { createGitignoreChecker } from '../search/list-dir.js';
import { createWorkspace, type Workspace } from '../workspace/workspace.js';
import { ReviewError } from './errors.js';

export const DEFAULT_REVIEW_MAX_FILES = 200;
export const DEFAULT_REVIEW_MAX_BYTES = 8 * 1024 * 1024;

const HIDDEN_SKIP_ALWAYS = new Set(['node_modules', 'dist', 'build', '.venv', '__pycache__', '.git']);

export interface ResolvedReviewInput {
  kind: ReviewKind;
  root: string;
  /** POSIX relative paths (or `<stdin>`). */
  files: string[];
  truncated: boolean;
  stdinContent?: string;
  workspace: Workspace;
}

export interface ResolveReviewInputOptions {
  paths?: readonly string[];
  stdin?: string;
  cwd: string;
  perFile?: boolean;
  dataDir: string;
  appHome?: string;
  maxFiles?: number;
  maxTotalBytes?: number;
}

function realPathOrThrow(target: string, original: string): string {
  try {
    return realpathSync.native(target);
  } catch (error) {
    throw new ReviewError(
      `路径不存在或无法访问：${original}（${error instanceof Error ? error.message : String(error)}）`,
      'not_found',
      { cause: error },
    );
  }
}

function commonAncestor(dirs: readonly string[]): string {
  if (dirs.length === 0) {
    throw new ReviewError('没有可用的路径', 'invalid_params');
  }
  let common = path.resolve(dirs[0] ?? '.');
  for (const dir of dirs.slice(1)) {
    const current = path.resolve(dir);
    for (;;) {
      const relative = path.relative(common, current);
      if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
        break;
      }
      const parent = path.dirname(common);
      if (parent === common) {
        throw new ReviewError('多个路径没有公共父目录（可能位于不同磁盘）', 'invalid_params');
      }
      common = parent;
    }
  }
  return common;
}

function toPosixRelative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/');
}

function readSample(abs: string): Buffer {
  const fd = openSync(abs, 'r');
  try {
    const buffer = Buffer.alloc(8192);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytes);
  } finally {
    closeSync(fd);
  }
}

function assertUsableExplicitFile(
  workspace: Workspace,
  abs: string,
  display: string,
): void {
  const resolved = workspace.resolve(abs);
  if (resolved.denied) {
    throw new ReviewError(`禁止访问受保护路径：${display}（${resolved.denyReason ?? '数据目录'}）`, 'permission_denied');
  }
  if (!resolved.insideWorkspace) {
    throw new ReviewError(`路径位于审查根之外：${display}`, 'permission_denied');
  }
  let size: number;
  try {
    size = statSync(abs).size;
  } catch (error) {
    throw new ReviewError(
      `无法读取文件信息：${display}（${error instanceof Error ? error.message : String(error)}）`,
      'io_error',
      { cause: error },
    );
  }
  if (size > MAX_FILE_BYTES) {
    throw new ReviewError(`文件过大（${size} 字节，上限 ${MAX_FILE_BYTES} 字节）：${display}`, 'unsupported_file');
  }
  let sample: Buffer;
  try {
    sample = readSample(abs);
  } catch (error) {
    throw new ReviewError(
      `无法读取文件：${display}（${error instanceof Error ? error.message : String(error)}）`,
      'io_error',
      { cause: error },
    );
  }
  const unsupported = detectUnsupported(sample);
  if (unsupported !== undefined) {
    throw new ReviewError(`${unsupported.message}：${display}`, 'unsupported_file');
  }
}

/**
 * Resolves review inputs to a workspace root (Design §10.3):
 * single directory → itself; multiple paths → common ancestor; single file →
 * its parent; stdin → cwd. Scanned project files skip hidden/ignored/binary/
 * data/credential paths and honor the file/size gate.
 */
export function resolveReviewInputs(options: ResolveReviewInputOptions): ResolvedReviewInput {
  const cwdRaw = path.resolve(options.cwd);
  const cwd = realPathOrThrow(cwdRaw, options.cwd);
  let cwdStat;
  try {
    cwdStat = statSync(cwd);
  } catch (error) {
    throw new ReviewError(`cwd 无法访问：${options.cwd}`, 'not_found', { cause: error });
  }
  if (!cwdStat.isDirectory()) {
    throw new ReviewError(`cwd 不是目录：${options.cwd}`, 'invalid_params');
  }
  const maxFiles = options.maxFiles ?? DEFAULT_REVIEW_MAX_FILES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_REVIEW_MAX_BYTES;

  if (options.stdin !== undefined) {
    if (options.paths !== undefined && options.paths.length > 0) {
      throw new ReviewError('stdin 输入不能与路径参数同时使用', 'invalid_params');
    }
    const workspace = createWorkspace({
      root: cwd,
      dataDir: options.dataDir,
      ...(options.appHome !== undefined ? { appHome: options.appHome } : {}),
    });
    const rootResolved = workspace.resolve('.');
    if (rootResolved.denied) {
      throw new ReviewError(
        `审查根指向受保护目录，已拒绝：${cwd}（${rootResolved.denyReason ?? '数据目录'}）`,
        'permission_denied',
      );
    }
    if (rootResolved.credential) {
      throw new ReviewError(
        `审查根位于凭证类目录，已拒绝：${cwd}`,
        'permission_denied',
      );
    }
    return {
      kind: 'stdin',
      root: cwd,
      files: ['<stdin>'],
      truncated: false,
      stdinContent: options.stdin,
      workspace,
    };
  }

  const rawPaths = options.paths ?? [];
  if (rawPaths.length === 0) {
    throw new ReviewError('必须提供待审查路径或 stdin 输入', 'invalid_params');
  }
  const inputs = rawPaths.map((input) => {
    const absolute = path.resolve(cwd, input);
    if (!existsSync(absolute)) {
      throw new ReviewError(`路径不存在：${input}`, 'not_found');
    }
    const real = realPathOrThrow(absolute, input);
    const stat = statSync(real);
    return { input, real, isDirectory: stat.isDirectory() };
  });

  let kind: ReviewKind;
  let root: string;
  if (inputs.length === 1) {
    const only = inputs[0];
    if (only === undefined) {
      throw new ReviewError('必须提供待审查路径', 'invalid_params');
    }
    if (only.isDirectory) {
      root = only.real;
      kind = options.perFile === true ? 'per-file' : 'project';
    } else {
      root = path.dirname(only.real);
      kind = options.perFile === true ? 'per-file' : 'inline';
    }
  } else {
    const baseDirs = inputs.map((item) => (item.isDirectory ? item.real : path.dirname(item.real)));
    root = commonAncestor(baseDirs);
    kind = options.perFile === true ? 'per-file' : 'project';
  }

  const workspace = createWorkspace({
    root,
    dataDir: options.dataDir,
    ...(options.appHome !== undefined ? { appHome: options.appHome } : {}),
  });
  const rootResolved = workspace.resolve('.');
  if (rootResolved.denied) {
    throw new ReviewError(
      `审查根指向受保护目录，已拒绝：${root}（${rootResolved.denyReason ?? '数据目录'}）`,
      'permission_denied',
    );
  }
  if (rootResolved.credential) {
    throw new ReviewError(`审查根位于凭证类目录，已拒绝：${root}`, 'permission_denied');
  }

  if (kind === 'inline') {
    const only = inputs[0];
    if (only === undefined || only.isDirectory) {
      throw new ReviewError('inline 审查需要单个文件', 'invalid_params');
    }
    const rel = toPosixRelative(root, only.real);
    assertUsableExplicitFile(workspace, only.real, rel);
    return { kind, root, files: [rel], truncated: false, workspace };
  }

  const files: string[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  let truncated = false;
  const gitignored = createGitignoreChecker(workspace);

  const addFile = (abs: string, rel: string, explicit: boolean): boolean => {
    if (seen.has(rel)) {
      return true;
    }
    if (!explicit) {
      const resolved = workspace.resolve(abs);
      if (resolved.denied || resolved.credential || !resolved.insideWorkspace) {
        return true;
      }
      const hidden = rel.split('/').some((segment) => segment.startsWith('.'));
      if (hidden) {
        return true;
      }
      if (gitignored(abs, false)) {
        return true;
      }
    }
    let stat;
    try {
      stat = lstatSync(abs);
    } catch {
      return true;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return true;
    }
    if (!explicit) {
      try {
        const unsupported = detectUnsupported(readSample(abs));
        if (unsupported !== undefined) {
          return true;
        }
      } catch {
        return true;
      }
    }
    if (files.length >= maxFiles) {
      truncated = true;
      return false;
    }
    if (totalBytes + stat.size > maxTotalBytes) {
      truncated = true;
      return false;
    }
    totalBytes += stat.size;
    files.push(rel);
    seen.add(rel);
    return true;
  };

  const walk = (dir: string): boolean => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return true;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || HIDDEN_SKIP_ALWAYS.has(entry.name)) {
        continue;
      }
      const abs = path.join(dir, entry.name);
      let lstat;
      try {
        lstat = lstatSync(abs);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink()) {
        continue;
      }
      if (lstat.isDirectory()) {
        const resolvedDir = workspace.resolve(abs);
        if (resolvedDir.denied || resolvedDir.credential || !resolvedDir.insideWorkspace) {
          continue;
        }
        if (gitignored(abs, true)) {
          continue;
        }
        if (!walk(abs)) {
          return false;
        }
      } else if (lstat.isFile()) {
        const rel = toPosixRelative(root, abs);
        if (!addFile(abs, rel, false)) {
          return false;
        }
      }
    }
    return true;
  };

  for (const item of inputs) {
    if (item.isDirectory) {
      const rootResolvedDir = workspace.resolve(item.real);
      if (rootResolvedDir.denied) {
        throw new ReviewError(`禁止访问受保护目录：${item.input}`, 'permission_denied');
      }
      if (!walk(item.real)) {
        break;
      }
    } else {
      const rel = toPosixRelative(root, item.real);
      if (kind !== 'per-file') {
        assertUsableExplicitFile(workspace, item.real, rel);
      }
      if (!addFile(item.real, rel, true)) {
        break;
      }
    }
  }

  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (files.length === 0) {
    throw new ReviewError(
      truncated ? '达到规模闸门且没有可审查文件' : '没有可审查的文本文件（已跳过隐藏/忽略/二进制/凭证路径）',
      'no_files',
    );
  }
  return { kind, root, files, truncated, workspace };
}
