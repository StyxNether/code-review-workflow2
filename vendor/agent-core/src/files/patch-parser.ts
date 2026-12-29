export type PatchHunkLineType = 'context' | 'remove' | 'add';

export interface PatchHunkLine {
  type: PatchHunkLineType;
  text: string;
}

export interface PatchHunk {
  /** Optional `@@ <context>` anchor text. */
  anchor?: string;
  lines: PatchHunkLine[];
  /** `*** End of File` marker: hunk must match at the end of the file. */
  endOfFile: boolean;
}

export type PatchOperation =
  | { kind: 'add'; path: string; content: string }
  | { kind: 'delete'; path: string }
  | { kind: 'update'; path: string; moveTo?: string; hunks: PatchHunk[] };

export interface ParsedPatch {
  operations: PatchOperation[];
}

/** Raised when a patch text violates the Codex-style patch grammar. */
export class PatchParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PatchParseError';
  }
}

// Only unambiguous git-patch markers are rejected globally; `--- `/`+++ `
// are legitimate hunk content lines (remove/add) inside Codex patches.
const GIT_HEADER_PATTERNS: readonly RegExp[] = [
  /^diff --git /,
  /^index [0-9a-f]+\.\./,
  /^Binary files /,
];

function parseHeaderPath(line: string, prefix: string): string {
  const value = line.slice(prefix.length).trim();
  if (value === '') {
    throw new PatchParseError(`补丁头缺少路径：${line}`);
  }
  return value;
}

/**
 * Parses a Codex-style patch (`*** Begin Patch` ... `*** End Patch`) with
 * Add/Update/Delete/Move operations, `@@` context anchors and `*** End of File`.
 * Git diff headers and binary patches are rejected.
 */
export function parsePatch(patchText: string): ParsedPatch {
  const rawLines = patchText.split(/\r\n|\r|\n/);
  let begin = 0;
  while (begin < rawLines.length && (rawLines[begin] ?? '').trim() === '') {
    begin += 1;
  }
  let end = rawLines.length - 1;
  while (end >= begin && (rawLines[end] ?? '').trim() === '') {
    end -= 1;
  }
  if (begin > end) {
    throw new PatchParseError('补丁为空：缺少 *** Begin Patch / *** End Patch');
  }
  if ((rawLines[begin] ?? '').trim() !== '*** Begin Patch') {
    throw new PatchParseError('补丁必须以 *** Begin Patch 开头');
  }
  if ((rawLines[end] ?? '').trim() !== '*** End Patch') {
    throw new PatchParseError('补丁必须以 *** End Patch 结尾');
  }
  for (let index = begin + 1; index < end; index += 1) {
    const line = rawLines[index] ?? '';
    if (GIT_HEADER_PATTERNS.some((pattern) => pattern.test(line))) {
      throw new PatchParseError(`不支持 git diff 格式的补丁头：${line}`);
    }
  }

  const operations: PatchOperation[] = [];
  let index = begin + 1;
  while (index < end) {
    const line = rawLines[index] ?? '';
    if (line.trim() === '') {
      index += 1;
      continue;
    }
    if (line.startsWith('*** Add File: ')) {
      const filePath = parseHeaderPath(line, '*** Add File: ');
      index += 1;
      const contentLines: string[] = [];
      while (index < end && !(rawLines[index] ?? '').startsWith('*** ')) {
        const bodyLine = rawLines[index] ?? '';
        if (!bodyLine.startsWith('+')) {
          throw new PatchParseError(`Add File 的内容行必须以 + 开头：${bodyLine}`);
        }
        contentLines.push(bodyLine.slice(1));
        index += 1;
      }
      const content = contentLines.length > 0 ? `${contentLines.join('\n')}\n` : '';
      operations.push({ kind: 'add', path: filePath, content });
      continue;
    }
    if (line.startsWith('*** Delete File: ')) {
      const filePath = parseHeaderPath(line, '*** Delete File: ');
      operations.push({ kind: 'delete', path: filePath });
      index += 1;
      continue;
    }
    if (line.startsWith('*** Update File: ')) {
      const filePath = parseHeaderPath(line, '*** Update File: ');
      index += 1;
      let moveTo: string | undefined;
      if (index < end && (rawLines[index] ?? '').startsWith('*** Move to: ')) {
        moveTo = parseHeaderPath(rawLines[index] ?? '', '*** Move to: ');
        index += 1;
      }
      const hunks: PatchHunk[] = [];
      let current: PatchHunk | undefined;
      while (index < end) {
        const hunkLine = rawLines[index] ?? '';
        if (hunkLine.startsWith('*** End of File')) {
          if (current === undefined) {
            throw new PatchParseError('*** End of File 必须位于 hunk 内');
          }
          current.endOfFile = true;
          index += 1;
          continue;
        }
        if (hunkLine.startsWith('*** ')) {
          break;
        }
        if (hunkLine.startsWith('@@')) {
          const anchor = hunkLine.slice(2).trim();
          current = {
            ...(anchor !== '' ? { anchor } : {}),
            lines: [],
            endOfFile: false,
          };
          hunks.push(current);
          index += 1;
          continue;
        }
        if (hunkLine === '') {
          // Blank separator lines between hunks are ignored; a blank context
          // line inside a hunk is normally written as a single space.
          index += 1;
          continue;
        }
        const prefix = hunkLine[0];
        if (prefix === ' ' || prefix === '-' || prefix === '+') {
          if (current === undefined) {
            current = { lines: [], endOfFile: false };
            hunks.push(current);
          }
          const type: PatchHunkLineType = prefix === ' ' ? 'context' : prefix === '-' ? 'remove' : 'add';
          current.lines.push({ type, text: hunkLine.slice(1) });
          index += 1;
          continue;
        }
        throw new PatchParseError(`Update File 中出现无法识别的行：${hunkLine}`);
      }
      if (hunks.length === 0) {
        throw new PatchParseError(`Update File ${filePath} 缺少 hunk（@@ 或上下文行）`);
      }
      for (const hunk of hunks) {
        if (hunk.lines.length === 0) {
          throw new PatchParseError(`Update File ${filePath} 存在空 hunk`);
        }
      }
      operations.push({
        kind: 'update',
        path: filePath,
        ...(moveTo !== undefined ? { moveTo } : {}),
        hunks,
      });
      continue;
    }
    throw new PatchParseError(`无法识别的补丁行：${line}`);
  }
  return { operations };
}
