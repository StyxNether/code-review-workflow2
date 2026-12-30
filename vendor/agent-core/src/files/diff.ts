import { formatPatch, structuredPatch, type StructuredPatch } from 'diff';

export const MAX_DIFF_CHARS = 8000;
export const DEFAULT_DIFF_TIMEOUT_MS = 100;
const OMITTED_DIFF = '（变更内容过大或差异计算超时，已省略预览）';

export interface DiffSummary {
  diff: string;
  addedLines: number;
  removedLines: number;
}

export interface SummarizeDiffOptions {
  /** Diff computation budget; defaults to 100ms like approval previews. */
  timeoutMs?: number;
}

function countPatchChanges(patch: StructuredPatch): { addedLines: number; removedLines: number } {
  let addedLines = 0;
  let removedLines = 0;
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith('+')) {
        addedLines += 1;
      } else if (line.startsWith('-')) {
        removedLines += 1;
      }
    }
  }
  return { addedLines, removedLines };
}

function splitLinesForEstimate(text: string): string[] {
  if (text === '') {
    return [];
  }
  const lines = text.split('\n');
  if (text.endsWith('\n')) {
    lines.pop();
  }
  return lines;
}

/**
 * Linear prefix/suffix estimate used only when the diff algorithm times out,
 * so change metadata still carries sensible counts for huge edits.
 */
function estimateLineChanges(
  beforeText: string,
  afterText: string,
): { addedLines: number; removedLines: number } {
  const before = splitLinesForEstimate(beforeText);
  const after = splitLinesForEstimate(afterText);
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  const maxSuffix = Math.min(before.length - prefix, after.length - prefix);
  while (
    suffix < maxSuffix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const addedLines = after.length - prefix - suffix;
  const removedLines = before.length - prefix - suffix;
  if (addedLines === 0 && removedLines === 0 && beforeText !== afterText) {
    // The only difference is line termination (e.g. trailing newline added/removed).
    return { addedLines: 1, removedLines: 1 };
  }
  return { addedLines, removedLines };
}

/**
 * Builds a unified diff and line-change counts for FileChange metadata. Diff
 * computation is bounded by a timeout (default 100ms); on timeout it returns
 * an explicit omission marker instead of blocking the caller.
 */
export function summarizeDiff(
  displayPath: string,
  beforeText: string,
  afterText: string,
  options: SummarizeDiffOptions = {},
): DiffSummary {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DIFF_TIMEOUT_MS;
  const patch: StructuredPatch | undefined = structuredPatch(
    displayPath,
    displayPath,
    beforeText,
    afterText,
    '',
    '',
    {
      context: 3,
      timeout: timeoutMs,
    },
  );
  if (patch === undefined) {
    return { diff: OMITTED_DIFF, ...estimateLineChanges(beforeText, afterText) };
  }
  const { addedLines, removedLines } = countPatchChanges(patch);
  let diff = formatPatch(patch);
  if (diff.length > MAX_DIFF_CHARS) {
    diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n… [diff 过长，已截断，原长度 ${diff.length} 字符]`;
  }
  return { diff, addedLines, removedLines };
}
