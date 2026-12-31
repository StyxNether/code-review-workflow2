import type { NodeMessageRow } from './context-types.js';

export interface StoredChatMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string;
  readonly toolCalls?: readonly {
    readonly id: string;
    readonly name: string;
    readonly arguments: string;
  }[];
  readonly toolCallId?: string;
  readonly name?: string;
}

/**
 * Encodes a chat message into the append-only node_messages `content_ref`
 * representation (plain text for simple messages, JSON envelope for tool
 * calls/results). Compaction summary rows use the reserved `summary:` prefix.
 */
export function encodeStoredMessage(message: {
  readonly role?: string;
  readonly content: string;
  readonly toolCalls?: readonly {
    readonly id: string;
    readonly name: string;
    readonly arguments: string;
  }[];
  readonly toolCallId?: string;
  readonly name?: string;
}): string {
  if (
    message.role === 'tool' ||
    (message.toolCalls !== undefined && message.toolCalls.length > 0)
  ) {
    return `json:${JSON.stringify({
      content: message.content,
      ...(message.toolCalls !== undefined ? { toolCalls: message.toolCalls } : {}),
      ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
      ...(message.name !== undefined ? { name: message.name } : {}),
    })}`;
  }
  const content = message.content;
  // Escape literal content that would otherwise collide with reserved envelopes.
  if (content.startsWith('summary:') || content.startsWith('json:') || content.startsWith('text:')) {
    return `text:${content}`;
  }
  return content;
}

/** Decodes a persisted node_messages row back into a chat message. */
export function decodeStoredMessage(row: NodeMessageRow): StoredChatMessage {
  const role: StoredChatMessage['role'] =
    row.role === 'system' || row.role === 'user' || row.role === 'assistant' || row.role === 'tool'
      ? row.role
      : 'user';
  if (row.contentRef.startsWith('text:')) {
    return { role, content: row.contentRef.slice('text:'.length) };
  }
  if (row.contentRef.startsWith('summary:')) {
    return {
      role: 'system',
      content: `<context_summary>\n${row.contentRef.slice('summary:'.length)}\n</context_summary>`,
    };
  }
  if (row.contentRef.startsWith('json:')) {
    try {
      const parsed = JSON.parse(row.contentRef.slice('json:'.length)) as {
        content?: unknown;
        toolCalls?: StoredChatMessage['toolCalls'];
        toolCallId?: string;
        name?: string;
      };
      return {
        role,
        content: typeof parsed.content === 'string' ? parsed.content : '',
        ...(parsed.toolCalls !== undefined ? { toolCalls: parsed.toolCalls } : {}),
        ...(parsed.toolCallId !== undefined ? { toolCallId: parsed.toolCallId } : {}),
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      };
    } catch {
      return { role, content: row.contentRef };
    }
  }
  return { role, content: row.contentRef };
}

/** Text used to estimate tokens for one stored message (content + tool args). */
export function storedMessageTokenText(message: StoredChatMessage): string {
  const toolArgs =
    message.toolCalls !== undefined && message.toolCalls.length > 0
      ? message.toolCalls.map((call) => `${call.name}${call.arguments}`).join(' ')
      : '';
  return `${message.content}${toolArgs.length > 0 ? `\n${toolArgs}` : ''}`;
}
