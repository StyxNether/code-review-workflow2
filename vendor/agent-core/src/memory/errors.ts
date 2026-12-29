export type MemoryErrorCode = 'validation' | 'secret_rejected' | 'not_found' | 'conflict';

/** Memory-layer failure with a stable machine code and user-readable message. */
export class MemoryError extends Error {
  readonly code: MemoryErrorCode;

  constructor(message: string, code: MemoryErrorCode = 'validation') {
    super(message);
    this.name = 'MemoryError';
    this.code = code;
  }
}
