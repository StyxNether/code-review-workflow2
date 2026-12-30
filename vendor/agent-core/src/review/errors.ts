import { StorageError } from '../storage/errors.js';

/**
 * Review failure codes; every ReviewError maps to CLI exit code 2 (Design §10.3).
 * `storage_error`/`internal_error`/`io_error` distinguish database/storage faults,
 * programming or unexpected internal faults, and filesystem/network I/O faults.
 */
export type ReviewErrorCode =
  | 'invalid_params'
  | 'not_found'
  | 'unsupported_file'
  | 'permission_denied'
  | 'no_files'
  | 'model_error'
  | 'invalid_model_output'
  | 'all_files_failed'
  | 'cancelled'
  | 'storage_error'
  | 'internal_error'
  | 'io_error';

/** Classes for unexpected failures thrown outside explicit ReviewError paths. */
export type ReviewFailureClass = 'storage_error' | 'internal_error' | 'io_error';

// StorageError codes (including `io_error`, the storage layer's default) that
// can survive as plain strings through agent/runtime error wrappers.
// Generic codes that overlap with LLMError (e.g. `not_found` for HTTP 404)
// are intentionally excluded; TaskError.source carries storage provenance.
const STORAGE_FAILURE_CODES = new Set([
  'open_failed',
  'migration_failed',
  'invalid_data',
  'conflict',
  'unrecoverable',
  'io_error',
]);

const PROGRAMMING_ERROR_NAMES = new Set([
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'EvalError',
  'URIError',
]);

const IO_FAILURE_CODES = new Set([
  'EACCES',
  'EPERM',
  'ENOENT',
  'EISDIR',
  'ENOTDIR',
  'ENOSPC',
  'EROFS',
  'EMFILE',
  'ENFILE',
  'EBUSY',
  'EEXIST',
  'ELOOP',
  'ENAMETOOLONG',
  'EIO',
  'EXDEV',
  'ENOTEMPTY',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'EPIPE',
  'ECONNABORTED',
]);

const NODE_ERRNO_CODE = /^E[A-Z0-9]+$/;

/**
 * Classifies a plain error code string (e.g. TaskRuntime `error.code`) into a
 * storage, programming or I/O failure class; returns undefined for model or
 * domain-specific codes so callers keep their own semantics.
 */
export function classifyReviewFailureCode(code: string | undefined): ReviewFailureClass | undefined {
  if (code === undefined || code === '') {
    return undefined;
  }
  if (code.startsWith('SQLITE_') || STORAGE_FAILURE_CODES.has(code)) {
    return 'storage_error';
  }
  if (PROGRAMMING_ERROR_NAMES.has(code)) {
    return 'internal_error';
  }
  if (IO_FAILURE_CODES.has(code)) {
    return 'io_error';
  }
  return undefined;
}

/**
 * Classifies an unexpected thrown error so database/storage failures and
 * programming bugs are not misreported as I/O errors. Returns undefined when
 * the error carries no reliable classification signal.
 */
export function classifyReviewFailure(error: unknown): ReviewFailureClass | undefined {
  if (error instanceof StorageError) {
    return 'storage_error';
  }
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const candidate = error as { code?: unknown; name?: unknown; syscall?: unknown };
  const name = typeof candidate.name === 'string' ? candidate.name : undefined;
  const code = typeof candidate.code === 'string' ? candidate.code : undefined;
  if (name === 'SqliteError') {
    return 'storage_error';
  }
  const byCode = classifyReviewFailureCode(code);
  if (byCode !== undefined) {
    return byCode;
  }
  if (name !== undefined && PROGRAMMING_ERROR_NAMES.has(name)) {
    return 'internal_error';
  }
  // Fallback for other Node.js errno exceptions (fs/net) that carry a syscall.
  if (code !== undefined && typeof candidate.syscall === 'string' && NODE_ERRNO_CODE.test(code)) {
    return 'io_error';
  }
  return undefined;
}

export const REVIEW_FAILURE_PREFIX: Record<ReviewFailureClass, string> = {
  storage_error: '审查存储失败',
  internal_error: '审查内部错误',
  io_error: '审查执行失败',
};

export type ReviewReadFailureCode =
  | 'unsupported_file'
  | 'not_found'
  | 'permission_denied'
  | 'io_error';

/**
 * Maps `read_file`'s structured error text to a review error code. The file
 * reader reports errors as human-readable `错误：…` text without a machine
 * code, so keep every classification in this single helper.
 */
export function classifyReviewReadFailure(content: string): ReviewReadFailureCode {
  const text = content.startsWith('错误：') ? content.slice('错误：'.length) : content;
  if (/^(文件过大（|路径是目录|不支持读取|文件看起来是二进制|BOM 声明的编码|无法可靠判定文本编码|解码)/.test(text)) {
    return 'unsupported_file';
  }
  if (text.startsWith('文件不存在：')) {
    return 'not_found';
  }
  if (
    text.startsWith('数据目录禁止访问') ||
    text.startsWith('无法解析路径的真实路径') ||
    text.startsWith('禁止访问') ||
    text.startsWith('路径超出工作区范围：') ||
    /^(无法读取文件信息：|读取文件失败：).*(EACCES|EPERM)/.test(text)
  ) {
    return 'permission_denied';
  }
  return 'io_error';
}

/** Review execution failure; CLI maps any ReviewError to exit code 2. */
export class ReviewError extends Error {
  readonly code: ReviewErrorCode;
  readonly exitCode = 2;

  constructor(message: string, code: ReviewErrorCode, options?: { cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ReviewError';
    this.code = code;
  }
}
