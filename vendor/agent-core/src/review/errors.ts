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
  | 'io_error';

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
