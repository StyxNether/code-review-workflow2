/** Formatting/truncation helpers for JsonView (collapsed views avoid formatting). */
export const JSON_VIEW_PREVIEW_LIMIT = 50_000;

export interface JsonPreview {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalChars: number;
  readonly shownChars: number;
}

/** Pretty-prints a value once; strings are already rendered content. */
export function formatJsonValue(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    const text = JSON.stringify(value, null, 2);
    return text ?? 'null';
  } catch {
    return String(value);
  }
}

/** Truncates oversized formatted JSON and reports sizes for the UI hint. */
export function truncateJsonPreview(
  text: string,
  maxChars: number = JSON_VIEW_PREVIEW_LIMIT,
): JsonPreview {
  const totalChars = text.length;
  if (!Number.isFinite(maxChars) || maxChars < 0 || totalChars <= maxChars) {
    return { text, truncated: false, totalChars, shownChars: totalChars };
  }
  const shownChars = Math.floor(maxChars);
  return {
    text: text.slice(0, shownChars),
    truncated: true,
    totalChars,
    shownChars,
  };
}
