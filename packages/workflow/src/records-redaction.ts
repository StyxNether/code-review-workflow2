import os from 'node:os';
import { redactSecretsWithStyle, sanitizePathText } from './redaction.js';

// ---------------------------------------------------------------------------
// Redaction / sanitization
// ---------------------------------------------------------------------------

/** Masks `sk-*`, `key=value`-style secrets and high-risk secret/PII patterns in log/error text. */
export function redactSecrets(text: string): string {
  return redactSecretsWithStyle(text, 'log').text;
}

/**
 * Sanitizes log text: masks secrets and replaces the local home directory
 * across raw, slash-normalized and JSON-escaped variants (case-insensitive on
 * Windows).
 */
export function sanitizeLogText(text: string): string {
  return sanitizePathText(redactSecrets(text), { home: os.homedir() });
}

/** Normalizes a filesystem path for logs/argsSummary (posix separators, no home dir). */
export function normalizeLogPath(value: string): string {
  return sanitizeLogText(value.replace(/\\/g, '/'));
}

/** Truncates argsSummary to <= 500 chars and masks secrets/paths. */
export function sanitizeArgsSummary(args: unknown): string {
  let text: string;
  if (typeof args === 'string') {
    text = args;
  } else {
    try {
      text = JSON.stringify(args ?? null);
    } catch {
      text = String(args);
    }
  }
  text = sanitizeLogText(text);
  return text.length <= 500 ? text : `${text.slice(0, 497)}...`;
}
