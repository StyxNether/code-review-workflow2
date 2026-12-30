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

export interface AbortTimeoutOptions {
  /** Hard deadline in milliseconds; also aborts the signal passed to `operation`. */
  timeoutMs: number;
  /** Optional caller signal; aborting it rejects immediately and aborts `operation`. */
  signal?: AbortSignal;
  timeoutMessage: string;
  abortMessage?: string;
}

/**
 * Enforces a hard timeout/cancellation boundary around an async operation that
 * accepts an AbortSignal. Rejects even when the operation ignores its signal
 * (e.g. a misbehaving ChatModelPort), while still aborting the provided signal.
 */
export async function withAbortTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  options: AbortTimeoutOptions,
): Promise<T> {
  const abortError = (message: string): Error => createMessage('AbortError', message);
  if (options.signal?.aborted) {
    throw abortError(options.abortMessage ?? '操作已取消');
  }
  const controller = new AbortController();
  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      callback();
    };
    const timer = setTimeout(() => {
      controller.abort();
      finish(() => reject(abortError(options.timeoutMessage)));
    }, options.timeoutMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as unknown as { unref: () => void }).unref();
    }
    const onAbort = (): void => {
      controller.abort();
      finish(() => reject(abortError(options.abortMessage ?? '操作已取消')));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    operation(controller.signal).then(
      (value) => finish(() => resolve(value)),
      // Forward the operation's rejection reason unchanged.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      (error: unknown) => finish(() => reject(error)),
    );
  });
}
