import { errorMessage } from './api';
import type { LatestRequestGate } from './latest-request';

export interface GatedTaskOptions<T> {
  gate: LatestRequestGate;
  task: () => Promise<T>;
  onSuccess: (value: T) => void;
  onError: (message: string) => void;
  onSettled?: () => void;
}

/**
 * Runs an async task through a latest-request gate: a response or error from a
 * superseded/invalidated request is dropped and never touches page state.
 */
export async function runGatedTask<T>(options: GatedTaskOptions<T>): Promise<T | null> {
  const seq = options.gate.next();
  try {
    const value = await options.task();
    if (!options.gate.isCurrent(seq)) return null;
    options.onSuccess(value);
    return value;
  } catch (caught) {
    if (options.gate.isCurrent(seq)) options.onError(errorMessage(caught));
    return null;
  } finally {
    if (options.gate.isCurrent(seq)) options.onSettled?.();
  }
}
