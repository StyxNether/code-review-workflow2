import { describe, expect, it } from 'vitest';
import { runGatedTask } from '../src/gated-task';
import { createLatestRequestGate } from '../src/latest-request';

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('runGatedTask', () => {
  it('drops stale success responses so older validation results cannot overwrite newer ones', async () => {
    const gate = createLatestRequestGate();
    const first = deferred<string>();
    const second = deferred<string>();
    const applied: string[] = [];
    let settled = 0;

    const firstTask = runGatedTask({
      gate,
      task: () => first.promise,
      onSuccess: (value) => applied.push(value),
      onError: () => {
        throw new Error('unexpected error callback');
      },
      onSettled: () => {
        settled += 1;
      },
    });
    const secondTask = runGatedTask({
      gate,
      task: () => second.promise,
      onSuccess: (value) => applied.push(value),
      onError: () => {
        throw new Error('unexpected error callback');
      },
      onSettled: () => {
        settled += 1;
      },
    });

    second.resolve('newer');
    await secondTask;
    expect(applied).toEqual(['newer']);
    expect(settled).toBe(1);

    first.resolve('older');
    await firstTask;
    expect(applied).toEqual(['newer']);
    expect(settled).toBe(1);
  });

  it('ignores errors from invalidated requests', async () => {
    const gate = createLatestRequestGate();
    const pending = deferred<string>();
    const errors: string[] = [];
    let settled = 0;
    const task = runGatedTask({
      gate,
      task: () => pending.promise,
      onSuccess: () => {
        throw new Error('unexpected success callback');
      },
      onError: (message) => errors.push(message),
      onSettled: () => {
        settled += 1;
      },
    });
    // Editing the textarea invalidates the in-flight request.
    gate.invalidate();
    pending.reject(new Error('network down'));
    await task;
    expect(errors).toEqual([]);
    expect(settled).toBe(0);
  });

  it('reports current failures through errorMessage and settles', async () => {
    const gate = createLatestRequestGate();
    const errors: string[] = [];
    let settled = 0;
    const result = await runGatedTask({
      gate,
      task: () => Promise.reject(new Error('校验失败')),
      onSuccess: () => {
        throw new Error('unexpected success callback');
      },
      onError: (message) => errors.push(message),
      onSettled: () => {
        settled += 1;
      },
    });
    expect(result).toBeNull();
    expect(errors).toEqual(['校验失败']);
    expect(settled).toBe(1);
  });
});
