import { isRecord } from '@cra2/protocol';

/** Extracts plain text from LangChain-style message content (string or content blocks). */
export function messageText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (isRecord(block) && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('');
}

/** Parses JSON tool-call arguments into a plain object, falling back to `{}`. */
export function parseToolArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
