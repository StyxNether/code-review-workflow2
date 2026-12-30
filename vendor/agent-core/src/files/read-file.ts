import { readFileSync, statSync } from 'node:fs';
import type { ToolResult } from '@cra2/protocol';
import { sha256Hex } from '../util/fs.js';
import { decodeUtf8Head } from '../util/utf8.js';
import type { Workspace } from '../workspace/workspace.js';
import { detectUnsupported, MAX_FILE_BYTES } from './binary.js';
import { decodeBuffer, displayEncoding } from './encoding.js';
import { splitLinesWithOffsets } from './eol.js';
import type { ReadTracker } from './read-tracker.js';

export const READ_MAX_LINES = 2000;
export const READ_MAX_BYTES = 64 * 1024;
export const READ_MAX_LINE_CHARS = 2000;

export interface ReadFileArgs {
  path: string;
  offset?: number;
  limit?: number;
}

export interface ReadFileOptions {
  sessionId?: string;
  tracker?: ReadTracker;
  maxLines?: number;
  maxBytes?: number;
  maxLineChars?: number;
}

function errorResult(message: string): ToolResult {
  return { ok: false, content: `错误：${message}` };
}

/**
 * Reads a text file with line/byte caps, long-line truncation, encoding
 * detection and read tracking (Design §6.3 / §6.4).
 */
export function readFile(workspace: Workspace, args: ReadFileArgs, options: ReadFileOptions = {}): ToolResult {
  const resolved = workspace.resolve(args.path);
  if (resolved.denied) {
    return errorResult(resolved.denyReason ?? '禁止访问该路径');
  }
  if (!resolved.insideWorkspace) {
    return errorResult(`路径超出工作区范围：${args.path}`);
  }
  if (!resolved.exists) {
    return errorResult(`文件不存在：${args.path}`);
  }
  if (resolved.isDirectory) {
    return errorResult(`路径是目录，不是文件：${args.path}（请使用 list_dir）`);
  }
  let size: number;
  try {
    size = statSync(resolved.absolutePath).size;
  } catch (error) {
    return errorResult(`无法读取文件信息：${error instanceof Error ? error.message : String(error)}`);
  }
  if (size > MAX_FILE_BYTES) {
    return errorResult(
      `文件过大（${size} 字节，上限 ${MAX_FILE_BYTES} 字节 / 10 MiB），请使用 grep 或 run_command 分段处理。`,
    );
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(resolved.absolutePath);
  } catch (error) {
    return errorResult(`读取文件失败：${error instanceof Error ? error.message : String(error)}`);
  }
  const unsupported = detectUnsupported(bytes);
  if (unsupported !== undefined) {
    return errorResult(unsupported.message);
  }
  const decodedResult = decodeBuffer(bytes, { allowLossy: true });
  if (!decodedResult.ok) {
    return errorResult(decodedResult.reason);
  }
  const decoded = decodedResult.decoded;
  const lines = splitLinesWithOffsets(decoded.text);
  const totalLines = lines.length;
  const offset = args.offset ?? 1;
  const limit = Math.min(args.limit ?? READ_MAX_LINES, READ_MAX_LINES);
  if (!Number.isInteger(offset) || offset < 1) {
    return errorResult(`offset 必须是 ≥ 1 的整数，得到：${String(args.offset)}`);
  }
  if (!Number.isInteger(limit) || limit < 1) {
    return errorResult(`limit 必须是 ≥ 1 的整数，得到：${String(args.limit)}`);
  }
  const displayPath = resolved.relativePath || args.path;
  const encodingLabel = displayEncoding(decoded);
  const encodingSuffix = encodingLabel === 'utf-8' ? '' : ` [encoding: ${encodingLabel}]`;
  const eolSuffix = decoded.mixedEol ? ` [EOL: mixed, dominant ${decoded.eol}]` : '';
  const headerSuffix = `${encodingSuffix}${eolSuffix}`;

  if (totalLines === 0) {
    if (offset !== 1) {
      return errorResult(`offset 超出范围：文件为空（共 0 行），offset=${offset}`);
    }
    if (options.tracker !== undefined && options.sessionId !== undefined) {
      const stat = statSync(resolved.absolutePath);
      options.tracker.record(options.sessionId, resolved.absolutePath, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        hash: sha256Hex(bytes),
      });
    }
    return {
      ok: true,
      content: `${displayPath}（共 0 行，显示 0-0）${headerSuffix}\n（空文件）`,
      metadata: {
        readInfo: { totalLines: 0, startLine: 0, endLine: 0, truncated: false, encoding: encodingLabel },
      },
    };
  }
  if (offset > totalLines) {
    return errorResult(`offset 超出范围：共 ${totalLines} 行，offset=${offset}`);
  }

  const maxLines = Math.min(options.maxLines ?? READ_MAX_LINES, READ_MAX_LINES);
  const maxBytes = options.maxBytes ?? READ_MAX_BYTES;
  const maxLineChars = options.maxLineChars ?? READ_MAX_LINE_CHARS;
  const startIndex = offset - 1;
  const hardEnd = Math.min(totalLines, startIndex + limit, startIndex + maxLines);
  const outputLines: string[] = [];
  let usedBytes = 0;
  let endLine = startIndex;
  let lineTruncated = false;

  for (let index = startIndex; index < hardEnd; index += 1) {
    const line = lines[index];
    if (line === undefined) {
      break;
    }
    let text = line.raw;
    let lineNote = '';
    if (text.length > maxLineChars) {
      lineNote = `… [该行过长，已截断，原长度 ${text.length} 字符，建议用 grep/read_file 分段或命令处理]`;
      text = `${text.slice(0, maxLineChars)}${lineNote}`;
      lineTruncated = true;
    }
    const formatted = `${String(index + 1).padStart(4, ' ')} | ${text}`;
    const formattedBytes = Buffer.byteLength(formatted, 'utf8') + 1;
    if (outputLines.length > 0 && usedBytes + formattedBytes > maxBytes) {
      break;
    }
    if (outputLines.length === 0 && formattedBytes > maxBytes) {
      // First line alone exceeds the byte cap: truncate it to fit.
      const budget = Math.max(0, maxBytes - 64);
      const clipped = decodeUtf8Head(Buffer.from(formatted, 'utf8'), budget);
      outputLines.push(`${clipped}… [输出超过 ${maxBytes} 字节上限，已截断]`);
      usedBytes = maxBytes;
      endLine = index + 1;
      lineTruncated = true;
      break;
    }
    outputLines.push(formatted);
    usedBytes += formattedBytes;
    endLine = index + 1;
  }

  const hasMore = endLine < totalLines;
  const nextOffset = hasMore ? endLine + 1 : undefined;
  const truncated = hasMore || lineTruncated;
  const header = `${displayPath}（共 ${totalLines} 行，显示 ${offset}-${endLine}）${headerSuffix}`;
  const footer = nextOffset !== undefined ? `\n（还有更多内容，使用 offset=${nextOffset} 继续读取）` : '';
  const content = `${header}\n${outputLines.join('\n')}${footer}`;

  if (options.tracker !== undefined && options.sessionId !== undefined) {
    const stat = statSync(resolved.absolutePath);
    options.tracker.record(options.sessionId, resolved.absolutePath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      hash: sha256Hex(bytes),
    });
  }

  return {
    ok: true,
    content,
    ...(truncated ? { truncated: true } : {}),
    metadata: {
      readInfo: {
        totalLines,
        startLine: offset,
        endLine,
        truncated,
        ...(nextOffset !== undefined ? { nextOffset } : {}),
        encoding: encodingLabel,
      },
    },
  };
}
