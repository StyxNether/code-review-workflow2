import { detectBom } from './encoding.js';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const BINARY_SAMPLE_BYTES = 8192;

export type UnsupportedKind = 'pdf' | 'image' | 'binary';

export interface UnsupportedFile {
  kind: UnsupportedKind;
  message: string;
}

function startsWithAscii(buffer: Buffer, ascii: string): boolean {
  if (buffer.length < ascii.length) {
    return false;
  }
  for (let index = 0; index < ascii.length; index += 1) {
    if (buffer[index] !== ascii.charCodeAt(index)) {
      return false;
    }
  }
  return true;
}

function detectImage(buffer: Buffer): string | undefined {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'PNG';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'JPEG';
  }
  if (startsWithAscii(buffer, 'GIF87a') || startsWithAscii(buffer, 'GIF89a')) {
    return 'GIF';
  }
  if (
    buffer.length >= 12 &&
    startsWithAscii(buffer, 'RIFF') &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'WEBP';
  }
  if (
    buffer.length >= 14 &&
    buffer[0] === 0x42 &&
    buffer[1] === 0x4d &&
    buffer[6] === 0 &&
    buffer[7] === 0 &&
    buffer[8] === 0 &&
    buffer[9] === 0
  ) {
    return 'BMP';
  }
  if (
    buffer.length >= 4 &&
    ((buffer[0] === 0x49 && buffer[1] === 0x49 && buffer[2] === 0x2a && buffer[3] === 0x00) ||
      (buffer[0] === 0x4d && buffer[1] === 0x4d && buffer[2] === 0x00 && buffer[3] === 0x2a))
  ) {
    return 'TIFF';
  }
  if (buffer.length >= 4 && buffer[0] === 0x00 && buffer[1] === 0x00 && buffer[2] === 0x01 && buffer[3] === 0x00) {
    return 'ICO';
  }
  return undefined;
}

/**
 * Detects PDF, image and binary payloads. BOM-marked UTF-16/UTF-32 text is
 * exempt from the NUL-byte heuristic.
 */
export function detectUnsupported(buffer: Buffer): UnsupportedFile | undefined {
  if (startsWithAscii(buffer, '%PDF-')) {
    return {
      kind: 'pdf',
      message: '不支持读取 PDF 文件（PDF 为二进制格式，请使用专用工具处理）。',
    };
  }
  const image = detectImage(buffer);
  if (image !== undefined) {
    return {
      kind: 'image',
      message: `不支持读取图片文件（${image}）；本工具不返回 base64 图片数据。`,
    };
  }
  const bom = detectBom(buffer);
  // Only UTF-16/UTF-32 text legitimately contains NUL bytes; a UTF-8 BOM does
  // not exempt the payload from the binary NUL sample check.
  const utf16Or32 = bom !== undefined && bom.encoding !== 'utf-8';
  if (!utf16Or32) {
    const offset = bom?.length ?? 0;
    const sample = buffer.subarray(offset, Math.min(buffer.length, offset + BINARY_SAMPLE_BYTES));
    if (sample.includes(0)) {
      return {
        kind: 'binary',
        message: '文件看起来是二进制文件（检测到 NUL 字节），不支持作为文本读取；请勿继续读取。',
      };
    }
  }
  return undefined;
}
