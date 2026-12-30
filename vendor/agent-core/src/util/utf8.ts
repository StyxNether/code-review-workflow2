export interface Utf8HeadTailParts {
  truncated: boolean;
  head: string;
  tail: string;
  headBytes: number;
  tailBytes: number;
  omittedBytes: number;
}

function byteAt(buffer: Uint8Array, index: number): number {
  return buffer[index] ?? 0;
}

/**
 * Clamps an exclusive end offset down to a UTF-8 character boundary. A trailing
 * incomplete multibyte sequence (up to 4 bytes) is excluded so decoding never
 * produces U+FFFD; malformed input falls back to a bounded cut.
 */
export function utf8CompleteEnd(buffer: Uint8Array, end = buffer.length): number {
  const limit = Math.max(0, Math.min(buffer.length, Math.floor(end)));
  let cursor = limit;
  let continuations = 0;
  while (cursor > 0 && continuations < 4) {
    const byte = byteAt(buffer, cursor - 1);
    if ((byte & 0x80) === 0) {
      return cursor;
    }
    if ((byte & 0xc0) === 0x80) {
      cursor -= 1;
      continuations += 1;
      continue;
    }
    const required =
      (byte & 0xe0) === 0xc0 ? 2 : (byte & 0xf0) === 0xe0 ? 3 : (byte & 0xf8) === 0xf0 ? 4 : 1;
    return limit - (cursor - 1) >= required ? limit : cursor - 1;
  }
  return cursor;
}

/** Advances a start offset past UTF-8 continuation bytes to the next character boundary. */
export function utf8AlignStart(buffer: Uint8Array, start = 0): number {
  let cursor = Math.max(0, Math.min(buffer.length, Math.floor(start)));
  let steps = 0;
  while (cursor < buffer.length && steps < 3 && (byteAt(buffer, cursor) & 0xc0) === 0x80) {
    cursor += 1;
    steps += 1;
  }
  return cursor;
}

/** Byte length of the largest UTF-8 prefix within `maxBytes` ending on a character boundary. */
export function utf8HeadEnd(buffer: Uint8Array, maxBytes: number): number {
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
  return utf8CompleteEnd(buffer, limit);
}

/** Start offset of the largest UTF-8 suffix within `maxBytes` starting on a character boundary. */
export function utf8TailStart(buffer: Uint8Array, maxBytes: number): number {
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
  return utf8AlignStart(buffer, Math.max(0, buffer.length - limit));
}

/** Decodes the largest character-aligned prefix within `maxBytes`. */
export function decodeUtf8Head(buffer: Buffer, maxBytes: number): string {
  return buffer.subarray(0, utf8HeadEnd(buffer, maxBytes)).toString('utf8');
}

/**
 * Splits a buffer into head + tail byte slices within `maxBytes` while keeping
 * both edges on UTF-8 character boundaries. `omittedBytes` reflects the actual
 * bytes excluded after boundary alignment.
 */
export function truncateUtf8HeadTail(buffer: Buffer, maxBytes: number): Utf8HeadTailParts {
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
  if (buffer.length <= limit) {
    return {
      truncated: false,
      head: buffer.toString('utf8'),
      tail: '',
      headBytes: buffer.length,
      tailBytes: 0,
      omittedBytes: 0,
    };
  }
  const headBudget = Math.floor(limit / 2);
  const tailBudget = limit - headBudget;
  const headEnd = utf8HeadEnd(buffer, headBudget);
  const tailStart = utf8TailStart(buffer, tailBudget);
  const tailBytes = buffer.length - tailStart;
  return {
    truncated: true,
    head: buffer.subarray(0, headEnd).toString('utf8'),
    tail: buffer.subarray(tailStart).toString('utf8'),
    headBytes: headEnd,
    tailBytes,
    omittedBytes: Math.max(0, buffer.length - headEnd - tailBytes),
  };
}
