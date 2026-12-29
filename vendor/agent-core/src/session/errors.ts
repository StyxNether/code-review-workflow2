export type SessionErrorCode = 'not_found' | 'invalid_state' | 'conflict';

/** Session-layer failure with a stable machine code. */
export class SessionError extends Error {
  readonly code: SessionErrorCode;

  constructor(message: string, code: SessionErrorCode = 'invalid_state') {
    super(message);
    this.name = 'SessionError';
    this.code = code;
  }
}
