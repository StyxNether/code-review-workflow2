import { splitLines, splitLinesWithOffsets } from './eol.js';

export type NormalizationKind = 'quotes/dashes' | 'trailing-whitespace';

export interface NormalizedLine {
  raw: string;
  normalized: string;
  start: number;
  end: number;
  eol: string;
}

export interface NormalizedMatch {
  /** 0-based line indices in the original file. */
  startLine: number;
  endLine: number;
  startOffset: number;
  endOffset: number;
}

export interface NormalizedMatchResult {
  kinds: NormalizationKind[];
  matches: NormalizedMatch[];
}

const QUOTE_DASH_MAP: Record<string, string> = {
  '\u2018': "'", // ‘
  '\u2019': "'", // ’
  '\u201c': '"', // “
  '\u201d': '"', // ”
  '\u2013': '-', // –
  '\u2014': '-', // —
};

export interface LineNormalization {
  text: string;
  quotesDashes: boolean;
  trailingWhitespace: boolean;
}

/**
 * Conservative v1 normalization (Design §6.5): length-preserving curly
 * quote/dash replacement plus trailing space/tab rstrip. No NFKC, no case
 * folding, no other Unicode normalization.
 */
export function normalizeLine(line: string): LineNormalization {
  let quotesDashes = false;
  let mapped = '';
  for (const char of line) {
    const replacement = QUOTE_DASH_MAP[char];
    if (replacement !== undefined) {
      quotesDashes = true;
      mapped += replacement;
    } else {
      mapped += char;
    }
  }
  const stripped = mapped.replace(/[ \t]+$/, '');
  const trailingWhitespace = stripped.length !== mapped.length;
  return { text: stripped, quotesDashes, trailingWhitespace };
}

function normalizeLines(lines: readonly string[]): {
  lines: string[];
  lineKinds: NormalizationKind[][];
} {
  const lineKinds: NormalizationKind[][] = [];
  const normalized = lines.map((line) => {
    const result = normalizeLine(line);
    const kinds: NormalizationKind[] = [];
    if (result.quotesDashes) {
      kinds.push('quotes/dashes');
    }
    if (result.trailingWhitespace) {
      kinds.push('trailing-whitespace');
    }
    lineKinds.push(kinds);
    return result.text;
  });
  return { lines: normalized, lineKinds };
}

/**
 * Finds whole-line aligned blocks in `text` that match `oldString` after
 * conservative normalization. Offsets map back to the original text so the
 * caller replaces the original span (preserving encoding/BOM/EOL).
 */
export function findNormalizedMatches(text: string, oldString: string): NormalizedMatchResult {
  const fileLines = splitLinesWithOffsets(text);
  const oldRawLines = splitLines(oldString);
  if (oldRawLines.length === 0 || fileLines.length === 0) {
    return { kinds: [], matches: [] };
  }
  const trailingNewline = oldString.endsWith('\n') || oldString.endsWith('\r');
  const fileNormalized = normalizeLines(fileLines.map((line) => line.raw));
  const oldNormalized = normalizeLines(oldRawLines);
  const oldKinds = new Set<NormalizationKind>(oldNormalized.lineKinds.flat());
  const kinds = new Set<NormalizationKind>();

  const blockLength = oldNormalized.lines.length;
  const matches: NormalizedMatch[] = [];
  let index = 0;
  while (index + blockLength <= fileNormalized.lines.length) {
    let equal = true;
    for (let offset = 0; offset < blockLength; offset += 1) {
      if (fileNormalized.lines[index + offset] !== oldNormalized.lines[offset]) {
        equal = false;
        break;
      }
    }
    if (!equal) {
      index += 1;
      continue;
    }
    const first = fileLines[index];
    const last = fileLines[index + blockLength - 1];
    if (first === undefined || last === undefined) {
      index += 1;
      continue;
    }
    for (const kind of oldKinds) {
      kinds.add(kind);
    }
    for (let offset = 0; offset < blockLength; offset += 1) {
      for (const kind of fileNormalized.lineKinds[index + offset] ?? []) {
        kinds.add(kind);
      }
    }
    const endOffset =
      trailingNewline && last.eol !== '' ? last.end + last.eol.length : last.end;
    matches.push({
      startLine: index,
      endLine: index + blockLength - 1,
      startOffset: first.start,
      endOffset,
    });
    // Advance by one line so overlapping line blocks are detected for
    // uniqueness checks; replace_all filters to non-overlapping spans later.
    index += 1;
  }
  return { kinds: [...kinds], matches };
}

/** Keeps a left-to-right greedy set of non-overlapping normalized matches. */
export function selectNonOverlappingMatches(matches: readonly NormalizedMatch[]): NormalizedMatch[] {
  const selected: NormalizedMatch[] = [];
  let lastEnd = -1;
  for (const match of matches) {
    if (match.startOffset >= lastEnd) {
      selected.push(match);
      lastEnd = match.endOffset;
    }
  }
  return selected;
}

/** Finds all non-overlapping occurrences of `needle` in `haystack`. */
export function findAllOccurrences(haystack: string, needle: string): number[] {
  if (needle === '') {
    return [];
  }
  const positions: number[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, from);
    if (found === -1) {
      break;
    }
    positions.push(found);
    from = found + needle.length;
  }
  return positions;
}

/** Finds every start offset of `needle` in `haystack`, including overlaps. */
export function findOccurrenceStartsIncludingOverlapping(haystack: string, needle: string): number[] {
  if (needle === '') {
    return [];
  }
  const positions: number[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, from);
    if (found === -1) {
      break;
    }
    positions.push(found);
    from = found + 1;
  }
  return positions;
}

/** 1-based line number for a character offset. */
export function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset && index < text.length; index += 1) {
    const char = text[index];
    if (char === '\r') {
      if (text[index + 1] === '\n') {
        index += 1;
      }
      line += 1;
    } else if (char === '\n') {
      line += 1;
    }
  }
  return line;
}

function levenshtein(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  if (a.length === 0) {
    return b.length;
  }
  if (b.length === 0) {
    return a.length;
  }
  const previous = new Array<number>(b.length + 1);
  const current = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) {
    previous[j] = j;
  }
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + cost,
      );
    }
    for (let j = 0; j <= b.length; j += 1) {
      previous[j] = current[j] ?? 0;
    }
  }
  return previous[b.length] ?? 0;
}

export interface ClosestLine {
  line: number;
  text: string;
  similarity: number;
}

/** Finds up to `max` lines most similar to the first line of `oldString`. */
export function findClosestLines(text: string, oldString: string, max = 3): ClosestLine[] {
  const target = normalizeLine(splitLines(oldString)[0] ?? '').text;
  if (target === '') {
    return [];
  }
  const lines = splitLines(text);
  const scored: ClosestLine[] = [];
  lines.forEach((line, index) => {
    const normalized = normalizeLine(line).text;
    if (normalized === '') {
      return;
    }
    const distance = levenshtein(target, normalized);
    const similarity = 1 - distance / Math.max(target.length, normalized.length, 1);
    if (similarity >= 0.3) {
      scored.push({ line: index + 1, text: line, similarity });
    }
  });
  scored.sort((a, b) => b.similarity - a.similarity || a.line - b.line);
  return scored.slice(0, max);
}
