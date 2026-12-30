export type AgentErrorCode =
  | 'session_not_found'
  | 'run_active'
  | 'invalid_input'
  | 'cancelled'
  | 'timeout'
  | 'loop_detected'
  | 'too_many_failures'
  | 'budget_exceeded'
  | 'approval_conflict'
  | 'review_session_read_only'
  | 'not_initialized';

/** Runtime-level failure surfaced without leaking framework error types. */
export class AgentError extends Error {
  readonly code: AgentErrorCode;
  readonly retryable: boolean;

  constructor(message: string, code: AgentErrorCode, options?: { retryable?: boolean; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AgentError';
    this.code = code;
    this.retryable = options?.retryable ?? false;
  }
}
