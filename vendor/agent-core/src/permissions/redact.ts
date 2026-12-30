const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{4,}/g,
  // Keep separator whitespace horizontal so an empty value cannot let the
  // pattern cross a newline and consume the next line's key.
  /(?:api[_-]?key|token|secret|password)[ \t]*[:=][ \t]*["']?[^\s"',;]+/gi,
];

/** Masks `sk-*` tokens and obvious key/value secrets in free text. */
export function maskSecrets(text: string): string {
  let masked = text;
  for (const pattern of SECRET_PATTERNS) {
    masked = masked.replace(pattern, (match) => {
      if (match.startsWith('sk-')) {
        return 'sk-***';
      }
      const separator = match.includes('=') ? '=' : ':';
      const key = match.split(/[:=]/)[0]?.trim() ?? 'secret';
      return `${key}${separator}***`;
    });
  }
  return masked;
}

/** Masks credential-file content line values (`KEY=value` → `KEY=***`). */
export function maskCredentialContent(content: string): string {
  return content
    .split(/\r?\n/)
    .map((line) => {
      const match = /^(\s*[^=:\s]+\s*[=:]\s*)(.+)$/.exec(line);
      if (match !== null) {
        return `${match[1] ?? ''}***`;
      }
      return line.trim() === '' ? line : '***';
    })
    .join('\n');
}

/**
 * Recursively masks secrets in approval args/preview payloads before
 * persistence. `preserveKeys` keeps non-secret structural fields (e.g. `path`)
 * readable while still masking `sk-*` tokens inside them.
 */
export function redactValue(
  value: unknown,
  credential = false,
  preserveKeys: readonly string[] = [],
): unknown {
  if (typeof value === 'string') {
    const masked = maskSecrets(value);
    return credential ? maskCredentialContent(masked) : masked;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, credential, preserveKeys));
  }
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] = preserveKeys.includes(key)
        ? redactValue(entry, false)
        : redactValue(entry, credential, preserveKeys);
    }
    return result;
  }
  return value;
}
