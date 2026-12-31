import type { EphemeralEventEnvelopeV1, EventEnvelopeV1 } from '@crw2/workflow';

export interface RunEventListener {
  (event: EventEnvelopeV1): void;
}

export interface EphemeralRunEventListener {
  (event: EphemeralEventEnvelopeV1): void;
}

/** In-process pub/sub hub bridging persisted and live run events to SSE subscribers. */
export class RunEventBroker {
  private readonly listeners = new Map<string, Set<RunEventListener>>();
  private readonly ephemeralListeners = new Map<string, Set<EphemeralRunEventListener>>();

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

  subscribeEphemeral(runId: string, listener: EphemeralRunEventListener): () => void {
    let set = this.ephemeralListeners.get(runId);
    if (set === undefined) {
      set = new Set();
      this.ephemeralListeners.set(runId, set);
    }
    set.add(listener);
    return () => {
      const current = this.ephemeralListeners.get(runId);
      if (current === undefined) return;
      current.delete(listener);
      if (current.size === 0) this.ephemeralListeners.delete(runId);
    };
  }

  /** Best-effort live-only delivery; listeners never see replay. */
  publishEphemeral(event: EphemeralEventEnvelopeV1): void {
    const set = this.ephemeralListeners.get(event.runId);
    if (set === undefined) return;
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch {
        // Best-effort: a broken subscriber must never disrupt the producer.
      }
    }
  }

  subscriberCount(runId: string): number {
    return this.listeners.get(runId)?.size ?? 0;
  }

  ephemeralSubscriberCount(runId: string): number {
    return this.ephemeralListeners.get(runId)?.size ?? 0;
  }
}

/**
 * SSE frame for durable events: `id: <seq>`, `event: <type>`, envelope JSON
 * as data (Design §12). `Last-Event-ID` is the seq (or `<runId>:<seq>`).
 */
