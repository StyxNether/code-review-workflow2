import chardet from 'chardet';
import iconv from 'iconv-lite';
import { detectEol } from './eol.js';

export type EolStyle = 'lf' | 'crlf' | 'cr';

export interface DecodedText {
  text: string;
  /** Canonical codec label (e.g. `utf-8`, `utf-16le`, `gb18030`). */
  encoding: string;
  bom: boolean;
  lossy: boolean;
  eol: EolStyle;
  mixedEol: boolean;
}

export type DecodeResult =
  | { ok: true; decoded: DecodedText }
  | { ok: false; reason: string; lossyText?: string };

interface BomInfo {
  encoding: string;
  bom: boolean;
  length: number;
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const UTF16LE_BOM = Buffer.from([0xff, 0xfe]);
const UTF16BE_BOM = Buffer.from([0xfe, 0xff]);
const UTF32LE_BOM = Buffer.from([0xff, 0xfe, 0x00, 0x00]);
const UTF32BE_BOM = Buffer.from([0x00, 0x00, 0xfe, 0xff]);

function startsWithBytes(buffer: Buffer, prefix: Buffer): boolean {
  return buffer.length >= prefix.length && buffer.subarray(0, prefix.length).equals(prefix);
}

/** Detects a byte-order mark; UTF-32 LE is checked before UTF-16 LE. */
export function detectBom(buffer: Buffer): BomInfo | undefined {
  if (startsWithBytes(buffer, UTF32LE_BOM)) {
    return { encoding: 'utf-32le', bom: true, length: 4 };
  }
  if (startsWithBytes(buffer, UTF32BE_BOM)) {
    return { encoding: 'utf-32be', bom: true, length: 4 };
  }
  if (startsWithBytes(buffer, UTF8_BOM)) {
    return { encoding: 'utf-8', bom: true, length: 3 };
  }
  if (startsWithBytes(buffer, UTF16LE_BOM)) {
    return { encoding: 'utf-16le', bom: true, length: 2 };
  }
  if (startsWithBytes(buffer, UTF16BE_BOM)) {
    return { encoding: 'utf-16be', bom: true, length: 2 };
  }
  return undefined;
}

function decodeUtf32(buffer: Buffer, littleEndian: boolean): string | undefined {
  if (buffer.length % 4 !== 0) {
    return undefined;
  }
  const codePoints: number[] = [];
  for (let offset = 0; offset < buffer.length; offset += 4) {
    const value = littleEndian ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset);
    if (value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) {
      return undefined;
    }
    codePoints.push(value);
  }
  let result = '';
  for (const codePoint of codePoints) {
    result += String.fromCodePoint(codePoint);
  }
  return result;
}

function encodeUtf32(text: string, littleEndian: boolean): Buffer {
  const codePoints: number[] = [];
  for (const char of text) {
    codePoints.push(char.codePointAt(0) ?? 0);
  }
  const buffer = Buffer.alloc(codePoints.length * 4);
  codePoints.forEach((codePoint, index) => {
    if (littleEndian) {
      buffer.writeUInt32LE(codePoint, index * 4);
    } else {
      buffer.writeUInt32BE(codePoint, index * 4);
    }
  });
  return buffer;
}

function decodeUtf16(buffer: Buffer, littleEndian: boolean): string | undefined {
  if (buffer.length % 2 !== 0) {
    return undefined;
  }
  if (littleEndian) {
    return buffer.toString('utf16le');
  }
  const swapped = Buffer.from(buffer);
  for (let index = 0; index + 1 < swapped.length; index += 2) {
    const first = swapped[index] ?? 0;
    swapped[index] = swapped[index + 1] ?? 0;
    swapped[index + 1] = first;
  }
  return swapped.toString('utf16le');
}

function encodeUtf16(text: string, littleEndian: boolean): Buffer {
  const buffer = Buffer.from(text, 'utf16le');
  if (littleEndian) {
    return buffer;
  }
  const swapped = Buffer.from(buffer);
  for (let index = 0; index + 1 < swapped.length; index += 2) {
    const first = swapped[index] ?? 0;
    swapped[index] = swapped[index + 1] ?? 0;
    swapped[index + 1] = first;
  }
  return swapped;
}

const CHARDET_NAME_MAP: Record<string, string> = {
  'UTF-8': 'utf-8',
  'UTF-16LE': 'utf-16le',
  'UTF-16BE': 'utf-16be',
  GB18030: 'gb18030',
  GBK: 'gb18030',
  GB2312: 'gb18030',
  Big5: 'big5',
  'Shift_JIS': 'shift_jis',
  'EUC-JP': 'euc-jp',
  'EUC-KR': 'euc-kr',
  'windows-1252': 'windows-1252',
  'ISO-8859-1': 'iso-8859-1',
  'ISO-8859-2': 'iso-8859-2',
  'ISO-8859-5': 'iso-8859-5',
  'ISO-8859-7': 'iso-8859-7',
  'ISO-8859-9': 'iso-8859-9',
  'windows-1251': 'windows-1251',
  'KOI8-R': 'koi8-r',
};

function mapChardetName(name: string): string | undefined {
  const mapped = CHARDET_NAME_MAP[name];
  if (mapped !== undefined) {
    return mapped;
  }
  if (iconv.encodingExists(name)) {
    return name.toLowerCase();
  }
  return undefined;
}

