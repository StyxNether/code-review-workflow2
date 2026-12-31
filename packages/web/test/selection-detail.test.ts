import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api';
import { createLatestRequestGate } from '../src/latest-request';
import { detailForSelection, loadGatedDetail } from '../src/selected-detail';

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

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('detail selection guards', () => {
  it('matches details by their own id field for workflows, roles and sessions', () => {
    const workflow = { workflowId: 'review-fix-loop' };
    expect(detailForSelection(workflow, 'review-fix-loop', (item) => item.workflowId)).toBe(workflow);
    expect(detailForSelection(workflow, 'parallel-review', (item) => item.workflowId)).toBeNull();
    expect(detailForSelection(workflow, null, (item) => item.workflowId)).toBeNull();

    const memory = { role: 'reviewer' };
    expect(detailForSelection(memory, 'encoder', (item) => item.role)).toBeNull();
    expect(detailForSelection(memory, 'reviewer', (item) => item.role)).toBe(memory);

    const session = { session: { id: 's-2' } };
    expect(detailForSelection(session, 's-1', (item) => item.session.id)).toBeNull();
    expect(detailForSelection(session, 's-2', (item) => item.session.id)).toBe(session);
  });

  it('hides old detail on selection change and drops late responses via the latest-request gate', async () => {
    const pending = new Map<string, Deferred<Response>>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const url = String(input);
        const created = deferred<Response>();
        pending.set(url, created);
        return created.promise;
      }),
    );
    const gate = createLatestRequestGate();
    const workflowA = { workflowId: 'review-fix-loop' };
    const workflowB = { workflowId: 'parallel-review' };
    let detail: { workflowId: string } | null = workflowA;
    let error: string | null = null;
    const currentDetail = (): { workflowId: string } | null => detail;
    const setCurrentDetail = (value: { workflowId: string } | null): void => {
      detail = value;
    };
    const applied: string[] = [];
    const runLoad = (workflowId: string) =>
      loadGatedDetail({
        gate,
        load: () => api<{ workflowId: string }>(`/api/workflows/${workflowId}`),
        onSuccess: (data) => {
          applied.push(data.workflowId);
          setCurrentDetail(data);
        },
        onError: (message) => {
          error = message;
        },
      });

    let selectedId = 'review-fix-loop';
    const loadA = runLoad(selectedId);

    // Clicking workflow B: A's detail must immediately stop being rendered.
    selectedId = 'parallel-review';
    expect(detailForSelection(currentDetail(), selectedId, (item) => item.workflowId)).toBeNull();
    setCurrentDetail(null);

    const loadB = runLoad(selectedId);
    pending.get('/api/workflows/parallel-review')!.resolve(jsonResponse(200, workflowB));
    await loadB;
    expect(applied).toEqual(['parallel-review']);
    expect(currentDetail()?.workflowId).toBe('parallel-review');

    // A late response for the previously selected workflow is discarded.
    pending.get('/api/workflows/review-fix-loop')!.resolve(jsonResponse(200, workflowA));
    await loadA;
    expect(applied).toEqual(['parallel-review']);
    expect(currentDetail()?.workflowId).toBe('parallel-review');
    expect(error).toBeNull();

    // Actions only receive a target when detail matches the selection.
    expect(detailForSelection(currentDetail(), 'other-workflow', (item) => item.workflowId)).toBeNull();
    expect(detailForSelection(currentDetail(), 'parallel-review', (item) => item.workflowId)).toBe(
      currentDetail(),
    );
  });

  it('keeps detail cleared and reports the error when the new selection fails to load', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(404, { error: { code: 'not_found', message: '工作流不存在：missing' } }),
      ),
    );
    const gate = createLatestRequestGate();
    let detail: { workflowId: string } | null = { workflowId: 'review-fix-loop' };
    let error: string | null = null;
    const currentDetail = (): { workflowId: string } | null => detail;
    const setCurrentDetail = (value: { workflowId: string } | null): void => {
      detail = value;
    };
    const selectedId = 'missing';

    // Old workflow detail is hidden as soon as another workflow is selected.
    expect(detailForSelection(currentDetail(), selectedId, (item) => item.workflowId)).toBeNull();
    setCurrentDetail(null);

    const applied: string[] = [];
    const result = await loadGatedDetail({
      gate,
      load: () => api<{ workflowId: string }>(`/api/workflows/${selectedId}`),
      onSuccess: (data) => {
        applied.push(data.workflowId);
        setCurrentDetail(data);
      },
      onError: (message) => {
        error = message;
      },
    });

    expect(result).toBeNull();
    expect(applied).toEqual([]);
    expect(currentDetail()).toBeNull();
    expect(error).toBe('工作流不存在：missing（not_found）');
  });
});
