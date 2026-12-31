import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createEventEnvelope, type EventEnvelopeV1 } from '@crw2/workflow';
import { buildTextDiff } from '../src/report.js';
import { createSseResponse } from '../src/sse.js';
import { cleanupTestResources, parseSseDataFrames, startSseReader, startTestServer } from './helpers.js';

afterEach(async () => {
  await cleanupTestResources();
});

const RUN_ID = 'r-20260101-0001';

function envelope(seq: number): EventEnvelopeV1 {
  return createEventEnvelope({
    runId: RUN_ID,
    seq,
    type: 'node.started',
    data: { nodeId: 'node-a' },
    ts: '2026-01-01T00:00:00.000Z',
  });
}

function durableFrameCount(text: string): number {
  return (text.match(/^id: \d+$/gm) ?? []).length;
}

describe('SSE stream queue accounting and cleanup', () => {
  it('keeps a healthy consumer connected across repeated bursts at a small buffer limit', async () => {
    const listeners = new Set<(event: EventEnvelopeV1) => void>();
    const handle = createSseResponse({
      runId: RUN_ID,
      initialAfter: -1,
      heartbeatMs: 100_000,
      bufferLimit: 2,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      replay: () => [],
    });
    const reader = startSseReader(handle.response);
    const publish = (seq: number): void => {
      for (const listener of [...listeners]) listener(envelope(seq));
    };
    try {
      publish(0);
      publish(1);
      await reader.readUntil((text) => durableFrameCount(text) >= 2, 1000);
      publish(2);
      publish(3);
      await reader.readUntil((text) => durableFrameCount(text) >= 4, 1000);
      publish(4);
      const text = await reader.readUntil((text) => durableFrameCount(text) >= 5, 1000);
      expect(durableFrameCount(text)).toBe(5);
    } finally {
      await reader.close();
      handle.close();
    }
    expect(listeners.size).toBe(0);
  });

  it('delivers every queued replay frame before closing when replay exceeds replayBudget', async () => {
    // bufferLimit=2 -> replayBudget=max(1000, 8)=1000; 1050 events exceed it.
    const bufferLimit = 2;
    const replayBudget = Math.max(1000, bufferLimit * 4);
    const total = replayBudget + 50;
    const events = Array.from({ length: total }, (_, seq) => envelope(seq));
    let unsubscribed = 0;
    let closedCount = 0;
    const handle = createSseResponse({
      runId: RUN_ID,
      initialAfter: -1,
      heartbeatMs: 100_000,
      bufferLimit,
      subscribe: () => () => {
        unsubscribed += 1;
      },
      replay: () => events,
      onClose: () => {
        closedCount += 1;
      },
    });
    const reader = startSseReader(handle.response);
    let firstPage: string;
    try {
      // Predicate never satisfied: read until the server closes the stream.
      firstPage = await reader.readUntil(() => false, 10_000);
    } finally {
      await reader.close();
    }
    const frames = parseSseDataFrames(firstPage).filter((frame) => typeof frame.event === 'string');
    expect(frames).toHaveLength(replayBudget);
    expect(frames[0]!.id).toBe('0');
    expect(frames[replayBudget - 1]!.id).toBe(String(replayBudget - 1));
    expect(unsubscribed).toBe(1);
    expect(closedCount).toBe(1);

    // Reconnecting with Last-Event-ID = last delivered seq yields the rest
    // (remaining count below replayBudget keeps the live stream open).
    const page2 = createSseResponse({
      runId: RUN_ID,
      initialAfter: replayBudget - 1,
      heartbeatMs: 100_000,
      bufferLimit,
      subscribe: () => () => undefined,
      replay: () => events.filter((event) => event.seq > replayBudget - 1),
    });
    const secondReader = startSseReader(page2.response);
    let secondText: string;
    try {
      secondText = await secondReader.readUntil(
        (buffer) => durableFrameCount(buffer) >= 50,
        5000,
      );
    } finally {
      await secondReader.close();
      page2.close();
    }
    const secondFrames = parseSseDataFrames(secondText).filter(
      (frame) => typeof frame.event === 'string',
    );
    expect(secondFrames).toHaveLength(50);
    expect(secondFrames[0]!.id).toBe(String(replayBudget));
    expect(secondFrames[49]!.id).toBe(String(total - 1));
  });

  it('unsubscribes and runs onClose when replay throws', () => {
    let unsubscribed = 0;
    let closed = 0;
    expect(() =>
      createSseResponse({
        runId: RUN_ID,
        initialAfter: -1,
        heartbeatMs: 20,
        bufferLimit: 5,
        subscribe: () => () => {
          unsubscribed += 1;
        },
        replay: () => {
          throw new Error('replay boom');
        },
        onClose: () => {
          closed += 1;
        },
      }),
    ).toThrow('replay boom');
    expect(unsubscribed).toBe(1);
    expect(closed).toBe(1);
  });

  it('does not buffer heartbeats unbounded for a stuck consumer', async () => {
    const listeners = new Set<(event: EventEnvelopeV1) => void>();
    const handle = createSseResponse({
      runId: RUN_ID,
      initialAfter: -1,
      heartbeatMs: 300,
      bufferLimit: 2,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      replay: () => [],
    });
    for (const listener of [...listeners]) listener(envelope(0));
    // Wait several heartbeat intervals without reading: the single unread frame
    // keeps desiredSize at 0, so heartbeats must be dropped rather than queued.
    await new Promise((resolve) => setTimeout(resolve, 950));
    const body = handle.response.body;
    expect(body).not.toBeNull();
    const reader = body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(decoder.decode(first.value)).toContain('id: 0');
    const next = await Promise.race([
      reader.read().then((result) => ({ kind: 'chunk' as const, result })),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        const timer = setTimeout(() => resolve({ kind: 'timeout' }), 30);
        timer.unref?.();
      }),
    ]);
    expect(next.kind).toBe('timeout');
    await reader.cancel();
    handle.close();
    expect(listeners.size).toBe(0);
  });

  it('closes an already-aborted stream synchronously without leaking a tracker', async () => {
    const server = await startTestServer();
    writeGateWorkflowForServer(server);
    const start = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'sse-tracked' },
    });
    expect(start.status).toBe(202);
    const runId = start.body.runId;
    const ctx = server.handle.ctx as unknown as {
      trackSse: (close: () => void) => () => void;
    };
    const originalTrackSse = ctx.trackSse.bind(server.handle.ctx);
    let active = 0;
    ctx.trackSse = (close) => {
      active += 1;
      const untrack = originalTrackSse(close);
      return () => {
        active -= 1;
        untrack();
      };
    };
    try {
      const controller = new AbortController();
      controller.abort();
      const res = await server.handle.app.fetch(
        new Request(`http://127.0.0.1/api/runs/${runId}/stream`, {
          headers: { authorization: `Bearer ${server.token}` },
          signal: controller.signal,
        }),
      );
      expect(res.status).toBe(200);
      expect(active).toBe(0);
    } finally {
      ctx.trackSse = originalTrackSse;
      await server.close();
    }
  });
});

