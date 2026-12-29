import { readFileSync, statSync } from 'node:fs';
import type { FileChange, ToolResult } from '@cra2/protocol';
import type { SnapshotStore } from '../storage/snapshot-store.js';
import { atomicWriteBytes, sha256Hex } from '../util/fs.js';
import type { Workspace } from '../workspace/workspace.js';
import { detectUnsupported, MAX_FILE_BYTES } from './binary.js';
import { summarizeDiff } from './diff.js';
import { canEncodeText, decodeBuffer, encodeText } from './encoding.js';
import { applyTrailingNewlinePolicy, convertEol, detectEol, endsWithEol, splitLines } from './eol.js';
import type { ReadTracker } from './read-tracker.js';

export interface FileMutationDeps {
  sessionId?: string;
  runId?: string;
  turnId?: string;
  tracker?: ReadTracker;
  snapshots?: SnapshotStore;
  /** Injected clock for journal timestamps (default system clock). */
  clock?: () => Date;
}

export interface WriteFileArgs {
  path: string;
  content: string;
  overwrite?: boolean;
  purpose?: string;
}

function errorResult(message: string): ToolResult {
  return { ok: false, content: `错误：${message}` };
}

/** Returns a stale-file error message when the tracked read no longer matches. */
export function checkStale(
  tracker: ReadTracker | undefined,
  sessionId: string,
  absolutePath: string,
  bytes: Buffer,
  mtimeMs: number,
  size: number,
): string | undefined {
  if (tracker === undefined) {
    return undefined;
  }
  const check = tracker.checkFresh(sessionId, absolutePath, {
    mtimeMs,
    size,
    hash: sha256Hex(bytes),
  });
  if (check.tracked && !check.fresh) {
    return check.reason ?? '文件在读取后已被修改，请重新读取';
  }
  return undefined;
}

/**
 * Creates or overwrites a file atomically, preserving the existing file's
 * encoding, BOM, EOL style and trailing-newline state (Design §6.3 / §6.4).
 */
export function writeFile(workspace: Workspace, args: WriteFileArgs, deps: FileMutationDeps = {}): ToolResult {
  const resolved = workspace.resolve(args.path);
  if (resolved.denied) {
    return errorResult(resolved.denyReason ?? '禁止访问该路径');
  }
  if (!resolved.insideWorkspace) {
    return errorResult(`路径超出工作区范围：${args.path}`);
  }
  if (resolved.isDirectory) {
    return errorResult(`路径是目录，不能写入文件：${args.path}`);
  }
  const sessionId = deps.sessionId ?? 'default';
  const displayPath = resolved.relativePath || args.path;
  const overwrite = args.overwrite === true;

  let beforeBytes: Buffer | null = null;
  let beforeText = '';
  let newText: string;
  let newBytes: Buffer;
  let kind: 'create' | 'update';

  if (resolved.exists) {
    try {
      beforeBytes = readFileSync(resolved.absolutePath);
    } catch (error) {
      return errorResult(`读取现有文件失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (beforeBytes.length > MAX_FILE_BYTES) {
      return errorResult(`现有文件过大（${beforeBytes.length} 字节，上限 10 MiB），拒绝覆盖。`);
    }
    const unsupported = detectUnsupported(beforeBytes);
    if (unsupported !== undefined) {
      return errorResult(`现有文件${unsupported.message}`);
    }
    const decodedResult = decodeBuffer(beforeBytes, { allowLossy: false });
    if (!decodedResult.ok) {
      return errorResult(`现有文件无法解码，拒绝覆盖：${decodedResult.reason}`);
    }
    const decoded = decodedResult.decoded;
    beforeText = decoded.text;
    const stat = statSync(resolved.absolutePath);
    const stale = checkStale(deps.tracker, sessionId, resolved.absolutePath, beforeBytes, stat.mtimeMs, stat.size);
    if (stale !== undefined) {
      return errorResult(stale);
    }
    if (!overwrite) {
      const record = deps.tracker?.get(sessionId, resolved.absolutePath);
      if (record === undefined) {
        return errorResult(
          `文件已存在：${displayPath}。请先使用 read_file 读取，或显式设置 overwrite:true 覆盖。`,
        );
      }
    }
    const converted = convertEol(args.content, decoded.eol);
    newText = applyTrailingNewlinePolicy(converted, endsWithEol(decoded.text), decoded.eol);
    if (!canEncodeText(newText, decoded.encoding)) {
      return errorResult(`新内容无法用原编码 ${decoded.encoding} 表示，拒绝写入（不做有损转换）。`);
    }
    newBytes = encodeText(newText, decoded.encoding, decoded.bom);
    if (newBytes.length > MAX_FILE_BYTES) {
      return errorResult(`写入内容过大（${newBytes.length} 字节，上限 10 MiB）。`);
    }
    kind = 'update';
  } else {
    newText = convertEol(args.content, 'lf');
    newBytes = Buffer.from(newText, 'utf8');
    if (newBytes.length > MAX_FILE_BYTES) {
      return errorResult(`写入内容过大（${newBytes.length} 字节，上限 10 MiB）。`);
    }
    kind = 'create';
  }

  const beforeHash = beforeBytes === null ? undefined : sha256Hex(beforeBytes);
  const afterHash = sha256Hex(newBytes);
  let snapshotId: string | undefined;
  if (deps.snapshots !== undefined) {
    const snapshot = deps.snapshots.recordSnapshot({
      sessionId,
      ...(deps.runId !== undefined ? { runId: deps.runId } : {}),
      ...(deps.turnId !== undefined ? { turnId: deps.turnId } : {}),
      path: resolved.absolutePath,
      beforeBytes,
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
    const stat = statSync(resolved.absolutePath);
    deps.tracker.record(sessionId, resolved.absolutePath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      hash: afterHash,
    });
  }

  const summary = summarizeDiff(displayPath, beforeText, newText);
  const lineCount = splitLines(newText).length;
  const fileChange: FileChange = {
    path: displayPath,
    kind,
    diff: summary.diff,
    addedLines: summary.addedLines,
    removedLines: summary.removedLines,
    ...(beforeHash !== undefined ? { beforeHash } : {}),
    afterHash,
  };
  const action = kind === 'create' ? '新建' : '覆盖';
  const snapshotNote = snapshotId !== undefined ? `；写前快照 ${snapshotId}` : '';
  const mixedEolNote = kind === 'update' && beforeText !== '' && detectEol(beforeText).mixed ? `；原文件换行混用（主导 ${detectEol(beforeText).eol}）` : '';
  return {
    ok: true,
    content: `已写入 ${displayPath}（${action}，${lineCount} 行，${newBytes.length} 字节；+${summary.addedLines} -${summary.removedLines} 行${snapshotNote}${mixedEolNote}）`,
    metadata: { files: [fileChange] },
  };
}
