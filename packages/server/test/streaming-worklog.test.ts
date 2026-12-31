import { afterEach, describe, expect, it } from 'vitest';
import {
  ScriptedChatModel,
  closeAllSqliteOwners,
  type WorkLogRecord,
} from '@crw2/workflow';
import {
  cleanupTestResources,
  fence,
  parseSseDataFrames,
  startSseReader,
  startTestServer,
  waitUntil,
} from './helpers.js';

afterEach(async () => {
  await cleanupTestResources();
  closeAllSqliteOwners();
});

function streamingScript(): ScriptedChatModel {
  return new ScriptedChatModel(
    [
      {
        reasoning: '先写文件实现 add 函数。',
        toolCalls: [
          {
            id: 'c1',
            name: 'write_file',
            arguments: {
              path: 'src/app.ts',
              content: 'export function add(a: number, b: number) {\n  return a + b;\n}\n',
            },
          },
        ],
      },
      {
        reasoning: '文件写好，输出完成契约。',
        content: fence({ files: [{ path: 'src/app.ts' }], summary: '实现 add' }),
        usage: { inputTokens: 20, outputTokens: 10, cachedTokens: 5 },
      },
      {
        reasoning: '读取文件核对实现。',
        toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/app.ts' } }],
      },
      {
        content: fence({ findings: [], summary: '已检查 add 实现，未发现问题' }),
        usage: { inputTokens: 15, outputTokens: 5, cachedTokens: 10 },
      },
    ],
    { streamChunkSize: 5, streamChunkDelayMs: 8, delayMs: 10 },
  );
}

