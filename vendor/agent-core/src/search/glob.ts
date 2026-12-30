import path from 'node:path';
import type { ToolResult } from '@cra2/protocol';
import fg from 'fast-glob';
import type { Workspace } from '../workspace/workspace.js';
import { createGitignoreChecker, DEFAULT_IGNORED_DIRS } from './list-dir.js';

export const GLOB_DEFAULT_LIMIT = 200;
export const GLOB_MAX_LIMIT = 1000;

export interface GlobArgs {
  pattern: string;
  path?: string;
  limit?: number;
}

function errorResult(message: string): ToolResult {
  return { ok: false, content: `错误：${message}` };
}

/** Glob search via fast-glob, respecting default ignores and `.gitignore`. */
export function globFiles(workspace: Workspace, args: GlobArgs): ToolResult {
  const pattern = args.pattern?.trim() ?? '';
  if (pattern === '') {
    return errorResult('pattern 不能为空。');
  }
  if (path.isAbsolute(pattern) || /^[A-Za-z]:/.test(pattern) || pattern.split(/[\\/]/).includes('..')) {
    return errorResult('glob 模式不能为绝对路径或包含 .. 路径段。');
  }
  const limit = args.limit ?? GLOB_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > GLOB_MAX_LIMIT) {
    return errorResult(`limit 必须是 1–${GLOB_MAX_LIMIT} 的整数，得到：${String(args.limit)}`);
  }
  const rawPath = args.path?.trim() || '.';
  const resolved = workspace.resolve(rawPath);
  if (resolved.denied) {
    return errorResult(resolved.denyReason ?? '禁止访问该路径');
  }
  if (!resolved.insideWorkspace) {
    return errorResult(`路径超出工作区范围：${rawPath}`);
  }
  if (resolved.credential) {
    return errorResult(`凭证类路径需要审批，glob 默认不搜索凭证目录：${rawPath}`);
  }
  if (!resolved.exists) {
    return errorResult(`路径不存在：${rawPath}`);
  }
  if (!resolved.isDirectory) {
    return errorResult(`路径不是目录：${rawPath}`);
  }
  const ignorePatterns = DEFAULT_IGNORED_DIRS.map((dir) => `**/${dir}/**`);
  let matches: string[];
  try {
    matches = fg.sync(pattern, {
      cwd: resolved.absolutePath,
      dot: true,
      onlyFiles: true,
      followSymbolicLinks: false,
      unique: true,
      ignore: ignorePatterns,
    });
  } catch (error) {
    return errorResult(`glob 模式无效：${error instanceof Error ? error.message : String(error)}`);
  }
  const gitignored = createGitignoreChecker(workspace);
  const baseRelative = resolved.relativePath;
  const filtered: string[] = [];
  for (const match of matches) {
    const absolute = path.resolve(resolved.absolutePath, match);
    if (!workspace.isInside(absolute)) {
      continue;
    }
    if (workspace.isDenied(absolute) || workspace.isCredential(absolute)) {
      continue;
    }
    if (gitignored(absolute, false)) {
      continue;
    }
    const display = baseRelative === '' ? match : `${baseRelative}/${match}`;
    filtered.push(display.replace(/\\/g, '/').replace(/^\.\//, ''));
  }
  filtered.sort();
  const total = filtered.length;
  const shown = filtered.slice(0, limit);
  const truncated = total > limit;
  const header = `匹配 ${total} 个文件（模式：${pattern}，目录：${baseRelative || '.'}）`;
  const body = shown.length === 0 ? '（无匹配）' : shown.join('\n');
  const footer = truncated ? `\n…（结果已截断，显示前 ${limit} 项，共 ${total} 项）` : '';
  return {
    ok: true,
    content: `${header}\n${body}${footer}`,
    ...(truncated ? { truncated: true } : {}),
  };
}
