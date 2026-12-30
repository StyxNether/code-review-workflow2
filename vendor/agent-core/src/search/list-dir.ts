import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { ToolResult } from '@cra2/protocol';
import ignore, { type Ignore } from 'ignore';
import { isPathInside, normalizeForCompare, toPosixPath } from '../workspace/path-utils.js';
import type { Workspace } from '../workspace/workspace.js';

export const LIST_DIR_MAX_LINES = 400;
export const DEFAULT_IGNORED_DIRS: readonly string[] = [
  '.git',
  'node_modules',
  'dist',
  'build',
  '.venv',
  '__pycache__',
];

export interface ListDirArgs {
  path?: string;
  depth?: number;
  respect_gitignore?: boolean;
}

function errorResult(message: string): ToolResult {
  return { ok: false, content: `错误：${message}` };
}

/**
 * Builds a `.gitignore` checker that honors nested `.gitignore` files along
 * the path from the workspace root down to each candidate's parent directory.
 */
export function createGitignoreChecker(
  workspace: Workspace,
): (absolutePath: string, isDirectory: boolean) => boolean {
  const cache = new Map<string, Ignore | null>();
  const matcherFor = (dir: string): Ignore | null => {
    if (cache.has(dir)) {
      return cache.get(dir) ?? null;
    }
    const gitignorePath = path.join(dir, '.gitignore');
    let matcher: Ignore | null = null;
    if (existsSync(gitignorePath)) {
      try {
        matcher = ignore().add(readFileSync(gitignorePath, 'utf8'));
      } catch {
        matcher = null;
      }
    }
    cache.set(dir, matcher);
    return matcher;
  };
  return (absolutePath, isDirectory) => {
    const root = workspace.rootReal;
    if (!isPathInside(absolutePath, root, workspace.platform)) {
      return false;
    }
    const ancestors: string[] = [];
    let current = path.dirname(absolutePath);
    for (let depth = 0; depth < 256; depth += 1) {
      ancestors.unshift(current);
      if (normalizeForCompare(current, workspace.platform) === normalizeForCompare(root, workspace.platform)) {
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
    for (const dir of ancestors) {
      if (!isPathInside(dir, root, workspace.platform)) {
        continue;
      }
      const matcher = matcherFor(dir);
      if (matcher === null) {
        continue;
      }
      const relative = toPosixPath(path.relative(dir, absolutePath));
      const candidate = isDirectory ? `${relative}/` : relative;
      try {
        if (matcher.ignores(candidate)) {
          return true;
        }
      } catch {
        // Ignore matcher errors for unusual paths.
      }
    }
    return false;
  };
}

/**
 * Lists a directory tree with depth/line caps, default ignored directories and
 * optional `.gitignore` filtering (Design §6.4).
 */
export function listDir(workspace: Workspace, args: ListDirArgs = {}): ToolResult {
  const explicitPath = args.path !== undefined && args.path.trim() !== '';
  const rawPath = explicitPath ? (args.path as string) : '.';
  const respectGitignore = args.respect_gitignore ?? true;
  if (!respectGitignore && !explicitPath) {
    return errorResult('respect_gitignore:false 仅在显式指定 path 时允许。');
  }
  const depth = args.depth ?? 2;
  if (!Number.isInteger(depth) || depth < 1 || depth > 3) {
    return errorResult(`depth 必须是 1–3 的整数，得到：${String(args.depth)}`);
  }
  const resolved = workspace.resolve(rawPath);
  if (resolved.denied) {
    return errorResult(resolved.denyReason ?? '禁止访问该路径');
  }
  if (!resolved.insideWorkspace) {
    return errorResult(`路径超出工作区范围：${rawPath}`);
  }
  if (resolved.credential) {
    return errorResult(`凭证类路径需要审批，list_dir 默认不列出：${rawPath}`);
  }
  if (!resolved.exists) {
    return errorResult(`目录不存在：${rawPath}`);
  }
  if (!resolved.isDirectory) {
    return errorResult(`路径不是目录：${rawPath}`);
  }
  const gitignored = respectGitignore ? createGitignoreChecker(workspace) : undefined;
  const ignoredDirs = new Set(DEFAULT_IGNORED_DIRS);
  const lines: string[] = [];
  let truncated = false;

  const isIgnored = (absolutePath: string, isDirectory: boolean): boolean =>
    gitignored !== undefined && gitignored(absolutePath, isDirectory);

  const walk = (directory: string, level: number): void => {
    if (truncated || level > depth) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => {
      const aDir = a.isDirectory();
      const bDir = b.isDirectory();
      if (aDir !== bDir) {
        return aDir ? -1 : 1;
      }
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    for (const entry of entries) {
      if (lines.length >= LIST_DIR_MAX_LINES) {
        truncated = true;
        return;
      }
      const fullPath = path.join(directory, entry.name);
      let isDirectory = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        // Never follow symlinks/junctions during listing (escape safety).
        isDirectory = false;
        try {
          isDirectory = lstatSync(fullPath).isDirectory();
        } catch {
          isDirectory = false;
        }
      }
      if (isDirectory && ignoredDirs.has(entry.name)) {
        continue;
      }
      // Never expose data-directory or credential-class entries (or recurse
      // into them) during implicit traversal; ordinary hidden dirs like
      // `.github` remain visible.
      if (workspace.isDenied(fullPath) || workspace.isCredential(fullPath)) {
        continue;
      }
      if (isIgnored(fullPath, isDirectory)) {
        continue;
      }
      lines.push(`${'  '.repeat(level - 1)}${entry.name}${isDirectory ? '/' : ''}`);
      if (isDirectory && !entry.isSymbolicLink() && level < depth) {
        walk(fullPath, level + 1);
      }
    }
  };

  walk(resolved.absolutePath, 1);
  const displayPath = resolved.relativePath || '.';
  const header = `目录 ${displayPath}（深度 ${depth}）`;
  const body = lines.length === 0 ? '（空目录）' : lines.join('\n');
  const footer = truncated ? `\n…（已截断，显示前 ${LIST_DIR_MAX_LINES} 行；请深入子目录查看）` : '';
  return {
    ok: true,
    content: `${header}\n${body}${footer}`,
    ...(truncated ? { truncated: true } : {}),
  };
}
