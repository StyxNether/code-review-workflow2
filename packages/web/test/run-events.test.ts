import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EventEnvelopeV1 } from '@crw2/workflow/protocol';
import { fetchAllRunEvents } from '../src/api';

const RUN_ID = 'r-20260101-abcd';

function eventAt(seq: number): EventEnvelopeV1 {
  return {
    version: 1,
    id: `${RUN_ID}:${seq}`,
    runId: RUN_ID,
    seq,
    ts: '2026-01-01T00:00:00.000Z',
    type: 'node.started',
    data: { nodeId: 'review' },
  } as EventEnvelopeV1;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchAllRunEvents pagination', () => {
  it('follows hasMore/lastSeq across pages and returns all 2500 events in order', async () => {
    const all = Array.from({ length: 2500 }, (_, seq) => eventAt(seq));
    const requested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const url = new URL(String(input), 'http://localhost');
        requested.push(`${url.pathname}${url.search}`);
        const after = Number(url.searchParams.get('after') ?? '-1');
        const limit = Number(url.searchParams.get('limit') ?? '1000');
        const remaining = all.filter((event) => event.seq > after);
        const page = remaining.slice(0, limit);
        const last = page[page.length - 1];
        return Promise.resolve(
          jsonResponse({
            events: page,
            lastSeq: last !== undefined ? last.seq : after,
            hasMore: remaining.length > page.length,
            limit,
          }),
        );
      }),
    );

    const events = await fetchAllRunEvents(RUN_ID);
    expect(events).toHaveLength(2500);
    expect(events[0]!.seq).toBe(0);
    expect(events[2499]!.seq).toBe(2499);
    expect(requested).toEqual([
      `/api/runs/${RUN_ID}/events?limit=1000`,
      `/api/runs/${RUN_ID}/events?after=999&limit=1000`,
      `/api/runs/${RUN_ID}/events?after=1999&limit=1000`,
    ]);
  });

  it('stops after one page when a legacy response omits hasMore', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(jsonResponse({ events: [eventAt(0), eventAt(1)], lastSeq: 1 })),
    );
    vi.stubGlobal('fetch', fetchMock);
    const events = await fetchAllRunEvents(RUN_ID);
    expect(events.map((event) => event.seq)).toEqual([0, 1]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops when hasMore is true but the cursor does not advance', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        jsonResponse({ events: [eventAt(0)], lastSeq: -1, hasMore: true, limit: 1000 }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const events = await fetchAllRunEvents(RUN_ID);
    expect(events.map((event) => event.seq)).toEqual([0]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
