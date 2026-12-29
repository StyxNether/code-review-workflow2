export type StorageErrorCode =
  | 'open_failed'
  | 'migration_failed'
  | 'invalid_data'
  | 'not_found'
  | 'conflict'
  | 'unrecoverable'
  | 'io_error';

/** Storage-layer failure with a stable machine code and actionable message. */
export class StorageError extends Error {
  readonly code: StorageErrorCode;

  constructor(message: string, code: StorageErrorCode = 'io_error', options?: ErrorOptions) {
    super(message, options);
    this.name = 'StorageError';
    this.code = code;
  }
}
