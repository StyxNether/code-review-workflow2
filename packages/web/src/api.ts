import {
  EPHEMERAL_WORKFLOW_EVENT_TYPES,
  WORKFLOW_EVENT_TYPES,
  type EphemeralEventEnvelopeV1,
  type EventEnvelopeV1,
  type RunEventsResponseDto,
} from '@crw2/workflow/protocol';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface ApiRequestInit {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
}

type UnauthorizedListener = () => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();

/**
 * Subscribes to session-expiry notifications raised when any API call (other
 * than the token login exchange) receives a 401/unauthorized response.
 */
export function subscribeUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

function notifyUnauthorized(): void {
  for (const listener of [...unauthorizedListeners]) {
    try {
      listener();
    } catch {
      // A broken listener must not prevent other subscribers from observing expiry.
    }
  }
}

function parseResponseText(text: string): unknown {
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function buildApiClientError(
  status: number,
  parsed: unknown,
  notifyOnUnauthorized: boolean,
): ApiClientError {
  const envelope =
    parsed !== null && typeof parsed === 'object'
      ? (parsed as { error?: { code?: unknown; message?: unknown; details?: unknown } })
      : undefined;
  const code = typeof envelope?.error?.code === 'string' ? envelope.error.code : 'http_error';
  const message =
    typeof envelope?.error?.message === 'string'
      ? envelope.error.message
      : `请求失败（${status}）`;
  if (notifyOnUnauthorized && (status === 401 || code === 'unauthorized')) {
    notifyUnauthorized();
  }
  return new ApiClientError(status, code, message, envelope?.error?.details);
}

/** JSON API client using the HttpOnly session cookie (same-origin fetch). */
export async function api<T>(path: string, init: ApiRequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {};
  let body: string | undefined;
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(init.body);
  }
  const response = await fetch(path, {
    method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
    headers,
    ...(body !== undefined ? { body } : {}),
    credentials: 'same-origin',
    ...(init.signal !== undefined ? { signal: init.signal } : {}),
  });
  const parsed = parseResponseText(await response.text());
  if (!response.ok) {
    // A wrong token on the login form is a normal validation error shown
    // inline; only failures of authenticated calls mean the session expired.
    const isLoginExchange = path === '/api/auth/session' || path.startsWith('/api/auth/session?');
    throw buildApiClientError(response.status, parsed, !isLoginExchange);
  }
  return parsed as T;
}

/**
 * Converts a failed fetch Response into the same ApiClientError shape as
 * `api()`, including the unified 401 session-expiry notification.
 */
export async function apiErrorFromResponse(response: Response): Promise<ApiClientError> {
  const parsed = parseResponseText(await response.text());
  return buildApiClientError(response.status, parsed, true);
}

/** Readable error text for inline UI notices. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiClientError) return `${error.message}（${error.code}）`;
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Runs `task` immediately and then every `intervalMs` until stopped or until
 * the session becomes unauthorized. Polling timers therefore never keep
 * hammering the API after a cookie expires or the server restarts.
 */
export function startPolling(task: () => void | Promise<void>, intervalMs: number): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let unsubscribe: (() => void) | null = null;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    unsubscribe?.();
    unsubscribe = null;
  };
  unsubscribe = subscribeUnauthorized(stop);
  const run = (): void => {
    if (stopped) return;
    try {
      const result = task();
      if (result !== undefined && typeof (result as Promise<void>).then === 'function') {
        void (result as Promise<void>).catch(() => undefined);
      }
    } catch {
      // Transient poll failures retry on the next tick; auth expiry stops polling.
    }
  };
  run();
  if (!stopped) timer = setInterval(run, intervalMs);
  return stop;
}

/**
 * Subscribes to a run's SSE stream via EventSource. Durable frames carry an
 * `id`/`seq` and are replayed from SQLite on reconnect (native `Last-Event-ID`
 * behavior). Live-only frames (`ephemeral: true`, no `id`) are delivered to
 * `onEphemeralEvent` and never replayed. On connection errors we probe a
 * lightweight authenticated endpoint so an expired session does not loop on
 * EventSource reconnects; network failures keep the native retry behavior.
 */
