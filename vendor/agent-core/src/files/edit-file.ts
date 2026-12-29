import { readFileSync, statSync } from 'node:fs';
import type { FileChange, ToolResult } from '@cra2/protocol';
import { atomicWriteBytes, sha256Hex } from '../util/fs.js';
import type { Workspace } from '../workspace/workspace.js';
import { detectUnsupported, MAX_FILE_BYTES } from './binary.js';
import { summarizeDiff } from './diff.js';
import { canEncodeText, decodeBuffer, encodeText } from './encoding.js';
import { convertEol, splitLines } from './eol.js';
import {
  findAllOccurrences,
  findClosestLines,
  findNormalizedMatches,
  findOccurrenceStartsIncludingOverlapping,
  lineNumberAtOffset,
  selectNonOverlappingMatches,
} from './normalize.js';
import { checkStale, type FileMutationDeps } from './write-file.js';

export interface EditFileArgs {
  path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
  purpose?: string;
}

function errorResult(message: string): ToolResult {
  return { ok: false, content: `错误：${message}` };
}

function buildZeroMatchDiagnostic(text: string, oldString: string, newString: string): string {
  const parts: string[] = ['未找到 old_string 的匹配（精确匹配与保守归一化整行匹配均为 0 处）。'];
  if (newString !== '' && text.includes(newString)) {
    parts.push('提示：new_string 已存在于文件中，可能已经应用过该修改。');
  }
  if (text.includes(oldString)) {
    parts.push('提示：old_string 仍存在于文件中，但未通过归一化整行匹配（可能未对齐整行边界）。');
  }
  const closest = findClosestLines(text, oldString, 3);
  if (closest.length > 0) {
    parts.push('最相似的行：');
    for (const item of closest) {
      const snippet = item.text.length > 120 ? `${item.text.slice(0, 120)}…` : item.text;
      parts.push(`  第 ${item.line} 行（相似度 ${(item.similarity * 100).toFixed(0)}%）：${snippet}`);
    }
  }
  const lines = splitLines(text);
  if (lines.length > 0) {
    parts.push('文件前 20 行：');
    lines.slice(0, 20).forEach((line, index) => {
      const snippet = line.length > 120 ? `${line.slice(0, 120)}…` : line;
      parts.push(`  ${String(index + 1).padStart(4, ' ')} | ${snippet}`);
    });
  }
  parts.push('未修改任何文件。');
  return parts.join('\n');
}

/**
 * Content-anchored replacement with the v1 conservative normalization contract
 * (Design §6.5): exact match first, then whole-line normalized matching with
 * explicit offset mapping; never auto-picks a fuzzy match.
 */