function writeGateWorkflowForServer(server: Awaited<ReturnType<typeof startTestServer>>): void {
  const workflowsDir = path.join(server.dir, 'workflows');
  fs.mkdirSync(workflowsDir, { recursive: true });
  fs.writeFileSync(
    path.join(workflowsDir, 'sse-tracked.json'),
    JSON.stringify({
      specVersion: 1,
      id: 'sse-tracked',
      name: 'SSE 跟踪测试',
      roles: [],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [{ id: 'start', type: 'gate', condition: 'always' }],
      edges: [],
      entry: 'start',
      limits: { maxNodeExecutions: 5, maxSteps: 10 },
    }),
    'utf8',
  );
}

describe('request body streaming limits', () => {
  it('rejects oversized streamed bodies with 413 even without/with spoofed Content-Length', async () => {
    const server = await startTestServer();
    const chunk = new Uint8Array(512 * 1024);
    const oversizedStream = (): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let index = 0; index < 5; index += 1) controller.enqueue(chunk);
          controller.close();
        },
      });
    const postStream = (headers: Record<string, string>): Request =>
      new Request('http://127.0.0.1/api/auth/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: oversizedStream(),
        duplex: 'half',
      } as RequestInit & { duplex: 'half' });

    const noLength = await server.handle.app.fetch(postStream({}));
    expect(noLength.status).toBe(413);
    const noLengthBody = (await noLength.json()) as { error: { code: string } };
    expect(noLengthBody.error.code).toBe('bad_request');

    const spoofed = await server.handle.app.fetch(postStream({ 'content-length': '12' }));
    expect(spoofed.status).toBe(413);

    const declaredLarge = await server.request('/api/auth/session', {
      method: 'POST',
      body: '{}',
      headers: { 'content-length': '3000000' },
      auth: false,
    });
    expect(declaredLarge.status).toBe(413);

    for (const bad of ['abc', '-1', '12.5']) {
      const res = await server.request('/api/auth/session', {
        method: 'POST',
        body: '{}',
        headers: { 'content-length': bad },
        auth: false,
      });
      expect(res.status, bad).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('bad_request');
    }
    await server.close();
  });
});

describe('buildTextDiff large-input bounds', () => {
  it('handles a huge one-sided file without allocating a per-line DP rows array', () => {
    const lineCount = 200_000;
    const lines = Array.from({ length: lineCount }, (_, index) => `line ${String(index)}`);
    const oldText = lines.join('\n');
    const result = buildTextDiff(oldText, 'single replacement', 6);
    expect(result).toHaveLength(7);
    expect(result.slice(0, 6).every((line) => line.startsWith('-line '))).toBe(true);
    expect(result[result.length - 1]).toContain(`共 ${lineCount + 1} 行差异`);
  });

  it('keeps deterministic LCS output for moderate diffs', () => {
    const result = buildTextDiff('a\nb\nc\nd', 'a\nB\nc\nd', 100);
    expect(result).toEqual([' a', '-b', '+B', ' c', ' d']);
    const added = buildTextDiff('a\nc', 'a\nb\nc', 100);
    expect(added).toEqual([' a', '+b', ' c']);
  });
});
