import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiClientError,
  api,
  apiErrorFromResponse,
  errorMessage,
  startPolling,
  subscribeRunEvents,
  subscribeUnauthorized,
} from '../src/api';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

type FetchHandler = (input: string | URL | Request, init?: RequestInit) => Response;

function mockFetch(handler: FetchHandler) {
  const fn = vi.fn((input: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(handler(input, init)),
  );
  vi.stubGlobal('fetch', fn);
  return fn;
}

async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  closed = false;
  closeCalls = 0;
  onerror: ((event: Event) => void) | null = null;
  onopen: ((event: Event) => void) | null = null;
  private readonly listeners = new Map<string, Array<(event: MessageEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    const current = this.listeners.get(type) ?? [];
    current.push(listener);
    this.listeners.set(type, current);
  }

  close(): void {
    this.closeCalls += 1;
    this.closed = true;
  }

  emitError(): void {
    this.onerror?.({} as Event);
  }

  emitOpen(): void {
    this.onopen?.({} as Event);
  }

  emitEvent(type: string, data: unknown): void {
    this.emitRaw(type, JSON.stringify(data));
  }

  emitRaw(type: string, data: string): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data } as MessageEvent);
    }
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  FakeEventSource.instances = [];
});

describe('api session expiry handling', () => {
  it('notifies unauthorized listeners on 401 but not on failed token login', async () => {
    mockFetch(() =>
      jsonResponse(401, { error: { code: 'unauthorized', message: '认证凭据无效' } }),
    );
    let expired = 0;
    const unsubscribe = subscribeUnauthorized(() => {
      expired += 1;
    });
    try {
      await expect(api('/api/approvals?status=pending')).rejects.toMatchObject({
        status: 401,
        code: 'unauthorized',
      });
      expect(expired).toBe(1);

      await expect(
        api('/api/auth/session', { method: 'POST', body: { token: 'bad-token' } }),
      ).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
      // Token exchange failures are handled by the login form, not as expiry.
      expect(expired).toBe(1);
    } finally {
      unsubscribe();
    }
  });

  it('does not notify listeners after they unsubscribe', async () => {
    mockFetch(() => jsonResponse(401, { error: { code: 'unauthorized', message: '未认证' } }));
    let expired = 0;
    const unsubscribe = subscribeUnauthorized(() => {
      expired += 1;
    });
    unsubscribe();
    await expect(api('/api/runs')).rejects.toBeInstanceOf(ApiClientError);
    expect(expired).toBe(0);
  });

  it('switches to login state and stops polling timers when a poll returns 401', async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(() =>
      jsonResponse(401, { error: { code: 'unauthorized', message: '会话失效' } }),
    );
    let state: {
      status: 'ready' | 'login';
      bootstrap: unknown;
      pendingApprovals: unknown[];
    } = { status: 'ready', bootstrap: { app: { name: 'crw2' } }, pendingApprovals: [{ id: 'ap-1' }] };
    const unsubscribe = subscribeUnauthorized(() => {
      state = { status: 'login', bootstrap: null, pendingApprovals: [] };
    });
    const poll = vi.fn(async () => {
      try {
        await api('/api/approvals?status=pending');
      } catch {
        // The expiry listener performs the transition; polling itself stops.
      }
    });
    try {
      const stop = startPolling(poll, 3000);
      await flushMicrotasks();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(poll).toHaveBeenCalledTimes(1);
      expect(state).toEqual({ status: 'login', bootstrap: null, pendingApprovals: [] });

      await vi.advanceTimersByTimeAsync(9000);
      expect(poll).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      stop();
    } finally {
      unsubscribe();
    }
  });

  it('parses report error envelopes through the shared client error shape', async () => {
    let expired = 0;
    const unsubscribe = subscribeUnauthorized(() => {
      expired += 1;
    });
    try {
      const forbidden = await apiErrorFromResponse(
        jsonResponse(403, { error: { code: 'forbidden', message: '请求来源不被允许' } }),
      );
      expect(forbidden).toBeInstanceOf(ApiClientError);
      expect(forbidden.status).toBe(403);
      expect(forbidden.code).toBe('forbidden');
      expect(errorMessage(forbidden)).toBe('请求来源不被允许（forbidden）');
      expect(expired).toBe(0);

      const unauthorized = await apiErrorFromResponse(
        jsonResponse(401, { error: { code: 'unauthorized', message: '未认证' } }),
      );
      expect(errorMessage(unauthorized)).toBe('未认证（unauthorized）');
      expect(expired).toBe(1);
    } finally {
      unsubscribe();
    }
  });

  it('falls back to generic code/message for non-JSON or malformed error bodies', async () => {
    mockFetch(() => new Response('gateway timeout', { status: 504 }));
    const plain = await api('/api/runs').catch((error: unknown) => error);
    expect(plain).toBeInstanceOf(ApiClientError);
    expect(plain).toMatchObject({ status: 504, code: 'http_error' });
    expect(errorMessage(plain)).toBe('请求失败（504）（http_error）');

    mockFetch(() => jsonResponse(422, { unexpected: true }));
    const malformed = await api('/api/runs').catch((error: unknown) => error);
    expect(malformed).toMatchObject({
      status: 422,
      code: 'http_error',
      message: '请求失败（422）',
    });

    mockFetch(() => jsonResponse(200, { ok: true }));
    await expect(api<{ ok: boolean }>('/api/runs')).resolves.toEqual({ ok: true });
  });

  it('serializes JSON bodies and sends the same-origin cookie', async () => {
    const fetchMock = mockFetch(() => jsonResponse(200, { ok: true }));
    await api('/api/runs', { method: 'POST', body: { a: 1 } });
    const [path, init] = fetchMock.mock.calls[0]!;
    expect(path).toBe('/api/runs');
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('same-origin');
    expect(init?.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(init?.body).toBe(JSON.stringify({ a: 1 }));
  });
});

