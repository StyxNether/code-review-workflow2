import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { FileChange, ToolResult } from '@cra2/protocol';
import type { PatchJournalEntry, PatchJournalStore } from '../storage/patch-journal.js';
import { writePatchJournalArtifact } from '../storage/patch-journal.js';
import { atomicWriteBytes, sha256Hex } from '../util/fs.js';
import { normalizeForCompare } from '../workspace/path-utils.js';
import type { Workspace } from '../workspace/workspace.js';
import { detectUnsupported, MAX_FILE_BYTES } from './binary.js';
import { summarizeDiff } from './diff.js';
import { canEncodeText, decodeBuffer, encodeText } from './encoding.js';
import { convertEol, detectEol, endsWithEol, EOL_STRINGS, splitLines } from './eol.js';
import { parsePatch, PatchParseError, type PatchHunk, type PatchOperation } from './patch-parser.js';
import { checkStale, type FileMutationDeps } from './write-file.js';

export const MAX_PATCH_BYTES = 1024 * 1024;
export const MAX_PATCH_FILES = 20;

export interface ApplyPatchHooks {
  /** Test hook invoked before each file write; throwing simulates an I/O failure. */
  beforeWrite?: (absolutePath: string, kind: PatchOperation['kind']) => void;
}

export interface ApplyPatchDeps extends FileMutationDeps {
  dataDir: string;
  patchJournals: PatchJournalStore;
  hooks?: ApplyPatchHooks;
}

export interface ApplyPatchArgs {
  patch: string;
  purpose?: string;
}

interface PlannedOperation {
  op: PatchOperation;
  /** Target path (for move: the destination). */
  targetAbs: string;
  /** Source path for move operations. */
  sourceAbs?: string;
  displayPath: string;
  sourceDisplayPath?: string;
  beforeBytes: Buffer | null;
  beforeExists: boolean;
  afterBytes: Buffer | null;
  beforeText: string;
  afterText: string;
  fileChange: FileChange;
}

