import { randomBytes } from 'node:crypto';

// ---------------------------------------------------------------------------
// Run / session id whitelists
// ---------------------------------------------------------------------------

/** Whitelisted run id format used as a path segment: `r-YYYYMMDD-xxxx`. */
export const RUN_ID_PATTERN = /^r-\d{8}-[a-f0-9]{4}$/;
/** Whitelisted session id format used as a path segment: `s-YYYYMMDD-xxxx`. */
export const SESSION_ID_PATTERN = /^s-\d{8}-[a-f0-9]{4}$/;

export class RecordIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecordIdError';
  }
}

/** Returns true when value is a whitelisted run id. */
export function isValidRunId(value: unknown): value is string {
  return typeof value === 'string' && RUN_ID_PATTERN.test(value);
}

/** Returns true when value is a whitelisted session id. */
export function isValidSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value);
}

/** Throws RecordIdError unless value is a whitelisted run id. */
export function assertRunId(value: unknown): string {
  if (!isValidRunId(value)) {
    throw new RecordIdError(`无效的 runId：${JSON.stringify(value)}（必须匹配 r-YYYYMMDD-xxxx）`);
  }
  return value;
}

/** Throws RecordIdError unless value is a whitelisted session id. */
export function assertSessionId(value: unknown): string {
  if (!isValidSessionId(value)) {
    throw new RecordIdError(`无效的 sessionId：${JSON.stringify(value)}（必须匹配 s-YYYYMMDD-xxxx）`);
  }
  return value;
}

function dateStamp(now: Date): string {
  const year = now.getUTCFullYear().toString().padStart(4, '0');
  const month = (now.getUTCMonth() + 1).toString().padStart(2, '0');
  const day = now.getUTCDate().toString().padStart(2, '0');
  return `${year}${month}${day}`;
}

/** Generates a whitelisted run id (`r-YYYYMMDD-xxxx`) from UTC date + random suffix. */
export function generateRunId(now: Date = new Date(), suffixHex?: string): string {
  const suffix = sanitizeHexSuffix(suffixHex ?? randomBytes(2).toString('hex'));
  return `r-${dateStamp(now)}-${suffix}`;
}

/** Generates a whitelisted session id (`s-YYYYMMDD-xxxx`). */
export function generateSessionId(now: Date = new Date(), suffixHex?: string): string {
  const suffix = sanitizeHexSuffix(suffixHex ?? randomBytes(2).toString('hex'));
  return `s-${dateStamp(now)}-${suffix}`;
}

function sanitizeHexSuffix(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-f0-9]/g, '').slice(0, 4);
  return cleaned.padEnd(4, '0');
}