describe('live SSE ephemeral events and canonical WorkLog JSON', () => {
  it('streams ephemeral deltas/tool events without ids and never replays them on reconnect', async () => {
    const server = await startTestServer({ model: streamingScript(), heartbeatMs: 40 });
    const start = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'review-fix-loop', requirement: '实现 add 函数' },
    });
    expect(start.status).toBe(202);
    const runId = start.body.runId;

    const res = await server.handle.app.fetch(
      new Request(`http://127.0.0.1/api/runs/${runId}/stream`, {
        headers: { authorization: `Bearer ${server.token}` },
      }),
    );
    const reader = startSseReader(res);
    const text = await reader.readUntil(
      (buffer) => buffer.includes('event: run.completed'),
      15000,
    );
    await reader.close();

    const frames = parseSseDataFrames(text, { includeEphemeral: true });
    const durable = frames.filter((frame) => frame.ephemeral !== true);
    const ephemeral = frames.filter((frame) => frame.ephemeral === true);
    expect(durable.length).toBeGreaterThan(5);
    expect(ephemeral.length).toBeGreaterThan(5);
    // Durable frames carry id/seq; ephemeral frames carry neither.
    for (const frame of durable) {
      expect(typeof frame.id).toBe('string');
      expect(typeof (frame.data as { seq?: unknown }).seq).toBe('number');
    }
    for (const frame of ephemeral) {
      expect(frame.id).toBeUndefined();
      const data = frame.data as { seq?: unknown; ephemeral?: unknown; runId?: string };
      expect(data.seq).toBeUndefined();
      expect(data.ephemeral).toBe(true);
      expect(data.runId).toBe(runId);
    }
    const ephTypes = new Set(ephemeral.map((frame) => frame.event));
    expect(ephTypes.has('reasoning.delta')).toBe(true);
    expect(ephTypes.has('message.delta')).toBe(true);
    expect(ephTypes.has('tool.started')).toBe(true);
    expect(ephTypes.has('tool.completed')).toBe(true);
    const reasoning = ephemeral
      .filter((frame) => frame.event === 'reasoning.delta')
      .map((frame) => (frame.data as { data: { delta: string } }).data.delta)
      .join('');
    expect(reasoning).toContain('先写文件实现 add 函数。');
    const started = ephemeral.find((frame) => frame.event === 'tool.started');
    expect(started?.data).toMatchObject({
      data: { nodeId: 'encode', callId: 'c1', tool: 'write_file' },
    });

    // Sequential durable seq values are surviving despite interleaved live deltas.
    const seqs = durable.map((frame) => (frame.data as { seq: number }).seq);
    for (let index = 1; index < seqs.length; index += 1) {
      expect(seqs[index]).toBe(seqs[index - 1]! + 1);
    }

    // Reconnect after the run completed: only durable replay is delivered and
    // no ephemeral frames are replayed.
    const reconnect = await server.handle.app.fetch(
      new Request(`http://127.0.0.1/api/runs/${runId}/stream`, {
        headers: {
          authorization: `Bearer ${server.token}`,
          'last-event-id': String(seqs[seqs.length - 1]),
        },
      }),
    );
    const reconnectReader = startSseReader(reconnect);
    const reconnectText = await reconnectReader.readUntil(
      (buffer) => buffer.includes(': heartbeat'),
      1500,
    );
    await reconnectReader.close();
    const replayed = parseSseDataFrames(reconnectText, { includeEphemeral: true });
    expect(replayed.some((frame) => frame.ephemeral === true)).toBe(false);
    expect(replayed.every((frame) => frame.id === undefined || typeof frame.id === 'string')).toBe(true);
  });

  it('serves canonical WorkLogRecord JSON for download and rejects unknown records', async () => {
    const server = await startTestServer({ model: streamingScript() });
    const start = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'review-fix-loop', requirement: '实现 add 函数' },
    });
    const runId = start.body.runId;
    const detail = await waitUntil(async () => {
      const res = await server.json<{
        record: { status: string };
        workLogs: WorkLogRecord[];
      }>(`/api/runs/${runId}`);
      return res.body.record.status === 'completed' ? res : undefined;
    });
    const workLogs = detail.body.workLogs;
    expect(workLogs.length).toBeGreaterThan(2);
    for (const log of workLogs) {
      for (const key of [
        'logVersion',
        'recordId',
        'runId',
        'nodeId',
        'nodeType',
        'contextKey',
        'executionKey',
        'attemptKey',
        'attempt',
        'specHash',
        'rolePromptHash',
        'rolePrefixFingerprint',
        'inputRefs',
        'outputRefs',
        'decisions',
        'toolEvents',
        'approvalIds',
        'memory',
        'usage',
        'budgetDelta',
        'durationMs',
        'outcome',
      ]) {
        expect(log).toHaveProperty(key);
      }
    }
    const encode = workLogs.find((log) => log.nodeId === 'encode' && log.outcome === 'completed');
    expect(encode?.modelOutput?.reasoning).toBe('文件写好，输出完成契约。');
    expect(encode?.modelOutput?.text).toContain('实现 add');
    expect(encode?.toolEvents[0]?.name).toBe('write_file');

    const inline = await server.request(`/api/runs/${runId}/worklogs/${encode!.recordId}`);
    expect(inline.status).toBe(200);
    expect(inline.headers.get('content-type')).toContain('application/json');
    expect(inline.headers.get('content-disposition')).toBeNull();
    const parsed = JSON.parse(await inline.text()) as WorkLogRecord;
    expect(parsed).toEqual(encode);

    const download = await server.request(
      `/api/runs/${runId}/worklogs/${encode!.recordId}?download=1`,
    );
    expect(download.status).toBe(200);
    expect(download.headers.get('content-disposition')).toContain('attachment;');
    expect(download.headers.get('content-disposition')).toContain(
      `worklog-${runId}-encode-`,
    );
    expect(download.headers.get('content-disposition')).toContain('.json');

    const missingRecord = await server.json<{ error: { code: string } }>(
      `/api/runs/${runId}/worklogs/wl_missing`,
    );
    expect(missingRecord.status).toBe(404);
    expect(missingRecord.body.error.code).toBe('not_found');
    const missingRun = await server.json<{ error: { code: string } }>(
      '/api/runs/r-20260101-ffff/worklogs/wl_missing',
    );
    expect(missingRun.status).toBe(404);
  });
});
