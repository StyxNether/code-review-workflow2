import type { EolStyle } from './encoding.js';

export interface LineInfo {
  /** Line content without its terminator. */
  raw: string;
  /** Offset of the first character of the line. */
  start: number;
  /** Offset just past the last content character (before the terminator). */
  end: number;
  /** Line terminator (`\r\n`, `\r`, `\n`) or empty for the final line. */
  eol: string;
}

export interface EolDetection {
  eol: EolStyle;
  mixed: boolean;
  counts: Record<EolStyle, number>;
}

export const EOL_STRINGS: Record<EolStyle, string> = {
  lf: '\n',
  crlf: '\r\n',
  cr: '\r',
};

/**
 * Splits text into lines using only real line terminators (`\r\n`, `\r`, `\n`).
 * Form feeds and Unicode line separators are deliberately not treated as line
 * boundaries (Design §6.3).
 */
export function splitLinesWithOffsets(text: string): LineInfo[] {
  const lines: LineInfo[] = [];
  let start = 0;
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '\r' || char === '\n') {
      let eol = char;
      let next = index + 1;
      if (char === '\r' && text[index + 1] === '\n') {
        eol = '\r\n';
        next = index + 2;
      }
      lines.push({ raw: text.slice(start, index), start, end: index, eol });
      start = next;
      index = next;
      continue;
    }
    index += 1;
  }
  if (start < text.length) {
    lines.push({ raw: text.slice(start), start, end: text.length, eol: '' });
  }
  return lines;
}

/** Splits text into raw line strings (no terminators). */
export function splitLines(text: string): string[] {
  return splitLinesWithOffsets(text).map((line) => line.raw);
}

/** Detects the dominant EOL style and whether multiple styles are mixed. */
export function detectEol(text: string): EolDetection {
  const counts: Record<EolStyle, number> = { lf: 0, crlf: 0, cr: 0 };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\r') {
      if (text[index + 1] === '\n') {
        counts.crlf += 1;
        index += 1;
      } else {
        counts.cr += 1;
      }
    } else if (char === '\n') {
      counts.lf += 1;
    }
  }
  const styles: EolStyle[] = ['lf', 'crlf', 'cr'];
  let dominant: EolStyle = 'lf';
  let best = 0;
  for (const style of styles) {
    if (counts[style] > best) {
      best = counts[style];
      dominant = style;
    }
  }
  const present = styles.filter((style) => counts[style] > 0);
  return { eol: dominant, mixed: present.length > 1, counts };
}

/** Converts every line terminator in `text` to the target style. */
export function convertEol(text: string, target: EolStyle): string {
  const eol = EOL_STRINGS[target];
  return text.replace(/\r\n|\r|\n/g, eol);
}

/** True when the text ends with a real line terminator. */
export function endsWithEol(text: string): boolean {
  return text.endsWith('\n') || text.endsWith('\r');
}

/** Applies the trailing-newline preservation policy for existing files. */
export function applyTrailingNewlinePolicy(text: string, hadTrailingNewline: boolean, eol: EolStyle): string {
  if (text === '') {
    return text;
  }
  const terminator = EOL_STRINGS[eol];
  if (hadTrailingNewline) {
    return endsWithEol(text) ? text : `${text}${terminator}`;
  }
  if (text.endsWith('\r\n')) {
    return text.slice(0, -2);
  }
  if (text.endsWith('\n') || text.endsWith('\r')) {
    return text.slice(0, -1);
  }
  return text;
}