function errorResult(message: string, metadata?: Record<string, unknown>): ToolResult {
  return {
    ok: false,
    content: `错误：${message}`,
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

interface HunkApplyResult {
  ok: boolean;
  text?: string;
  error?: string;
}

function applyHunksToText(text: string, hunks: readonly PatchHunk[], displayPath: string): HunkApplyResult {
  const eolInfo = detectEol(text);
  const eol = eolInfo.eol;
  const lines = splitLines(text);
  let cursor = 0;

  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
    const hunk = hunks[hunkIndex];
    if (hunk === undefined) {
      continue;
    }
    const oldLines = hunk.lines.filter((line) => line.type !== 'add').map((line) => line.text);
    const newLines = hunk.lines.filter((line) => line.type !== 'remove').map((line) => line.text);
    let searchStart = cursor;
    let anchorIndex: number | undefined;
    if (hunk.anchor !== undefined) {
      anchorIndex = -1;
      // Prefer an exact line match; only fall back to substring containment.
      for (let index = cursor; index < lines.length; index += 1) {
        if (lines[index] === hunk.anchor) {
          anchorIndex = index;
          break;
        }
      }
      if (anchorIndex === -1) {
        for (let index = cursor; index < lines.length; index += 1) {
          if ((lines[index] ?? '').includes(hunk.anchor)) {
            anchorIndex = index;
            break;
          }
        }
      }
      if (anchorIndex === -1) {
        return {
          ok: false,
          error: `第 ${hunkIndex + 1} 个 hunk 的 @@ 上下文 "${hunk.anchor}" 未找到（文件：${displayPath}）`,
        };
      }
      searchStart = anchorIndex;
    }
    if (oldLines.length === 0) {
      if (anchorIndex === undefined && !hunk.endOfFile) {
        return {
          ok: false,
          error: `第 ${hunkIndex + 1} 个 hunk 是纯新增但缺少定位：需要 @@ 上下文锚点或 *** End of File（文件：${displayPath}）`,
        };
      }
      const insertAt = anchorIndex !== undefined ? anchorIndex + 1 : lines.length;
      lines.splice(insertAt, 0, ...newLines);
      cursor = insertAt + newLines.length;
      continue;
    }
    const matches: number[] = [];
    for (let position = searchStart; position + oldLines.length <= lines.length; position += 1) {
      let equal = true;
      for (let offset = 0; offset < oldLines.length; offset += 1) {
        if (lines[position + offset] !== oldLines[offset]) {
          equal = false;
          break;
        }
      }
      if (!equal) {
        continue;
      }
      if (hunk.endOfFile && position + oldLines.length !== lines.length) {
        continue;
      }
      matches.push(position);
    }
    if (matches.length === 0) {
      return {
        ok: false,
        error: `第 ${hunkIndex + 1} 个 hunk 未找到匹配的上下文（文件：${displayPath}）`,
      };
    }
    if (matches.length > 1) {
      const lineNumbers = matches.map((position) => position + 1).join(', ');
      return {
        ok: false,
        error: `第 ${hunkIndex + 1} 个 hunk 匹配到 ${matches.length} 处（行号：${lineNumbers}），不唯一；请提供更多上下文`,
      };
    }
    const position = matches[0] ?? 0;
    lines.splice(position, oldLines.length, ...newLines);
    cursor = position + newLines.length;
  }

  let result = lines.join(EOL_STRINGS[eol]);
  const hadTrailing = text === '' ? true : endsWithEol(text);
  if (hadTrailing && lines.length > 0) {
    result += EOL_STRINGS[eol];
  }
  return { ok: true, text: result };
}

function writeFallbackBackup(dataDir: string, journalId: string, index: number, bytes: Buffer): string {
  const dir = path.join(dataDir, 'artifacts', 'patch-journals');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const backupPath = path.join(dir, `${journalId}-${index}.bak`);
  writeFileSync(backupPath, bytes);
  return backupPath;
}

function rollbackPlanned(planned: PlannedOperation, entry: PatchJournalEntry): void {
  if (entry.kind === 'add') {
    if (existsSync(planned.targetAbs)) {
      unlinkSync(planned.targetAbs);
    }
    return;
  }
  if (entry.kind === 'move') {
    if (entry.backupPath === undefined || !existsSync(entry.backupPath)) {
      throw new Error(`缺少写前快照备份：${entry.backupPath ?? '(无)'}`);
    }
    atomicWriteBytes(planned.sourceAbs ?? planned.targetAbs, readFileSync(entry.backupPath));
    if (existsSync(planned.targetAbs)) {
      unlinkSync(planned.targetAbs);
    }
    return;
  }
  if (entry.backupPath === undefined || !existsSync(entry.backupPath)) {
    throw new Error(`缺少写前快照备份：${entry.backupPath ?? '(无)'}`);
  }
  atomicWriteBytes(planned.targetAbs, readFileSync(entry.backupPath));
}

/**
 * Applies a multi-file patch: full in-memory pre-validation (all-or-nothing),
 * then journaled per-file atomic writes with best-effort rollback on failure
 * (Design §6.4).
 */
export function applyPatch(workspace: Workspace, args: ApplyPatchArgs, deps: ApplyPatchDeps): ToolResult {
  if (Buffer.byteLength(args.patch, 'utf8') > MAX_PATCH_BYTES) {
    return errorResult(`补丁文本过大（上限 ${MAX_PATCH_BYTES} 字节 / 1 MiB）。`);
  }
  let operations: PatchOperation[];
  try {
    operations = parsePatch(args.patch).operations;
  } catch (error) {
    if (error instanceof PatchParseError) {
      return errorResult(`补丁解析失败：${error.message}`);
    }
    return errorResult(`补丁解析失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (operations.length === 0) {
    return errorResult('补丁不包含任何文件操作。');
  }
  if (operations.length > MAX_PATCH_FILES) {
    return errorResult(`补丁涉及文件过多（${operations.length} 个，上限 ${MAX_PATCH_FILES} 个）。`);
  }

  const sessionId = deps.sessionId ?? 'default';
  const planned: PlannedOperation[] = [];
  const seenTargets = new Set<string>();

  for (const op of operations) {
    const resolved = workspace.resolve(op.path);
    if (resolved.denied) {
      return errorResult(resolved.denyReason ?? '禁止访问该路径');
    }
    if (!resolved.insideWorkspace) {
      return errorResult(`路径超出工作区范围：${op.path}`);
    }
    if (resolved.credential) {
      return errorResult(`凭证类路径禁止通过 apply_patch 修改：${op.path}`);
    }
    const targetKey = normalizeForCompare(resolved.realPath || resolved.absolutePath, workspace.platform);
    if (seenTargets.has(targetKey)) {
      return errorResult(`补丁重复涉及同一路径：${op.path}`);
    }
    seenTargets.add(targetKey);
    if (seenTargets.size > MAX_PATCH_FILES) {
      return errorResult(`补丁涉及文件过多（超过上限 ${MAX_PATCH_FILES} 个）。`);
    }
    const displayPath = resolved.relativePath || op.path;

    if (op.kind === 'add') {
      if (resolved.exists) {
        return errorResult(`Add File 目标已存在：${op.path}`);
      }
      const text = convertEol(op.content, 'lf');
      const bytes = Buffer.from(text, 'utf8');
      if (bytes.length > MAX_FILE_BYTES) {
        return errorResult(`Add File 结果过大（${bytes.length} 字节，上限 10 MiB）：${op.path}`);
      }
      const summary = summarizeDiff(displayPath, '', text);
      planned.push({
        op,
        targetAbs: resolved.absolutePath,
        displayPath,
        beforeBytes: null,
        beforeExists: false,
        afterBytes: bytes,
        beforeText: '',
        afterText: text,
        fileChange: {
          path: displayPath,
          kind: 'create',
          diff: summary.diff,
          addedLines: summary.addedLines,
          removedLines: summary.removedLines,
          afterHash: sha256Hex(bytes),
        },
      });
      continue;
    }

    if (op.kind === 'delete') {
      if (!resolved.exists) {
        return errorResult(`Delete File 目标不存在：${op.path}`);
      }
      if (resolved.isDirectory) {
        return errorResult(`Delete File 目标是目录：${op.path}`);
      }
      const stat = statSync(resolved.absolutePath);
      if (stat.size > MAX_FILE_BYTES) {
        return errorResult(`Delete File 目标过大（${stat.size} 字节，上限 10 MiB）：${op.path}`);
      }
      const beforeBytes = readFileSync(resolved.absolutePath);
      if (beforeBytes.length > MAX_FILE_BYTES) {
        return errorResult(
          `Delete File 目标过大（${beforeBytes.length} 字节，上限 10 MiB）：${op.path}`,
        );
      }
      // Delete performs no text decoding, so binary/PDF/image files may be
      // deleted, but stale detection and the same size gate as Update apply.
      const stale = checkStale(
        deps.tracker,
        sessionId,
        resolved.absolutePath,
        beforeBytes,
        stat.mtimeMs,
        stat.size,
      );
      if (stale !== undefined) {
        return errorResult(`${stale}：${op.path}`);
      }
      planned.push({
        op,
        targetAbs: resolved.absolutePath,
        displayPath,
        beforeBytes,
        beforeExists: true,
        afterBytes: null,
        beforeText: '',
        afterText: '',
        fileChange: {
          path: displayPath,
          kind: 'delete',
          beforeHash: sha256Hex(beforeBytes),
        },
      });
      continue;
    }

    // Update (optionally Move to).
    if (!resolved.exists) {
      return errorResult(`Update File 目标不存在：${op.path}`);
    }
    if (resolved.isDirectory) {
      return errorResult(`Update File 目标是目录：${op.path}`);
    }
    const beforeBytes = readFileSync(resolved.absolutePath);
    if (beforeBytes.length > MAX_FILE_BYTES) {
      return errorResult(`Update File 目标过大（${beforeBytes.length} 字节，上限 10 MiB）：${op.path}`);
    }
    const unsupported = detectUnsupported(beforeBytes);
    if (unsupported !== undefined) {
      return errorResult(`${unsupported.message}（文件：${op.path}）`);
    }
    const decodedResult = decodeBuffer(beforeBytes, { allowLossy: false });
    if (!decodedResult.ok) {
      return errorResult(`文件包含无效字节序列，无法编辑：${op.path}（${decodedResult.reason}）`);
    }
    const decoded = decodedResult.decoded;
    const stat = statSync(resolved.absolutePath);
    const stale = checkStale(deps.tracker, sessionId, resolved.absolutePath, beforeBytes, stat.mtimeMs, stat.size);
    if (stale !== undefined) {
      return errorResult(`${stale}：${op.path}`);
    }
    const applied = applyHunksToText(decoded.text, op.hunks, displayPath);
    if (!applied.ok || applied.text === undefined) {
      return errorResult(applied.error ?? `补丁无法应用到 ${op.path}`);
    }
    const afterText = applied.text;
    if (!canEncodeText(afterText, decoded.encoding)) {
      return errorResult(`补丁结果无法用原编码 ${decoded.encoding} 表示，拒绝写入：${op.path}`);
    }
    const afterBytes = encodeText(afterText, decoded.encoding, decoded.bom);
    if (afterBytes.length > MAX_FILE_BYTES) {
      return errorResult(`补丁结果过大（${afterBytes.length} 字节，上限 10 MiB）：${op.path}`);
    }

    let moveTargetAbs: string | undefined;
    let moveDisplayPath: string | undefined;
    if (op.moveTo !== undefined) {
      const moveResolved = workspace.resolve(op.moveTo);
      if (moveResolved.denied) {
        return errorResult(moveResolved.denyReason ?? '禁止访问该路径');
      }
      if (!moveResolved.insideWorkspace) {
        return errorResult(`Move to 路径超出工作区范围：${op.moveTo}`);
      }
      if (moveResolved.credential) {
        return errorResult(`凭证类路径禁止通过 apply_patch 修改：${op.moveTo}`);
      }
      if (moveResolved.exists) {
        return errorResult(`Move to 目标已存在：${op.moveTo}`);
      }
      const moveKey = normalizeForCompare(moveResolved.realPath || moveResolved.absolutePath, workspace.platform);
      if (seenTargets.has(moveKey)) {
        return errorResult(`补丁重复涉及同一路径：${op.moveTo}`);
      }
      seenTargets.add(moveKey);
      if (seenTargets.size > MAX_PATCH_FILES) {
        return errorResult(`补丁涉及文件过多（超过上限 ${MAX_PATCH_FILES} 个）。`);
      }
      moveTargetAbs = moveResolved.absolutePath;
      moveDisplayPath = moveResolved.relativePath || op.moveTo;
    }

    const summary = summarizeDiff(displayPath, decoded.text, afterText);
    const beforeHash = sha256Hex(beforeBytes);
    const afterHash = sha256Hex(afterBytes);
    planned.push({
      op,
      targetAbs: moveTargetAbs ?? resolved.absolutePath,
      ...(moveTargetAbs !== undefined ? { sourceAbs: resolved.absolutePath } : {}),
      displayPath: moveDisplayPath ?? displayPath,
      ...(moveDisplayPath !== undefined ? { sourceDisplayPath: displayPath } : {}),
      beforeBytes,
      beforeExists: true,
      afterBytes,
      beforeText: decoded.text,
      afterText,
      fileChange: {
        path: moveDisplayPath ?? displayPath,
        kind: moveTargetAbs !== undefined ? 'move' : 'update',
        ...(moveTargetAbs !== undefined ? { fromPath: displayPath } : {}),
        diff: summary.diff,
        addedLines: summary.addedLines,
        removedLines: summary.removedLines,
        beforeHash,
        afterHash,
      },
    });
  }

  // Commit phase: snapshots + journal, then sequential atomic writes.
  const journal = deps.patchJournals.create({
    sessionId,
    ...(deps.runId !== undefined ? { runId: deps.runId } : {}),
    ...(deps.turnId !== undefined ? { turnId: deps.turnId } : {}),
    entries: [],
  });
  const entries: PatchJournalEntry[] = [];
  for (let index = 0; index < planned.length; index += 1) {
    const item = planned[index];
    if (item === undefined) {
      continue;
    }
    let backupPath: string | undefined;
    let beforeHash: string | undefined;
    if (item.beforeBytes !== null) {
      beforeHash = sha256Hex(item.beforeBytes);
      if (deps.snapshots !== undefined) {
        const snapshot = deps.snapshots.recordSnapshot({
          sessionId,
          ...(deps.runId !== undefined ? { runId: deps.runId } : {}),
          ...(deps.turnId !== undefined ? { turnId: deps.turnId } : {}),
          path: item.op.kind === 'update' && item.sourceAbs !== undefined ? item.sourceAbs : item.targetAbs,
          beforeBytes: item.beforeBytes,
          afterBytes: item.afterBytes,
        });
        backupPath = snapshot.backupPath;
      }
      if (backupPath === undefined) {
        backupPath = writeFallbackBackup(deps.dataDir, journal.id, index, item.beforeBytes);
      }
    } else if (deps.snapshots !== undefined) {
      deps.snapshots.recordSnapshot({
        sessionId,
        ...(deps.runId !== undefined ? { runId: deps.runId } : {}),
        ...(deps.turnId !== undefined ? { turnId: deps.turnId } : {}),
        path: item.targetAbs,
        beforeBytes: null,
        afterBytes: item.afterBytes,
      });
    }
    if (item.op.kind === 'update' && item.sourceAbs !== undefined && deps.snapshots !== undefined) {
      // Moving also creates a new path; snapshot it as non-existent for turn rollback.
      deps.snapshots.recordSnapshot({
        sessionId,
        ...(deps.runId !== undefined ? { runId: deps.runId } : {}),
        ...(deps.turnId !== undefined ? { turnId: deps.turnId } : {}),
        path: item.targetAbs,
        beforeBytes: null,
        afterBytes: item.afterBytes,
      });
    }
    const entry: PatchJournalEntry = {
      path: item.op.kind === 'update' && item.sourceAbs !== undefined ? item.sourceAbs : item.targetAbs,
      kind: item.op.kind === 'add' ? 'add' : item.op.kind === 'delete' ? 'delete' : item.sourceAbs !== undefined ? 'move' : 'update',
      ...(item.sourceAbs !== undefined ? { fromPath: item.targetAbs } : {}),
      status: 'pending',
      beforeExists: item.beforeExists,
      ...(beforeHash !== undefined ? { beforeHash } : {}),
      ...(item.afterBytes !== null ? { afterHash: sha256Hex(item.afterBytes) } : {}),
      ...(backupPath !== undefined ? { backupPath } : {}),
    };
    entries.push(entry);
  }
  let journalRecord = deps.patchJournals.update(journal.id, { entries });
  const journalPath = writePatchJournalArtifact(deps.dataDir, journalRecord);
  journalRecord = deps.patchJournals.update(journal.id, { journalPath });

  const committed: string[] = [];
  const rolledBack: string[] = [];
  const failed: { path: string; error: string }[] = [];
  let failure: { index: number; error: string } | undefined;

  for (let index = 0; index < planned.length; index += 1) {
    const item = planned[index];
    const entry = entries[index];
    if (item === undefined || entry === undefined) {
      continue;
    }
    try {
      deps.hooks?.beforeWrite?.(item.targetAbs, item.op.kind);
      if (item.op.kind === 'add') {
        if (item.afterBytes === null) {
          throw new Error('缺少写入内容');
        }
        atomicWriteBytes(item.targetAbs, item.afterBytes);
      } else if (item.op.kind === 'delete') {
        if (existsSync(item.targetAbs)) {
          unlinkSync(item.targetAbs);
        }
      } else if (item.sourceAbs !== undefined) {
        if (item.afterBytes === null) {
          throw new Error('缺少移动操作内容');
        }
        atomicWriteBytes(item.targetAbs, item.afterBytes);
        if (existsSync(item.sourceAbs)) {
          unlinkSync(item.sourceAbs);
        }
      } else {
        if (item.afterBytes === null) {
          throw new Error('缺少写入内容');
        }
        atomicWriteBytes(item.targetAbs, item.afterBytes);
      }
      entry.status = 'committed';
      committed.push(item.displayPath);
      journalRecord = deps.patchJournals.update(journal.id, { entries });
      writePatchJournalArtifact(deps.dataDir, journalRecord);
      if (deps.tracker !== undefined) {
        if (item.afterBytes !== null) {
          const stat = statSync(item.targetAbs);
          deps.tracker.record(sessionId, item.targetAbs, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            hash: sha256Hex(item.afterBytes),
          });
        }
        if (item.sourceAbs !== undefined) {
          deps.tracker.forget(sessionId, item.sourceAbs);
        }
        if (item.op.kind === 'delete') {
          deps.tracker.forget(sessionId, item.targetAbs);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      entry.status = 'failed';
      entry.error = message;
      failure = { index, error: message };
      break;
    }
  }

  if (failure !== undefined) {
    // Roll back every entry that may have been touched, including the failing
    // one (a move can write the destination before unlink fails).
    for (let index = failure.index; index >= 0; index -= 1) {
      const item = planned[index];
      const entry = entries[index];
      if (item === undefined || entry === undefined) {
        continue;
      }
      if (entry.status !== 'committed' && entry.status !== 'failed') {
        continue;
      }
      try {
        rollbackPlanned(item, entry);
        entry.status = 'rolled_back';
        delete entry.error;
        if (!rolledBack.includes(item.displayPath)) {
          rolledBack.push(item.displayPath);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        entry.status = 'failed';
        entry.error = message;
        failed.push({ path: item.displayPath, error: message });
      }
    }
    const failedItem = planned[failure.index];
    const failedPath = failedItem?.displayPath ?? entries[failure.index]?.path ?? 'unknown';
    if (!failed.some((item) => item.path === failedPath)) {
      failed.push({ path: failedPath, error: failure.error });
    }
    const hasFailedEntry = entries.some((entry) => entry.status === 'failed');
    const status = hasFailedEntry ? 'failed' : 'rolled_back';
    const finishedAt = (deps.clock ?? (() => new Date()))().toISOString();
    journalRecord = deps.patchJournals.update(journal.id, {
      status,
      entries,
      finishedAt,
    });
    writePatchJournalArtifact(deps.dataDir, journalRecord);
    const finalCommitted = entries
      .map((entry, index) => (entry.status === 'committed' ? (planned[index]?.displayPath ?? entry.path) : undefined))
      .filter((value): value is string => value !== undefined);
    return errorResult(
      `apply_patch 提交失败：${failure.error}。已提交 ${finalCommitted.length} 个文件，已回滚 ${rolledBack.length} 个，失败 ${failed.length} 个。恢复日志：${journalPath}`,
      {
        patchJournal: {
          id: journal.id,
          status,
          committed: finalCommitted,
          rolledBack,
          failed,
          journalPath,
        },
      },
    );
  }

  journalRecord = deps.patchJournals.update(journal.id, {
    status: 'committed',
    entries,
    finishedAt: (deps.clock ?? (() => new Date()))().toISOString(),
  });
  writePatchJournalArtifact(deps.dataDir, journalRecord);
  return {
    ok: true,
    content: `已应用补丁：${planned.length} 个文件（${planned.map((item) => item.displayPath).join(', ')}）；恢复日志：${journalPath}`,
    metadata: {
      files: planned.map((item) => item.fileChange),
      patchJournal: {
        id: journal.id,
        status: 'committed',
        committed,
        rolledBack: [],
        failed: [],
        journalPath,
      },
    },
  };
}
