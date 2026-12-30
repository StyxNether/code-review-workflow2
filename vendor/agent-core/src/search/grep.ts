import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { rgPath } from '@vscode/ripgrep';
import type { ToolResult } from '@cra2/protocol';
import { decodeUtf8Head } from '../util/utf8.js';
import type { Workspace } from '../workspace/workspace.js';
import { DEFAULT_IGNORED_DIRS } from './list-dir.js';

export const GREP_DEFAULT_LIMIT = 100;
export const GREP_MAX_LIMIT = 500;
export const GREP_TIMEOUT_MS = 10_000;
export const GREP_MAX_OUTPUT_BYTES = 64 * 1024;

export interface GrepArgs {
  pattern: string;
  path?: string;
  glob?: string;
  type?: string;
  literal?: boolean;
  ignore_case?: boolean;
  context?: number;
  limit?: number;
}

interface GrepLine {
  path: string;
  line: number;
  text: string;
  isMatch: boolean;
}

function errorResult(message: string): ToolResult {
  return { ok: false, content: `错误：${message}` };
}

function parseRgOutput(stdout: string): GrepLine[] {
  const results: GrepLine[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine === '') {
      continue;
    }
    const match = /^(.*?)([:-])(\d+)\2(.*)$/.exec(rawLine);
    if (match === null) {
      continue;
    }
    const filePath = (match[1] ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
    const separator = match[2] ?? ':';
    const line = Number.parseInt(match[3] ?? '0', 10);
    const text = match[4] ?? '';
    results.push({ path: filePath, line, text, isMatch: separator === ':' });
  }
  return results;
}

/** Searches files with ripgrep (`@vscode/ripgrep`), grouped by file. */
export function grepFiles(workspace: Workspace, args: GrepArgs): ToolResult {
  const pattern = args.pattern ?? '';
  if (pattern === '') {
    return errorResult('pattern 不能为空。');
  }
  const limit = args.limit ?? GREP_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > GREP_MAX_LIMIT) {
    return errorResult(`limit 必须是 1–${GREP_MAX_LIMIT} 的整数，得到：${String(args.limit)}`);
  }
  const context = args.context ?? 0;
  if (!Number.isInteger(context) || context < 0 || context > 3) {
    return errorResult(`context 必须是 0–3 的整数，得到：${String(args.context)}`);
  }
  const rawPath = args.path?.trim() || '.';
  const resolved = workspace.resolve(rawPath);
  if (resolved.denied) {
    return errorResult(resolved.denyReason ?? '禁止访问该路径');
  }
  if (!resolved.insideWorkspace) {
    return errorResult(`路径超出工作区范围：${rawPath}`);
  }
  if (!resolved.exists) {
    return errorResult(`路径不存在：${rawPath}`);
  }
  if (resolved.credential) {
    return errorResult(`凭证类路径需要审批，grep 默认不搜索凭证文件：${rawPath}`);
  }
  const target = resolved.relativePath === '' ? '.' : resolved.relativePath;
  const rgArgs: string[] = [
    '--line-number',
    '--no-heading',
    '--color',
    'never',
    '--with-filename',
    '--hidden',
    // Apply workspace/nested .gitignore even when the workspace has no `.git`,
    // while ignoring .gitignore files above the workspace root (matching
    // list_dir/glob's workspace-bounded semantics).
    '--no-require-git',
    '--no-ignore-parent',
  ];
  for (const dir of DEFAULT_IGNORED_DIRS) {
    rgArgs.push('--glob', `!${dir}/**`, '--glob', `!**/${dir}/**`);
  }
  if (args.ignore_case === true) {
    rgArgs.push('-i');
  }
  if (args.literal === true) {
    rgArgs.push('-F');
  }
  if (context > 0) {
    rgArgs.push('--context', String(context));
  }
  if (args.glob !== undefined && args.glob.trim() !== '') {
    rgArgs.push('--glob', args.glob.trim());
  }
  if (args.type !== undefined && args.type.trim() !== '') {
    rgArgs.push('--type', args.type.trim());
  }
  rgArgs.push('--', pattern, target);

  const result = spawnSync(rgPath, rgArgs, {
    cwd: workspace.rootReal,
    encoding: 'utf8',
    timeout: GREP_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === 'ETIMEDOUT') {
      return errorResult(`grep 超时（${GREP_TIMEOUT_MS / 1000}s）。`);
    }
    return errorResult(`ripgrep 执行失败：${result.error.message}`);
  }
  if (result.status === 2) {
    const stderr = (result.stderr ?? '').trim();
    return errorResult(`grep 失败（正则或参数错误）：${stderr || '未知错误'}`);
  }
  if (result.status === 1) {
    return { ok: true, content: `未找到匹配：${pattern}` };
  }
  // Data-directory and credential-class files are never returned implicitly
  // (Design §6.2); explicit credential paths are rejected above. Resolve each
  // reported path through the workspace boundary so nested data dirs, symlink
  // targets and configured credential patterns are all filtered consistently.
  const parsed = parseRgOutput(result.stdout ?? '').filter((item) => {
    const absolute = path.resolve(workspace.rootReal, item.path);
    if (!workspace.isInside(absolute)) {
      return false;
    }
    if (workspace.isDenied(absolute) || workspace.isCredential(absolute)) {
      return false;
    }
    return true;
  });
  if (parsed.length === 0) {
    return { ok: true, content: `未找到匹配：${pattern}` };
  }

  const grouped = new Map<string, GrepLine[]>();
  let matchCount = 0;
  let truncated = false;
  for (const item of parsed) {
    if (item.isMatch) {
      if (matchCount >= limit) {
        truncated = true;
        break;
      }
      matchCount += 1;
    }
    const bucket = grouped.get(item.path);
    if (bucket === undefined) {
      grouped.set(item.path, [item]);
    } else {
      bucket.push(item);
    }
  }

  const blocks: string[] = [];
  let totalBytes = 0;
  for (const [filePath, lines] of grouped) {
    const blockLines = lines.map((item) => `${filePath}:${item.line}:${item.text}`);
    const block = blockLines.join('\n');
    const blockBytes = Buffer.byteLength(block, 'utf8') + 1;
    if (totalBytes + blockBytes > GREP_MAX_OUTPUT_BYTES) {
      if (blocks.length === 0) {
        const clipped = decodeUtf8Head(
          Buffer.from(block, 'utf8'),
          Math.max(0, GREP_MAX_OUTPUT_BYTES - 64),
        );
        blocks.push(`${clipped}\n… [输出超过 ${GREP_MAX_OUTPUT_BYTES} 字节上限，已截断]`);
        truncated = true;
        break;
      }
      truncated = true;
      break;
    }
    blocks.push(block);
    totalBytes += blockBytes;
  }
  const totalMatches = parsed.filter((item) => item.isMatch).length;
  const footer = truncated
    ? `\n…（结果已截断，显示 ${matchCount} 处匹配，共 ${totalMatches} 处）`
    : '';
  return {
    ok: true,
    content: `${blocks.join('\n\n')}${footer}`,
    ...(truncated ? { truncated: true } : {}),
  };
}