export function editFile(workspace: Workspace, args: EditFileArgs, deps: FileMutationDeps = {}): ToolResult {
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
    return errorResult(`路径是目录，不是文件：${args.path}`);
  }
  if (args.old_string === '') {
    return errorResult('old_string 不能为空。');
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(resolved.absolutePath);
  } catch (error) {
    return errorResult(`读取文件失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (bytes.length > MAX_FILE_BYTES) {
    return errorResult(`文件过大（${bytes.length} 字节，上限 10 MiB），拒绝编辑。`);
  }
  const unsupported = detectUnsupported(bytes);
  if (unsupported !== undefined) {
    return errorResult(unsupported.message);
  }
  const decodedResult = decodeBuffer(bytes, { allowLossy: false });
  if (!decodedResult.ok) {
    return errorResult(`文件包含无效字节序列，无法编辑：${decodedResult.reason}`);
  }
  const decoded = decodedResult.decoded;
  const sessionId = deps.sessionId ?? 'default';
  const displayPath = resolved.relativePath || args.path;
  const stat = statSync(resolved.absolutePath);
  const stale = checkStale(deps.tracker, sessionId, resolved.absolutePath, bytes, stat.mtimeMs, stat.size);
  if (stale !== undefined) {
    return errorResult(stale);
  }

  const text = decoded.text;
  const replaceAll = args.replace_all === true;
  const replacement = convertEol(args.new_string, decoded.eol);
  let newText: string;
  let replacements = 0;
  let modeLabel: string;

  const exactPositions = findAllOccurrences(text, args.old_string);
  const overlappingExact = findOccurrenceStartsIncludingOverlapping(text, args.old_string);
  if (exactPositions.length > 0) {
    if (!replaceAll && overlappingExact.length > 1) {
      const lineNumbers = overlappingExact
        .map((position) => lineNumberAtOffset(text, position))
        .join(', ');
      return errorResult(
        `old_string 在文件中出现 ${overlappingExact.length} 次（行号：${lineNumbers}），不唯一。请提供更多上下文，或设置 replace_all:true。`,
      );
    }
    const selected = replaceAll ? exactPositions : exactPositions.slice(0, 1);
    let result = text;
    for (const position of [...selected].reverse()) {
      result =
        result.slice(0, position) +
        replacement +
        result.slice(position + args.old_string.length);
    }
    newText = result;
    replacements = selected.length;
    modeLabel = '精确匹配';
  } else {
    const normalized = findNormalizedMatches(text, args.old_string);
    if (normalized.matches.length === 0) {
      return errorResult(buildZeroMatchDiagnostic(text, args.old_string, args.new_string));
    }
    if (!replaceAll && normalized.matches.length > 1) {
      const lineNumbers = normalized.matches
        .map((match) => match.startLine + 1)
        .join(', ');
      return errorResult(
        `归一化匹配到 ${normalized.matches.length} 处（行号：${lineNumbers}），不唯一。请提供更多上下文，或设置 replace_all:true。`,
      );
    }
    const selected = replaceAll ? selectNonOverlappingMatches(normalized.matches) : normalized.matches.slice(0, 1);
    let result = text;
    for (const match of [...selected].reverse()) {
      result = result.slice(0, match.startOffset) + replacement + result.slice(match.endOffset);
    }
    newText = result;
    replacements = selected.length;
    const kinds = normalized.kinds.length > 0 ? normalized.kinds.join(', ') : 'none';
    modeLabel = `[matched with normalization: ${kinds}]`;
  }

  if (!canEncodeText(newText, decoded.encoding)) {
    return errorResult(`新内容无法用原编码 ${decoded.encoding} 表示，拒绝写入（不做有损转换）。`);
  }
  const newBytes = encodeText(newText, decoded.encoding, decoded.bom);
  if (newBytes.length > MAX_FILE_BYTES) {
    return errorResult(`编辑后文件过大（${newBytes.length} 字节，上限 10 MiB）。`);
  }

  const beforeHash = sha256Hex(bytes);
  const afterHash = sha256Hex(newBytes);
  let snapshotId: string | undefined;
  if (deps.snapshots !== undefined) {
    const snapshot = deps.snapshots.recordSnapshot({
      sessionId,
      ...(deps.runId !== undefined ? { runId: deps.runId } : {}),
      ...(deps.turnId !== undefined ? { turnId: deps.turnId } : {}),
      path: resolved.absolutePath,
      beforeBytes: bytes,
      afterBytes: newBytes,
      credential: resolved.credential,
    });
    snapshotId = snapshot.id;
  }
  try {
    atomicWriteBytes(resolved.absolutePath, newBytes);
  } catch (error) {
    return errorResult(`写入文件失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (deps.tracker !== undefined) {
    const nextStat = statSync(resolved.absolutePath);
    deps.tracker.record(sessionId, resolved.absolutePath, {
      mtimeMs: nextStat.mtimeMs,
      size: nextStat.size,
      hash: afterHash,
    });
  }

  const summary = summarizeDiff(displayPath, text, newText);
  const beforeLines = splitLines(text).length;
  const afterLines = splitLines(newText).length;
  const fileChange: FileChange = {
    path: displayPath,
    kind: 'update',
    diff: summary.diff,
    addedLines: summary.addedLines,
    removedLines: summary.removedLines,
    beforeHash,
    afterHash,
  };
  const snapshotNote = snapshotId !== undefined ? `；写前快照 ${snapshotId}` : '';
  const mixedEolNote = decoded.mixedEol ? `；原文件换行混用（主导 ${decoded.eol}）` : '';
  return {
    ok: true,
    content: `已编辑 ${displayPath}（替换 ${replacements} 处，${modeLabel}；行数 ${beforeLines} → ${afterLines}，字节 ${bytes.length} → ${newBytes.length}；+${summary.addedLines} -${summary.removedLines} 行${snapshotNote}${mixedEolNote}）`,
    metadata: { files: [fileChange] },
  };
}
