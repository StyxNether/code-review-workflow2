import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { TOOL_ARTIFACT_MAX_BYTES, ToolArtifactIdSchema, type ToolResult } from '@cra2/protocol';
import { detectUnsupported } from '../files/binary.js';
import { artifactFileSegment, safeFileSegment } from '../util/fs.js';
import { truncateUtf8HeadTail } from '../util/utf8.js';
import { isPathInside, normalizeForCompare } from '../workspace/path-utils.js';

export const TOOL_OUTPUT_MAX_BYTES = 64 * 1024;

export interface TruncateResult {
  content: string;
  truncated: boolean;
}

/** Head + tail truncation for tool output bound for the model (≤ 64 KiB default). */
export function truncateToolContent(content: string, maxBytes = TOOL_OUTPUT_MAX_BYTES): TruncateResult {
  const buffer = Buffer.from(content, 'utf8');
  const parts = truncateUtf8HeadTail(buffer, maxBytes);
  if (!parts.truncated) {
    return { content, truncated: false };
  }
  return {
    content: `${parts.head}\n… [输出已截断，省略 ${parts.omittedBytes} 字节] …\n${parts.tail}`,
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
  const callSegment = artifactFileSegment(callId, 'call');
  const artifactsRoot = path.resolve(dataDir, 'artifacts');
  const directory = path.resolve(artifactsRoot, sessionSegment);
  const filePath = path.resolve(directory, `${callSegment}.txt`);
  if (
    !isStrictlyInside(directory, artifactsRoot) ||
    !isStrictlyInside(filePath, directory)
  ) {
    throw new Error(`非法的 artifact 路径段：sessionId=${sessionId} callId=${callId}`);
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

export const ARTIFACT_WRITE_FAILED_NOTICE = '完整输出保存失败，仅返回截断内容';

export interface FinalizeOptions {
  dataDir: string;
  sessionId: string;
  callId: string;
  maxBytes?: number;
  /** Optional transform applied to the spilled artifact (e.g. secret masking). */
  sanitize?: (content: string) => string;
  /** Observability sink when spilling the full output fails. */
  onDiagnostic?: (message: string, error: unknown) => void;
}

/**
 * Enforces the unified tool output cap: oversized content is truncated and the
 * full text is spilled to an artifact file outside the workspace. Artifact
 * spill failures are reported through `onDiagnostic` and appended to the
 * result text instead of being swallowed.
 */
export function finalizeToolResult(result: ToolResult, options: FinalizeOptions): ToolResult {
  const maxBytes = options.maxBytes ?? TOOL_OUTPUT_MAX_BYTES;
  const truncated = truncateToolContent(result.content, maxBytes);
  if (!truncated.truncated) {
    return result;
  }
  let fullOutputPath = result.fullOutputPath;
  let writeFailed = false;
  if (fullOutputPath === undefined) {
    const artifactContent =
      options.sanitize !== undefined ? options.sanitize(result.content) : result.content;
    try {
      fullOutputPath = writeToolArtifact(
        options.dataDir,
        options.sessionId,
        options.callId,
        artifactContent,
      );
    } catch (error) {
      options.onDiagnostic?.(ARTIFACT_WRITE_FAILED_NOTICE, error);
      fullOutputPath = undefined;
      writeFailed = true;
    }
  }
  return {
    ...result,
    content: writeFailed
      ? `${truncated.content}\n（提示：${ARTIFACT_WRITE_FAILED_NOTICE}）`
      : truncated.content,
    truncated: true,
    ...(fullOutputPath !== undefined ? { fullOutputPath } : {}),
  };
}

export const TOOL_ARTIFACT_READ_MAX_BYTES = TOOL_ARTIFACT_MAX_BYTES;

export type ToolArtifactReadResult =
  | { kind: 'ok'; content: string; byteLength: number }
  | { kind: 'invalid_id'; field: 'sessionId' | 'toolCallId' }
  | { kind: 'not_found' }
  | { kind: 'too_large'; maxBytes: number }
  | { kind: 'not_text' };

function realPathOrUndefined(target: string): string | undefined {
  try {
    return realpathSync.native(target);
  } catch {
    try {
      return realpathSync(target);
    } catch {
      return undefined;
    }
  }
}

function samePath(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

/** True only when `child` lies strictly beneath `parent` (never equal). */
function isStrictlyInside(child: string, parent: string): boolean {
  return !samePath(child, parent) && isPathInside(child, parent);
}

export interface ReadToolArtifactOptions {
  maxBytes?: number;
}

/**
 * Safely reads a spilled tool output at `<dataDir>/artifacts/<sessionId>/<toolCallId>.txt`.
 *
 * IDs are restricted to a strict whitelist before any filesystem access, then
 * both lexical and real paths are validated to stay inside the session
 * directory (symlinks/junctions and Windows case-insensitive paths included).
 * Only regular UTF-8 text files up to `maxBytes` are served; directories,
 * symlinks, binary payloads and oversized files are rejected without leaking
 * any server path.
 */
export function readToolArtifact(
  dataDir: string,
  sessionId: string,
  toolCallId: string,
  options: ReadToolArtifactOptions = {},
): ToolArtifactReadResult {
  const maxBytes = options.maxBytes ?? TOOL_ARTIFACT_MAX_BYTES;
  if (!ToolArtifactIdSchema.safeParse(sessionId).success) {
    return { kind: 'invalid_id', field: 'sessionId' };
  }
  if (!ToolArtifactIdSchema.safeParse(toolCallId).success) {
    return { kind: 'invalid_id', field: 'toolCallId' };
  }

  const artifactsRoot = path.resolve(dataDir, 'artifacts');
  const sessionDir = path.resolve(artifactsRoot, sessionId);
  const fileName = `${toolCallId}.txt`;
  const target = path.resolve(sessionDir, fileName);
  // Defense in depth: the whitelist already excludes separators and dot
  // segments, but containment is re-checked lexically before touching disk.
  if (
    !samePath(path.dirname(target), sessionDir) ||
    !isStrictlyInside(sessionDir, artifactsRoot) ||
    !isStrictlyInside(target, sessionDir)
  ) {
    return { kind: 'not_found' };
  }

  const realRoot = realPathOrUndefined(artifactsRoot);
  if (realRoot === undefined) {
    return { kind: 'not_found' };
  }

  let sessionStat;
  try {
    sessionStat = lstatSync(sessionDir);
  } catch {
    return { kind: 'not_found' };
  }
  if (sessionStat.isSymbolicLink() || !sessionStat.isDirectory()) {
    return { kind: 'not_found' };
  }
  const realSessionDir = realPathOrUndefined(sessionDir);
  if (
    realSessionDir === undefined ||
    !isStrictlyInside(realSessionDir, realRoot) ||
    // Exact basename match prevents case-variant session directory aliasing on
    // case-insensitive filesystems (Windows/macOS).
    path.basename(realSessionDir) !== sessionId
  ) {
    return { kind: 'not_found' };
  }

  let targetStat;
  try {
    targetStat = lstatSync(target);
  } catch {
    return { kind: 'not_found' };
  }
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
    return { kind: 'not_found' };
  }
  if (targetStat.size > maxBytes) {
    return { kind: 'too_large', maxBytes };
  }
  const realTarget = realPathOrUndefined(target);
  if (
    realTarget === undefined ||
    !isStrictlyInside(realTarget, realSessionDir) ||
    !isStrictlyInside(realTarget, realRoot) ||
    !samePath(path.dirname(realTarget), realSessionDir) ||
    path.basename(realTarget) !== fileName
  ) {
    return { kind: 'not_found' };
  }

  let bytes: Buffer;
  try {
    if (statSync(realTarget).size > maxBytes) {
      return { kind: 'too_large', maxBytes };
    }
    bytes = readFileSync(realTarget);
  } catch {
    return { kind: 'not_found' };
  }
  if (bytes.length > maxBytes) {
    return { kind: 'too_large', maxBytes };
  }
  // Only UTF-8 text is previewable/downloadable: reject NUL bytes, PDF/image
  // magic and invalid UTF-8 sequences rather than serving binary content.
  if (bytes.includes(0) || detectUnsupported(bytes) !== undefined) {
    return { kind: 'not_text' };
  }
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { kind: 'not_text' };
  }
  return { kind: 'ok', content, byteLength: bytes.length };
}