function detectLegacyEncoding(buffer: Buffer): string | undefined {
  const candidates = chardet
    .analyse(buffer)
    .filter((candidate) => candidate.name !== 'ASCII' && candidate.name !== 'UTF-8');
  if (candidates.length === 0) {
    return undefined;
  }
  const top = candidates[0];
  if (top === undefined) {
    return undefined;
  }
  // Low-confidence CJK detections are ambiguous; prefer GB18030 when it is a
  // viable candidate (common Chinese fallback per Design §6.3).
  if (top.confidence < 20) {
    const gb = candidates.find((candidate) => candidate.name === 'GB18030');
    if (gb !== undefined) {
      return 'gb18030';
    }
  }
  const mapped = mapChardetName(top.name);
  if (mapped === undefined || mapped === 'ascii' || mapped === 'utf-8') {
    return undefined;
  }
  return mapped;
}

function decodeWithCodec(buffer: Buffer, encoding: string): string | undefined {
  switch (encoding) {
    case 'utf-8':
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      } catch {
        return undefined;
      }
    case 'utf-16le':
      return decodeUtf16(buffer, true);
    case 'utf-16be':
      return decodeUtf16(buffer, false);
    case 'utf-32le':
      return decodeUtf32(buffer, true);
    case 'utf-32be':
      return decodeUtf32(buffer, false);
    default: {
      if (!iconv.encodingExists(encoding)) {
        return undefined;
      }
      try {
        return iconv.decode(buffer, encoding);
      } catch {
        return undefined;
      }
    }
  }
}

function decodeLossyUtf8(buffer: Buffer): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
}

/**
 * Decodes a text buffer using BOM -> strict UTF-8 -> chardet candidates.
 * With `allowLossy`, undecodable bytes fall back to UTF-8 replacement text
 * flagged `lossy: true` (read-only display); editing rejects lossy results.
 */
function withEol(
  text: string,
  encoding: string,
  bom: boolean,
  lossy: boolean,
): DecodedText {
  const eolInfo = detectEol(text);
  return { text, encoding, bom, lossy, eol: eolInfo.eol, mixedEol: eolInfo.mixed };
}

export function decodeBuffer(buffer: Buffer, options: { allowLossy?: boolean } = {}): DecodeResult {
  const bomInfo = detectBom(buffer);
  if (bomInfo !== undefined) {
    const body = buffer.subarray(bomInfo.length);
    const text = decodeWithCodec(body, bomInfo.encoding);
    if (text !== undefined) {
      return { ok: true, decoded: withEol(text, bomInfo.encoding, bomInfo.bom, false) };
    }
    if (options.allowLossy) {
      return {
        ok: true,
        decoded: withEol(decodeLossyUtf8(body), bomInfo.encoding, bomInfo.bom, true),
      };
    }
    return { ok: false, reason: `BOM 声明的编码 ${bomInfo.encoding} 解码失败（文件可能已损坏）` };
  }

  // Strict UTF-8 first (ASCII is a subset).
  const utf8 = decodeWithCodec(buffer, 'utf-8');
  if (utf8 !== undefined) {
    return { ok: true, decoded: withEol(utf8, 'utf-8', false, false) };
  }

  const legacy = detectLegacyEncoding(buffer);
  if (legacy !== undefined) {
    const text = decodeWithCodec(buffer, legacy);
    if (text !== undefined) {
      return { ok: true, decoded: withEol(text, legacy, false, false) };
    }
  }

  if (options.allowLossy) {
    return { ok: true, decoded: withEol(decodeLossyUtf8(buffer), 'utf-8', false, true) };
  }
  return { ok: false, reason: '无法可靠判定文本编码（非法 UTF-8 字节序列且无匹配的候选编码）' };
}

/** Encodes text with the given codec, adding a BOM when requested. */
export function encodeText(text: string, encoding: string, bom: boolean): Buffer {
  let body: Buffer;
  switch (encoding) {
    case 'utf-8':
      body = Buffer.from(text, 'utf8');
      break;
    case 'utf-16le':
      body = encodeUtf16(text, true);
      break;
    case 'utf-16be':
      body = encodeUtf16(text, false);
      break;
    case 'utf-32le':
      body = encodeUtf32(text, true);
      break;
    case 'utf-32be':
      body = encodeUtf32(text, false);
      break;
    default:
      body = iconv.encode(text, encoding);
      break;
  }
  if (!bom) {
    return body;
  }
  switch (encoding) {
    case 'utf-8':
      return Buffer.concat([UTF8_BOM, body]);
    case 'utf-16le':
      return Buffer.concat([UTF16LE_BOM, body]);
    case 'utf-16be':
      return Buffer.concat([UTF16BE_BOM, body]);
    case 'utf-32le':
      return Buffer.concat([UTF32LE_BOM, body]);
    case 'utf-32be':
      return Buffer.concat([UTF32BE_BOM, body]);
    default:
      return body;
  }
}

/** True when `text` survives an encode/decode round-trip without loss. */
export function canEncodeText(text: string, encoding: string): boolean {
  try {
    const encoded = encodeText(text, encoding, false);
    const decoded = decodeWithCodec(encoded, encoding);
    return decoded === text;
  } catch {
    return false;
  }
}

/** Human-readable encoding label used in read headers and error messages. */
export function displayEncoding(decoded: Pick<DecodedText, 'encoding' | 'bom' | 'lossy'>): string {
  const parts: string[] = [];
  if (decoded.bom) {
    parts.push('BOM');
  }
  if (decoded.lossy) {
    parts.push('lossy');
  }
  return parts.length === 0 ? decoded.encoding : `${decoded.encoding} (${parts.join(', ')})`;
}
