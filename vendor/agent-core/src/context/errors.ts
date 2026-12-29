export type ContextErrorCode = 'session_not_found' | 'static_prefix_changed' | 'invalid_state';

/** Context-layer failure with a stable machine code. */
export class ContextError extends Error {
  readonly code: ContextErrorCode;

  constructor(message: string, code: ContextErrorCode = 'invalid_state') {
    super(message);
    this.name = 'ContextError';
    this.code = code;
  }
}
