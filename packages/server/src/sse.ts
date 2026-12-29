import type { EventEnvelopeV1 } from '@crw2/workflow';

export interface RunEventListener {
  (event: EventEnvelopeV1): void;
}

/** In-process pub/sub hub bridging persisted run events to SSE subscribers. */
export class RunEventBroker {
  private readonly listeners = new Map<string, Set<RunEventListener>>();

  subscribe(runId: string, listener: RunEventListener): () => void {
    let set = this.listeners.get(runId);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(runId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(runId);
      if (current === undefined) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(runId);
    };
  }

  publish(event: EventEnvelopeV1): void {
    const runId = event.runId;
    if (runId === undefined) return;
    const set = this.listeners.get(runId);
    if (set === undefined) return;
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch {
        // A broken subscriber must never disrupt the producer.
      }
    }
  }

  subscriberCount(runId: string): number {
    return this.listeners.get(runId)?.size ?? 0;
  }
}

/**
 * SSE frame for durable events: `id: <seq>`, `event: <type>`, envelope JSON
 * as data (Design §12). `Last-Event-ID` is the seq (or `<runId>:<seq>`).
 */
export function formatDurableSse(event: EventEnvelopeV1): string {
  return `id: ${String(event.seq)}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export interface SseStreamOptions {
  readonly runId: string;
  readonly initialAfter: number;
  readonly heartbeatMs: number;
  readonly bufferLimit: number;
  readonly subscribe: (listener: RunEventListener) => () => void;
  /** Sync replay of persisted envelopes with seq > initialAfter, ordered by seq. */
  readonly replay: () => EventEnvelopeV1[];
  readonly signal?: AbortSignal;
  readonly extraHeaders?: Record<string, string>;
  readonly onClose?: () => void;
}

/**
 * Builds a durable SSE Response: subscribes live, replays persisted events from
 * SQLite, sends 15s heartbeat comments, and disconnects slow consumers so they
 * reconnect with `Last-Event-ID` and replay from the durable event table
 * instead of losing events.
 */
export function createSseResponse(options: SseStreamOptions): { response: Response; close(): void } {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let closed = false;
  let lastSent = options.initialAfter;
  let queuedFrames = 0;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: () => void = () => undefined;
  let replaying = false;

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    if (heartbeat !== undefined) clearInterval(heartbeat);
    unsubscribe();
    options.signal?.removeEventListener('abort', onAbort);
    options.onClose?.();
  };

  const closeController = (): void => {
    if (controller === undefined) return;
    const current = controller;
    controller = undefined;
    try {
      current.close();
    } catch {
      // already closed by consumer
    }
  };

  const terminate = (): void => {
    cleanup();
    closeController();
  };

  const onAbort = (): void => terminate();
  if (options.signal !== undefined) {
    if (options.signal.aborted) {
      // The client already went away; still return a valid closed stream.
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
    pull() {
      if (queuedFrames > 0) queuedFrames -= 1;
    },
    cancel() {
      cleanup();
    },
  });

  const enqueueText = (text: string, skipLimit = false): void => {
    if (closed || controller === undefined) return;
    try {
      controller.enqueue(encoder.encode(text));
      if (skipLimit) return;
      queuedFrames += 1;
      // Slow consumer: drop the connection; durable replay recovers on reconnect.
      if (queuedFrames > options.bufferLimit) {
        terminate();
      }
    } catch {
      terminate();
    }
  };

  const sendEnvelope = (event: EventEnvelopeV1): void => {
    if (closed || replaying) return;
    if (event.runId !== options.runId) return;
    if (event.seq <= lastSent) return;
    lastSent = event.seq;
    enqueueText(formatDurableSse(event));
  };

  if (!closed && !(options.signal?.aborted === true)) {
    unsubscribe = options.subscribe(sendEnvelope);
    // Replay after subscribing so events published during replay are not lost;
    // monotonic `lastSent` skips duplicates. Replay bursts bypass the slow
    // consumer limit so a reconnect catches up in one pass.
    replaying = true;
    const replayBudget = Math.max(1000, options.bufferLimit * 4);
    let replayed = 0;
    let replayTruncated = false;
    try {
      for (const event of options.replay()) {
        if (closed) break;
        if (event.runId !== options.runId) continue;
        if (event.seq <= lastSent) continue;
        if (replayed >= replayBudget) {
          replayTruncated = true;
          break;
        }
        lastSent = event.seq;
        enqueueText(formatDurableSse(event), true);
        replayed += 1;
      }
    } finally {
      replaying = false;
    }
    if (replayTruncated) {
      // Large histories page via reconnect + Last-Event-ID so a single replay
      // never buffers unbounded frames in memory.
      terminate();
    } else if (!closed) {
      heartbeat = setInterval(() => {
        enqueueText(': heartbeat\n\n', true);
      }, options.heartbeatMs);
      const timer = heartbeat as { unref?: () => void };
      timer.unref?.();
    }
  } else {
    terminate();
  }

  const response = new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...(options.extraHeaders ?? {}),
    },
  });
  return { response, close: terminate };
}
