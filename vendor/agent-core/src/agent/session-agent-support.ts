import type { RunError } from '@cra2/protocol';
import { maskSecrets } from '../permissions/redact.js';
import type { MessageRecord } from '../session/types.js';
import type { Message as RuntimeMessage } from './contracts.js';
import { AgentError } from './errors.js';

/** Converts a persisted message row into the runtime's message DTO. */
export function recordToRuntimeMessage(message: MessageRecord): RuntimeMessage {
  return {
    id: message.id,
    seq: message.seq,
    role: message.role,
    kind: message.kind,
    content: message.content,
    ...(message.toolCalls !== undefined ? { toolCalls: message.toolCalls } : {}),
    ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
    internal: message.internal,
    ...(message.turnId !== undefined ? { turnId: message.turnId } : {}),
    epoch: message.epoch,
    ...(message.coversSeqStart !== undefined ? { coversSeqStart: message.coversSeqStart } : {}),
    ...(message.coversSeqEnd !== undefined ? { coversSeqEnd: message.coversSeqEnd } : {}),
    createdAt: message.createdAt,
  };
}

/** Collects memory ids already present in injected memory messages (recall de-duplication). */
export function extractInjectedMemoryIds(messages: readonly MessageRecord[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.kind !== 'internal_memory') {
      continue;
    }
    const pattern = /\[(mem_[^;\]]+);/g;
    let match = pattern.exec(message.content);
    while (match !== null) {
      if (match[1] !== undefined) {
        ids.add(match[1]);
      }
      match = pattern.exec(message.content);
    }
  }
  return ids;
}

/** Normalizes an arbitrary failure into a persisted RunError (secrets masked). */
export function errorToRunError(error: unknown): RunError {
  if (error instanceof AgentError) {
    return { code: error.code, message: error.message, retryable: error.retryable };
  }
  const candidate = (typeof error === 'object' && error !== null ? error : {}) as {
    code?: unknown;
    message?: unknown;
    retryable?: unknown;
  };
  return {
    code: typeof candidate.code === 'string' ? candidate.code : 'runtime_error',
    message: maskSecrets(
      typeof candidate.message === 'string' ? candidate.message : String(error),
    ),
    ...(typeof candidate.retryable === 'boolean' ? { retryable: candidate.retryable } : {}),
  };
}