describe('run event stream recovery', () => {
  it('reports connection recovery on reopen even when no new event arrives', async () => {
    mockFetch(() => jsonResponse(200, {}));
    vi.stubGlobal('EventSource', FakeEventSource);
    const onEvent = vi.fn();
    const onConnectionError = vi.fn();
    const onOpen = vi.fn();
    const unsubscribe = subscribeRunEvents('r-20260101-abcd', {
      onEvent,
      onConnectionError,
      onOpen,
    });
    const source = FakeEventSource.instances[0]!;
    expect(source.url).toBe('/api/runs/r-20260101-abcd/stream');

    source.emitError();
    expect(onConnectionError).toHaveBeenCalledTimes(1);
    await flushMicrotasks();
    expect(onEvent).not.toHaveBeenCalled();

    source.emitOpen();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onEvent).not.toHaveBeenCalled();

    unsubscribe();
    expect(source.closeCalls).toBe(1);
    expect(source.closed).toBe(true);
  });

  it('keeps the stream open on non-401 probe failures and ignores malformed frames', async () => {
    let probes = 0;
    mockFetch(() => {
      probes += 1;
      return jsonResponse(500, { error: { code: 'internal', message: '临时错误' } });
    });
    vi.stubGlobal('EventSource', FakeEventSource);
    const onEvent = vi.fn();
    const onConnectionError = vi.fn();
    const onOpen = vi.fn();
    const unsubscribe = subscribeRunEvents('r-20260101-abcd', {
      onEvent,
      onConnectionError,
      onOpen,
    });
    const source = FakeEventSource.instances[0]!;
    try {
      source.onerror?.({} as Event);
      expect(onConnectionError).toHaveBeenCalledTimes(1);
      // A second error while the probe is in flight must not start another probe.
      source.onerror?.({} as Event);
      await flushMicrotasks();
      expect(probes).toBe(1);
      expect(source.closed).toBe(false);
      expect(source.closeCalls).toBe(0);

      // Malformed JSON frames are ignored instead of crashing the stream.
      source.emitRaw('run.started', '{not-json');
      expect(onEvent).toHaveBeenCalledTimes(0);
      source.emitEvent('node.started', {
        version: 1,
        id: 'r-20260101-abcd:1',
        seq: 1,
        ts: '2026-01-01T00:00:00.000Z',
        type: 'node.started',
        data: { nodeId: 'encode' },
      });
      expect(onEvent).toHaveBeenCalledTimes(1);

      source.emitOpen();
      expect(onOpen).toHaveBeenCalledTimes(1);
      expect(source.closed).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('closes the stream on 401, notifies login and allows re-login afterwards', async () => {
    let mode: 'expired' | 'ok' = 'expired';
    const fetchMock = mockFetch((input) => {
      if (mode === 'expired') {
        return jsonResponse(401, { error: { code: 'unauthorized', message: '认证凭据无效' } });
      }
      if (String(input) === '/api/auth/session') {
        return jsonResponse(200, { authenticated: true });
      }
      return jsonResponse(200, { app: { name: 'crw2' } });
    });
    vi.stubGlobal('EventSource', FakeEventSource);
    let expired = 0;
    const unsubscribeAuth = subscribeUnauthorized(() => {
      expired += 1;
    });
    const onConnectionError = vi.fn();
    const unsubscribe = subscribeRunEvents('r-20260101-abcd', {
      onEvent: vi.fn(),
      onConnectionError,
    });
    const source = FakeEventSource.instances[0]!;
    try {
      source.emitError();
      await flushMicrotasks();
      expect(source.closed).toBe(true);
      expect(source.closeCalls).toBe(1);
      expect(expired).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Late browser error/retry callbacks after close must be ignored.
      source.emitError();
      expect(onConnectionError).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // After the user logs in again, authenticated requests succeed without
      // any extra expiry notification.
      mode = 'ok';
      await expect(
        api('/api/auth/session', { method: 'POST', body: { token: 'token-1' } }),
      ).resolves.toEqual({ authenticated: true });
      await expect(api('/api/bootstrap')).resolves.toEqual({ app: { name: 'crw2' } });
      expect(expired).toBe(1);
    } finally {
      unsubscribe();
      unsubscribeAuth();
    }
  });
});
