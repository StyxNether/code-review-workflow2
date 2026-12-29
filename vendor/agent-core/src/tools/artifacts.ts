import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ToolResult } from '@cra2/protocol';
import { safeFileSegment } from '../util/fs.js';

export const TOOL_OUTPUT_MAX_BYTES = 64 * 1024;

export interface TruncateResult {
  content: string;
  truncated: boolean;
}

/** Head + tail truncation for tool output bound for the model (≤ 64 KiB default). */
export function truncateToolContent(content: string, maxBytes = TOOL_OUTPUT_MAX_BYTES): TruncateResult {
  const buffer = Buffer.from(content, 'utf8');
  if (buffer.length <= maxBytes) {
    return { content, truncated: false };
  }
  const headBytes = Math.floor(maxBytes / 2);
  const tailBytes = maxBytes - headBytes;
  const head = buffer.subarray(0, headBytes).toString('utf8');
  const tail = buffer.subarray(buffer.length - tailBytes).toString('utf8');
  const omitted = buffer.length - headBytes - tailBytes;
  return {
    content: `${head}\n… [输出已截断，省略 ${omitted} 字节] …\n${tail}`,
    truncated: true,
  };
}

/** Writes full tool output under `<dataDir>/artifacts/<session>/<callId>.txt`. */
export function writeToolArtifact(
  dataDir: string,
  sessionId: string,
  callId: string,
  content: string,
): string {
  const sessionSegment = safeFileSegment(sessionId, 'default');
  const callSegment = safeFileSegment(callId, 'call');
  const directory = path.join(dataDir, 'artifacts', sessionSegment);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filePath = path.join(directory, `${callSegment}.txt`);
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

export interface FinalizeOptions {
  dataDir: string;
  sessionId: string;
  callId: string;
  maxBytes?: number;
}

/**
 * Enforces the unified tool output cap: oversized content is truncated and the
 * full text is spilled to an artifact file outside the workspace.
 */
export function finalizeToolResult(result: ToolResult, options: FinalizeOptions): ToolResult {
  const maxBytes = options.maxBytes ?? TOOL_OUTPUT_MAX_BYTES;
  const truncated = truncateToolContent(result.content, maxBytes);
  if (!truncated.truncated) {
    return result;
  }
  let fullOutputPath = result.fullOutputPath;
  if (fullOutputPath === undefined) {
    try {
      fullOutputPath = writeToolArtifact(options.dataDir, options.sessionId, options.callId, result.content);
    } catch {
      fullOutputPath = undefined;
    }
  }
  return {
    ...result,
    content: truncated.content,
    truncated: true,
    ...(fullOutputPath !== undefined ? { fullOutputPath } : {}),
  };
}
