import os from 'node:os';
import {
  CoreUnavailableError,
  JsonPatchError,
  RecordIdError,
  RoleMemoryError,
  RoundsValidationError,
  RunControlError,
  RunLockConflictError,
  SessionError,
  SettingsValidationError,
  SpecPatchError,
  StagingError,
  createErrorEnvelope,
  redactSecrets,
  type ApiErrorCode,
  type ErrorEnvelope,
} from '@crw2/workflow';
import { ZodError } from 'zod';

/** Default error text sanitizer: masks secrets and the user home directory. */
export function sanitizeText(text: string, appHome?: string): string {
  let result = redactSecrets(text);
  const home = os.homedir();
  if (home.length > 3) {
    result = result.split(home).join('~');
    result = result.split(home.replace(/\\/g, '/')).join('~');
  }
  if (appHome !== undefined && appHome.length > 3) {
    result = result.split(appHome).join('<data>');
    result = result.split(appHome.replace(/\\/g, '/')).join('<data>');
  }
  return result;
}

function maskDetails(
  details: unknown,
  sanitize: (text: string) => string = (text) => sanitizeText(text),
): unknown {
  if (typeof details === 'string') return sanitize(details);
  if (Array.isArray(details)) return details.map((item) => maskDetails(item, sanitize));
  if (details !== null && typeof details === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(details as Record<string, unknown>)) {
      result[key] = maskDetails(value, sanitize);
    }
    return result;
  }
  return details;
}

/** HTTP-level error carrying the uniform `{error:{code,message,details?}}` envelope. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly details?: unknown;

  constructor(status: number, code: ApiErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  toEnvelope(sanitize?: (text: string) => string): ErrorEnvelope {
    const clean = sanitize ?? ((text: string) => sanitizeText(text));
    const envelope: ErrorEnvelope = {
      error: {
        code: this.code,
        message: clean(this.message),
        ...(this.details !== undefined ? { details: maskDetails(this.details, clean) } : {}),
      },
    };
    return envelope;
  }
}

export interface MappedError {
  status: number;
  envelope: ErrorEnvelope;
}

function envelope(
  code: ApiErrorCode,
  message: string,
  details?: unknown,
  sanitize?: (text: string) => string,
): ErrorEnvelope {
  const clean = sanitize ?? ((text: string) => sanitizeText(text));
  return createErrorEnvelope(
    code,
    clean(message),
    details === undefined ? undefined : maskDetails(details, clean),
  );
}

export type Sanitizer = (text: string) => string;

/**
 * Maps workflow/server errors onto HTTP statuses and the fixed protocol error
 * code set (Design §12). Error text is always passed through secret/path
 * masking.
 */
export function mapError(error: unknown, sanitize?: Sanitizer): MappedError {
  const clean = sanitize ?? ((text: string) => sanitizeText(text));
  if (error instanceof ApiError) {
    return { status: error.status, envelope: error.toEnvelope(clean) };
  }
  if (error instanceof ZodError) {
    return {
      status: 422,
      envelope: envelope(
        'validation_failed',
        '请求参数校验失败',
        {
          issues: error.issues.map((issue) => ({
            path: issue.path.map(String).join('.'),
            message: issue.message,
          })),
        },
        clean,
      ),
    };
  }
  if (error instanceof RunControlError) {
    if (error.code === 'not_found') {
      return { status: 404, envelope: envelope('not_found', error.message, undefined, clean) };
    }
    if (error.code === 'invalid_version' || error.code === 'invalid_options') {
      return { status: 400, envelope: envelope('bad_request', error.message, undefined, clean) };
    }
    return { status: 409, envelope: envelope('conflict', error.message, { reason: error.code }, clean) };
  }
  if (error instanceof SessionError) {
    if (error.code === 'not_found') {
      return { status: 404, envelope: envelope('not_found', error.message, undefined, clean) };
    }
    if (error.code === 'invalid_settings') {
      return { status: 422, envelope: envelope('validation_failed', error.message, undefined, clean) };
    }
    if (error.code === 'corrupt') {
      return { status: 500, envelope: envelope('internal', error.message, undefined, clean) };
    }
    return { status: 409, envelope: envelope('conflict', error.message, { reason: error.code }, clean) };
  }
  if (error instanceof SpecPatchError) {
    if (error.code === 'base_revision_not_found' || error.code === 'revision_not_found') {
      return { status: 404, envelope: envelope('not_found', error.message, undefined, clean) };
    }
    if (error.code === 'invalid_input' || error.code === 'invalid_patch') {
      return { status: 422, envelope: envelope('validation_failed', error.message, undefined, clean) };
    }
    return { status: 409, envelope: envelope('conflict', error.message, { reason: error.code }, clean) };
  }
  if (error instanceof JsonPatchError) {
    return { status: 422, envelope: envelope('validation_failed', error.message, { reason: error.code }, clean) };
  }
  if (error instanceof RoleMemoryError) {
    if (error.code === 'target_missing' || error.code === 'batch_missing') {
      return { status: 404, envelope: envelope('not_found', error.message, undefined, clean) };
    }
    if (
      error.code === 'duplicate_batch_id' ||
      error.code === 'duplicate_idempotency' ||
      error.code === 'scope_locked' ||
      error.code === 'lock_timeout'
    ) {
      return { status: 409, envelope: envelope('conflict', error.message, { reason: error.code }, clean) };
    }
    return { status: 422, envelope: envelope('validation_failed', error.message, { reason: error.code }, clean) };
  }
  if (error instanceof SettingsValidationError) {
    return {
      status: error.code === 'corrupt_settings' ? 409 : 422,
      envelope: envelope(
        error.code === 'corrupt_settings' ? 'conflict' : 'validation_failed',
        error.message,
        { reason: error.code },
        clean,
      ),
    };
  }
  if (error instanceof RoundsValidationError) {
    return { status: 422, envelope: envelope('validation_failed', error.message, { reason: error.code }, clean) };
  }
  if (error instanceof StagingError) {
    if (error.code === 'version_missing' || error.code === 'path_invalid') {
      return { status: 400, envelope: envelope('bad_request', error.message, { reason: error.code }, clean) };
    }
    if (error.code === 'version_conflict' || error.code === 'manifest_invalid') {
      return { status: 409, envelope: envelope('conflict', error.message, { reason: error.code }, clean) };
    }
    return { status: 422, envelope: envelope('validation_failed', error.message, { reason: error.code }, clean) };
  }
  if (error instanceof RunLockConflictError) {
    return { status: 409, envelope: envelope('conflict', error.message, undefined, clean) };
  }
  if (error instanceof RecordIdError) {
    return { status: 400, envelope: envelope('bad_request', error.message, undefined, clean) };
  }
  if (error instanceof CoreUnavailableError) {
    return { status: 503, envelope: envelope('core_unavailable', error.message, undefined, clean) };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { status: 500, envelope: envelope('internal', message || '内部错误', undefined, clean) };
}
