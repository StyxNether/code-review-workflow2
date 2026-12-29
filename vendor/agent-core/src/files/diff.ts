import { createTwoFilesPatch, diffLines } from 'diff';

export const MAX_DIFF_CHARS = 8000;

export interface DiffSummary {
  diff: string;
  addedLines: number;
  removedLines: number;
}

/** Builds a unified diff and line-change counts for FileChange metadata. */
export function summarizeDiff(
  displayPath: string,
  beforeText: string,
  afterText: string,
): DiffSummary {
  let addedLines = 0;
  let removedLines = 0;
  for (const part of diffLines(beforeText, afterText)) {
    const count = part.count ?? part.value.split('\n').length - (part.value.endsWith('\n') ? 1 : 0);
    if (part.added) {
      addedLines += count;
    } else if (part.removed) {
      removedLines += count;
    }
  }
  let diff = createTwoFilesPatch(displayPath, displayPath, beforeText, afterText, '', '', {
    context: 3,
  });
  if (diff.length > MAX_DIFF_CHARS) {
    diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n… [diff 过长，已截断，原长度 ${diff.length} 字符]`;
  }
  return { diff, addedLines, removedLines };
}
