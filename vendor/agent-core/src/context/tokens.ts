/**
 * Deterministic token estimation used for context budgets and summary caps.
 * CJK characters count as 1 token each; other characters count as 1/4 token.
 * Real provider usage always wins when available (Design §8.2).
 */
function isCjkCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x2e80 && codePoint <= 0x9fff) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7af) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xff00 && codePoint <= 0xffef) ||
    (codePoint >= 0x20000 && codePoint <= 0x2fa1f)
  );
}

/** Estimates the token count of a text string (documented heuristic). */
export function estimateTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const codePoint = ch.codePointAt(0) ?? 0;
    if (isCjkCodePoint(codePoint)) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk + other / 4);
}

export interface TokenEstimateMessage {
  content: string;
  role?: string;
  toolCalls?: unknown;
  toolCallId?: string;
}

const MESSAGE_OVERHEAD_TOKENS = 4;

/** Estimates tokens for a list of messages including small per-message overhead. */
export function estimateMessagesTokens(messages: readonly TokenEstimateMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += estimateTokens(message.content) + MESSAGE_OVERHEAD_TOKENS;
    if (message.toolCalls !== undefined) {
      total += estimateTokens(JSON.stringify(message.toolCalls));
    }
    if (message.toolCallId !== undefined) {
      total += estimateTokens(message.toolCallId);
    }
  }
  return total;
}

export interface TokenTruncateResult {
  text: string;
  truncated: boolean;
  tokens: number;
}

/**
 * Truncates text so its estimated token count (including the marker) stays at
 * or below `maxTokens`. Returns a deterministic prefix plus a truncation marker.
 */
export function truncateToTokenLimit(text: string, maxTokens: number, marker = '\n[summary truncated]'): TokenTruncateResult {
  const budget = Math.max(1, Math.floor(maxTokens));
  if (estimateTokens(text) <= budget) {
    return { text, truncated: false, tokens: estimateTokens(text) };
  }
  const chars = [...text];
  const markerFit = estimateTokens(marker) <= budget ? marker : '';
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = chars.slice(0, mid).join('') + markerFit;
    if (estimateTokens(candidate) <= budget) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  const clipped = chars.slice(0, low).join('') + markerFit;
  return { text: clipped, truncated: true, tokens: estimateTokens(clipped) };
}