export function subscribeRunEvents(
  runId: string,
  handlers: {
    onEvent: (event: EventEnvelopeV1) => void;
    onEphemeralEvent?: (event: EphemeralEventEnvelopeV1) => void;
    onConnectionError?: () => void;
    onOpen?: () => void;
  },
): () => void {
  const source = new EventSource(`/api/runs/${encodeURIComponent(runId)}/stream`);
  let closed = false;
  let probing = false;
  const listenedTypes = new Set<string>([
    ...WORKFLOW_EVENT_TYPES,
    ...EPHEMERAL_WORKFLOW_EVENT_TYPES,
  ]);
  for (const type of listenedTypes) {
    source.addEventListener(type, (rawEvent) => {
      try {
        const parsed = JSON.parse((rawEvent as MessageEvent).data) as unknown;
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        const record = parsed as Record<string, unknown>;
        if (record.ephemeral === true) {
          if (
            typeof record.runId === 'string' &&
            typeof record.ts === 'string' &&
            typeof record.type === 'string'
          ) {
            handlers.onEphemeralEvent?.(parsed as EphemeralEventEnvelopeV1);
          }
          return;
        }
        if (typeof record.seq === 'number' && typeof record.type === 'string') {
          handlers.onEvent(parsed as EventEnvelopeV1);
        }
      } catch {
        // Ignore malformed frames; durable replay will resend on reconnect.
      }
    });
  }
  source.onopen = () => {
    if (closed) return;
    handlers.onOpen?.();
  };
  source.onerror = () => {
    if (closed) return;
    handlers.onConnectionError?.();
    if (probing) return;
    probing = true;
    void api<unknown>('/api/config')
      .then(
        () => undefined,
        (caught: unknown) => {
          if (
            caught instanceof ApiClientError &&
            (caught.status === 401 || caught.code === 'unauthorized') &&
            !closed
          ) {
            closed = true;
            source.close();
          }
        },
      )
      .finally(() => {
        probing = false;
      });
  };
  return () => {
    if (closed) return;
    closed = true;
    source.close();
  };
}

/**
 * Fetches every durable event page for a run. The events endpoint is paginated
 * (default 1000); follow `hasMore`/`lastSeq` until exhausted so timelines for
 * long runs are complete. A cursor that does not advance stops the loop.
 */
export async function fetchAllRunEvents(runId: string): Promise<EventEnvelopeV1[]> {
  const events = new Map<number, EventEnvelopeV1>();
  // Omit `after` on the first request: the server defaults to -1 and rejects
  // negative query integers, so sending `after=-1` would 400.
  let after: number | undefined;
  for (;;) {
    const query = after === undefined ? 'limit=1000' : `after=${String(after)}&limit=1000`;
    const page = await api<RunEventsResponseDto>(
      `/api/runs/${encodeURIComponent(runId)}/events?${query}`,
    );
    for (const event of page.events) events.set(event.seq, event);
    if (page.hasMore !== true || page.events.length === 0) break;
    const lastEvent = page.events[page.events.length - 1]!;
    const nextAfter = typeof page.lastSeq === 'number' ? page.lastSeq : lastEvent.seq;
    if (!Number.isFinite(nextAfter) || nextAfter < 0) break;
    if (after !== undefined && nextAfter <= after) break;
    after = nextAfter;
  }
  return [...events.values()].sort((left, right) => left.seq - right.seq);
}

/** Simple shape summary for collapsed JSON/code previews. */
export function summarizeJson(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return `array[${value.length}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>);
    const preview = keys.slice(0, 6).join(', ');
    return `{ ${preview}${keys.length > 6 ? `, …+${keys.length - 6}` : ''} }`;
  }
  if (typeof value === 'string') {
    return JSON.stringify(value.length > 80 ? `${value.slice(0, 80)}…` : value);
  }
  return String(value);
}