export function formatDurableSse(event: EventEnvelopeV1): string {
  return `id: ${String(event.seq)}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * SSE frame for live-only events: no `id` line and no seq, so EventSource
 * reconnects keep their durable `Last-Event-ID` cursor and replay only
 * persisted events.
 */
export function formatEphemeralSse(event: EphemeralEventEnvelopeV1): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export interface SseStreamOptions {
  readonly runId: string;
  readonly initialAfter: number;
  readonly heartbeatMs: number;
  readonly bufferLimit: number;
  readonly subscribe: (listener: RunEventListener) => () => void;
  /** Optional live-only subscription (message/reasoning deltas, tool progress). */
  readonly subscribeEphemeral?: (listener: EphemeralRunEventListener) => () => void;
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
 *
 * Buffer accounting tracks frames that have not been consumed yet: frames are
 * held in our own pending queue and pumped into the stream only when the
 * consumer is ready (desiredSize > 0). This avoids counting the stream's
 * internal queue baselines and keeps heartbeats from buffering unbounded on a
 * stuck consumer.
 */
export function createSseResponse(options: SseStreamOptions): { response: Response; close(): void } {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let closed = false;
  let lastSent = options.initialAfter;
  const pending: string[] = [];
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: () => void = () => undefined;
  let unsubscribeEphemeral: () => void = () => undefined;
  let replaying = false;
  // When a replay is truncated by replayBudget, the remaining pending frames
  // must still reach the client before the stream closes; live events stop
  // being accepted (the client reconnects with Last-Event-ID for the rest).
  let finishWhenDrained = false;

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    if (heartbeat !== undefined) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    try {
      unsubscribe();
    } catch {
      // A failing unsubscribe must not prevent the remaining teardown.
    }
    try {
      unsubscribeEphemeral();
    } catch {
      // A failing ephemeral unsubscribe must not prevent teardown.
    }
    try {
      options.signal?.removeEventListener('abort', onAbort);
    } catch {
      // Best-effort listener removal.
    }
    try {
      options.onClose?.();
    } catch {
      // Subscriber cleanup must not prevent stream teardown.
    }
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
    finishWhenDrained = false;
    cleanup();
    pending.length = 0;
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

  /**
   * Number of frames not yet consumed: our pending queue plus the single frame
   * that may already sit in the stream's internal buffer (highWaterMark = 1).
   */
  const queuedFrames = (): number => {
    if (controller === undefined) return pending.length;
    const desired = controller.desiredSize;
    const inStream = desired !== null && desired <= 0 ? 1 : 0;
    return pending.length + inStream;
  };

  const pump = (): void => {
    if (closed || controller === undefined) return;
    while (pending.length > 0) {
      const desired = controller.desiredSize;
      if (desired === null || desired <= 0) return;
      const text = pending.shift()!;
      try {
        controller.enqueue(encoder.encode(text));
      } catch {
        terminate();
        return;
      }
    }
    if (finishWhenDrained) {
      finishWhenDrained = false;
      cleanup();
      closeController();
    }
  };

  const stream = new ReadableStream<Uint8Array>(
    {
      start(ctrl) {
        controller = ctrl;
      },
      pull() {
        pump();
      },
      cancel() {
        finishWhenDrained = false;
        cleanup();
        controller = undefined;
        pending.length = 0;
      },
    },
    { highWaterMark: 1 },
  );

  const enqueueText = (text: string, skipLimit = false): void => {
    if (closed || controller === undefined) return;
    pending.push(text);
    if (!skipLimit && queuedFrames() > options.bufferLimit) {
      // Slow consumer: drop the connection; durable replay recovers on reconnect.
      terminate();
      return;
    }
    pump();
  };

  const sendEnvelope = (event: EventEnvelopeV1): void => {
    if (closed || replaying || finishWhenDrained) return;
    if (event.runId !== options.runId) return;
    if (event.seq <= lastSent) return;
    lastSent = event.seq;
    enqueueText(formatDurableSse(event));
  };

  const sendEphemeral = (event: EphemeralEventEnvelopeV1): void => {
    if (closed || replaying || finishWhenDrained) return;
    if (event.runId !== options.runId) return;
    // Live deltas are best-effort: drop instead of disconnecting a slow
    // consumer (durable replay + WorkLog remain authoritative).
    if (queuedFrames() >= options.bufferLimit) return;
    pending.push(formatEphemeralSse(event));
    pump();
  };

  if (!closed && !(options.signal?.aborted === true)) {
    let replayTruncated = false;
    try {
      unsubscribe = options.subscribe(sendEnvelope);
      if (options.subscribeEphemeral !== undefined) {
        unsubscribeEphemeral = options.subscribeEphemeral(sendEphemeral);
      }
      // Replay after subscribing so events published during replay are not lost;
      // monotonic `lastSent` skips duplicates. Replay bursts bypass the slow
      // consumer limit so a reconnect catches up in one pass, bounded by budget.
      replaying = true;
      const replayBudget = Math.max(1000, options.bufferLimit * 4);
      let replayed = 0;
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
    } catch (error) {
      replaying = false;
      terminate();
      throw error;
    } finally {
      replaying = false;
    }
    if (replayTruncated) {
      // Large histories page via reconnect + Last-Event-ID so a single replay
      // never buffers unbounded frames in memory. Deliver every frame already
      // queued for this page before closing, then let the client reconnect
      // from the last delivered seq.
      finishWhenDrained = true;
      try {
        unsubscribe();
      } catch {
        // A failing unsubscribe must not prevent draining the queued replay.
      }
      unsubscribe = () => undefined;
      try {
        unsubscribeEphemeral();
      } catch {
        // A failing ephemeral unsubscribe must not prevent draining the replay.
      }
      unsubscribeEphemeral = () => undefined;
      pump();
    } else if (!closed) {
      heartbeat = setInterval(() => {
        if (closed || controller === undefined) return;
        const desired = controller.desiredSize;
        // Only emit heartbeats when the consumer is ready for the next frame;
        // a stuck consumer must not accumulate unbounded heartbeat chunks.
        if (desired === null || desired <= 0) return;
        enqueueText(': heartbeat\n\n');
      }, options.heartbeatMs);
      const timer = heartbeat as { unref?: () => void };
      timer.unref?.();
    } else {
      terminate();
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
