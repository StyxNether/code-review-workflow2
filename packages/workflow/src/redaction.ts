/**
 * Shared secret and local-path redaction helpers (Design §10.4 / §12):
 * WorkLogs, server errors, CLI output and role memory all delegate here so
 * secret/PII patterns and path handling stay identical across surfaces.
 */

export type SecretRedactionStyle = 'log' | 'memory';

export interface RedactedText {
  readonly text: string;
  readonly redacted: boolean;
}

const PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const URL_CREDENTIALS_PATTERN = /\b([a-z][a-z0-9+.-]*):\/\/[^/\s:@]+:[^/\s@]+@/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._-]{6,}\b/gi;
const GITHUB_TOKEN_PATTERN = /\bgh[pousr]_[A-Za-z0-9]{10,}\b/g;
const AWS_KEY_PATTERN = /\bAKIA[0-9A-Z]{16}\b/g;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_PATTERN = /\b1[3-9]\d{9}\b/g;
// OpenAI-style keys need a non-identifier boundary before `sk-` so ordinary
// words containing the substring (task-based, risk-free, disk-usage) are not
// treated as secrets. Memory redaction keeps the legacy 6-char minimum; log
// redaction keeps its legacy 3-char minimum. The prefix is preserved by callers.
const SK_PATTERN = /(^|[^A-Za-z0-9_])sk-[A-Za-z0-9_-]{3,}(?![A-Za-z0-9_-])/g;
const MEMORY_SK_PATTERN = /(^|[^A-Za-z0-9_])sk-[A-Za-z0-9_-]{6,}(?![A-Za-z0-9_-])/g;
// Horizontal whitespace only so an empty value cannot let the match cross a
// newline and consume the next line's text. Keys may be JSON-quoted and values
// may be double/single-quoted (quotes are preserved; quoted values are masked
// as one unit even when they contain spaces).
const KEY_VALUE_SECRET_PATTERN =
  /(["']?)(api[_-]?key|access[_-]?token|token|secret|password|passwd)(["']?)([ \t]*[:=][ \t]*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"',;]+))/gi;

const HIGH_RISK_PATTERNS: readonly RegExp[] = [
  PRIVATE_KEY_PATTERN,
  URL_CREDENTIALS_PATTERN,
  BEARER_PATTERN,
  GITHUB_TOKEN_PATTERN,
  AWS_KEY_PATTERN,
  EMAIL_PATTERN,
  PHONE_PATTERN,
];

function replacePreservingRedacted(
  text: string,
  pattern: RegExp,
  replacement: string | ((substring: string, ...args: string[]) => string),
): { text: string; changed: boolean } {
  pattern.lastIndex = 0;
  const next = text.replace(pattern, replacement as never);
  return { text: next, changed: next !== text };
}

/**
 * Masks secrets and PII-like data. Style `log` keeps the legacy `sk-***` and
 * `key=***` shapes; style `memory` replaces every match with `[REDACTED]`.
 */
export function redactSecretsWithStyle(
  input: string,
  style: SecretRedactionStyle = 'log',
): RedactedText {
  let result = input;
  let redacted = false;
  for (const pattern of HIGH_RISK_PATTERNS) {
    const replaced = replacePreservingRedacted(result, pattern, '[REDACTED]');
    result = replaced.text;
    if (replaced.changed) redacted = true;
  }
  if (style === 'memory') {
    const skReplaced = replacePreservingRedacted(
      result,
      MEMORY_SK_PATTERN,
      (_match, prefix: string) => `${prefix}[REDACTED]`,
    );
    result = skReplaced.text;
    if (skReplaced.changed) redacted = true;
    const kvReplaced = replacePreservingRedacted(result, KEY_VALUE_SECRET_PATTERN, '[REDACTED]');
    result = kvReplaced.text;
    if (kvReplaced.changed) redacted = true;
    return { text: result, redacted };
  }
  const skReplaced = replacePreservingRedacted(
    result,
    SK_PATTERN,
    (_match, prefix: string) => `${prefix}sk-***`,
  );
  result = skReplaced.text;
  if (skReplaced.changed) redacted = true;
  const kvReplaced = replacePreservingRedacted(
    result,
    KEY_VALUE_SECRET_PATTERN,
    (
      _match,
      openQuote: string,
      key: string,
      closeQuote: string,
      separator: string,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      bare: string | undefined,
    ) => {
      const original = doubleQuoted ?? singleQuoted ?? bare ?? '';
      // Keep the already-masked `sk-***` token shape used in existing logs.
      const masked = original.startsWith('sk-') ? 'sk-***' : '***';
      const wrapped =
        doubleQuoted !== undefined ? `"${masked}"` : singleQuoted !== undefined ? `'${masked}'` : masked;
      return `${openQuote}${key}${closeQuote}${separator}${wrapped}`;
    },
  );
  result = kvReplaced.text;
  if (kvReplaced.changed) redacted = true;
  return { text: result, redacted };
}

/** Masks `sk-*`, `key=value` and high-risk secret/PII patterns in log text. */
export function redactSecrets(text: string): string {
  return redactSecretsWithStyle(text, 'log').text;
}

function escapeRegExpPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface SanitizePathOptions {
  readonly home?: string;
  readonly appHome?: string;
  readonly homePlaceholder?: string;
  readonly appHomePlaceholder?: string;
}

/**
 * Replaces home and app data directories across raw, slash-normalized and
 * JSON-escaped variants (case-insensitive on Windows).
 */
export function sanitizePathText(text: string, options: SanitizePathOptions = {}): string {
  let sanitized = text;
  const flags = process.platform === 'win32' ? 'gi' : 'g';
  const apply = (value: string | undefined, placeholder: string): void => {
    if (value === undefined || value.length <= 2) return;
    const variants = new Set<string>([
      value,
      value.replace(/\\/g, '/'),
      value.replace(/\//g, '\\'),
      JSON.stringify(value).slice(1, -1),
      JSON.stringify(value.replace(/\\/g, '/')).slice(1, -1),
    ]);
    for (const variant of variants) {
      if (variant.length <= 2) continue;
      sanitized = sanitized.replace(new RegExp(escapeRegExpPattern(variant), flags), placeholder);
    }
  };
  // appHome may live under home; replace the more specific path first.
  apply(options.appHome, options.appHomePlaceholder ?? '<data>');
  apply(options.home, options.homePlaceholder ?? '<home>');
  return sanitized;
}
