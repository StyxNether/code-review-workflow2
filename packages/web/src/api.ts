import {
  WORKFLOW_EVENT_TYPES,
  type EventEnvelopeV1,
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
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text.length > 0 ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    parsed = text;
  }
  if (!response.ok) {
    const envelope =
      parsed !== null && typeof parsed === 'object'
        ? (parsed as { error?: { code?: unknown; message?: unknown; details?: unknown } })
        : undefined;
    const code = typeof envelope?.error?.code === 'string' ? envelope.error.code : 'http_error';
    const message =
      typeof envelope?.error?.message === 'string'
        ? envelope.error.message
        : `请求失败（${response.status}）`;
    throw new ApiClientError(response.status, code, message, envelope?.error?.details);
  }
  return parsed as T;
}

/** Readable error text for inline UI notices. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiClientError) return `${error.message}（${error.code}）`;
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Subscribes to a run's durable SSE stream via EventSource. EventSource handles
 * `Last-Event-ID` reconnection automatically; the server replays persisted
 * events from SQLite when reconnecting.
 */
export function subscribeRunEvents(
  runId: string,
  handlers: {
    onEvent: (event: EventEnvelopeV1) => void;
    onConnectionError?: () => void;
  },
): () => void {
  const source = new EventSource(`/api/runs/${encodeURIComponent(runId)}/stream`);
  for (const type of WORKFLOW_EVENT_TYPES) {
    source.addEventListener(type, (rawEvent) => {
      try {
        const parsed = JSON.parse((rawEvent as MessageEvent).data) as EventEnvelopeV1;
        handlers.onEvent(parsed);
      } catch {
        // Ignore malformed frames; durable replay will resend on reconnect.
      }
    });
  }
  source.onerror = () => {
    handlers.onConnectionError?.();
  };
  return () => {
    source.close();
  };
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
