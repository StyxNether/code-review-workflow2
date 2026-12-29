/** Creates an Error with a custom name (used for cross-boundary abort errors). */
export function createMessage(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

/** True when an AbortSignal has been aborted. */
export function isAbortSignal(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

/** True when an error represents cancellation/abort rather than a runtime failure. */
export function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const candidate = error as { name?: unknown; code?: unknown };
  return candidate.name === 'AbortError' || candidate.code === 'aborted' || candidate.code === 'ABORT_ERR';
}
