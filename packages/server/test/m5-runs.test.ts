import { afterEach, describe, expect, it } from 'vitest';
import {
  closeAllSqliteOwners,
  ScriptedChatModel,
  createFakeCoreRuntime,
} from '@crw2/workflow';
import {
  cleanupTestResources,
  createBlockingChatModel,
  fence,
  makeTempDir,
  parseSseDataFrames,
  startSseReader,
  startTestServer,
  waitUntil,
} from './helpers.js';

afterEach(async () => {
  await cleanupTestResources();
  closeAllSqliteOwners();
});

function cleanRunScript(delayMs = 0): ScriptedChatModel {
  return new ScriptedChatModel([
    {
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
      content: fence({ files: [{ path: 'src/app.ts' }], summary: '实现 add' }),
      usage: { inputTokens: 20, outputTokens: 10, cachedTokens: 5 },
    },
    {
      toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/app.ts' } }],
    },
    {
      content: fence({ findings: [], summary: '已检查 add 实现，未发现问题' }),
      usage: { inputTokens: 15, outputTokens: 5, cachedTokens: 10 },
    },
  ], { delayMs });
}

function twoRunScript(): ScriptedChatModel {
  // First run: encode (write + result) → review (read + clean findings).
  // Restarted run from code_v1: ingest (tool) → review (read + clean findings).
  return new ScriptedChatModel([
    {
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
    { content: fence({ files: [{ path: 'src/app.ts' }], summary: '实现 add' }) },
    { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
    { content: fence({ findings: [], summary: '已检查 add 实现，未发现问题' }) },
    { toolCalls: [{ id: 'r2', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
    { content: fence({ findings: [], summary: '重启后复审通过' }) },
  ]);
}

describe('M5 server runs: lifecycle, artifacts, events and SSE', () => {
  it('runs a workflow, exposes detail/graph/report/diff/spec and ordered durable events', async () => {
    const model = cleanRunScript();
    const server = await startTestServer({ model });
    const start = await server.json<{
      runId: string;
      status: string;
      kind: string;
      specId: string;
      specHash: string;
    }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'review-fix-loop', requirement: '实现 add 函数', disableExec: true },
    });
    expect(start.status).toBe(202);
    expect(start.body.status).toBe('running');
    expect(start.body.specId).toBe('review-fix-loop');
    expect(start.body.runId).toMatch(/^r-\d{8}-[a-f0-9]{4}$/);
    const runId = start.body.runId;

    const detail = await waitUntil(async () => {
      const res = await server.json<{
        record: { status: string; usage?: { calls: number; cachedTokens?: number } };
      }>(`/api/runs/${runId}`);
      return res.body.record.status === 'completed' ? res : undefined;
    });
    expect(detail.status).toBe(200);

    const run = await server.json<{
      record: {
        id: string;
        status: string;
        specId: string;
        specHash: string;
        disableExec?: boolean;
        usage?: { calls: number; inputTokens: number; outputTokens: number; cachedTokens?: number };
      };
      state: { review_result: { findings: unknown[]; summary: string }; code_v1: { ref: string } };
      spec: { id: string };
      graph: {
        nodes: Array<{ id: string; status: string; executions: number }>;
        edges: unknown[];
        mermaid: string;
      };
      versions: Array<{ versionName: string; manifest: { files: Array<{ path: string }> } }>;
      workLogs: Array<{ nodeId: string; outcome: string; contextKey: string; usage: unknown[] }>;
      findings: unknown[];
      fixes: unknown[];
      plans: unknown[];
      children: unknown[];
      eventsCount: number;
    }>(`/api/runs/${runId}`);
    expect(run.body.record.status).toBe('completed');
    expect(run.body.record.disableExec).toBe(true);
    expect(run.body.spec.id).toBe('review-fix-loop');
    expect(run.body.state.review_result.findings).toEqual([]);
    expect(run.body.state.code_v1).toMatchObject({ ref: 'code_v1' });
    expect(run.body.record.usage?.calls).toBe(4);
    expect(run.body.record.usage?.cachedTokens).toBe(15);
    expect(run.body.versions.map((version) => version.versionName)).toContain('code_v1');
    expect(run.body.workLogs.length).toBeGreaterThanOrEqual(3);
    expect(run.body.workLogs.every((log) => log.contextKey.length > 0)).toBe(true);
    const encodeNode = run.body.graph.nodes.find((node) => node.id === 'encode');
    expect(encodeNode).toMatchObject({ status: 'completed' });
    expect(encodeNode!.executions).toBeGreaterThanOrEqual(1);
    expect(run.body.graph.edges.length).toBeGreaterThan(0);
    expect(run.body.graph.mermaid).toContain('flowchart TD');
    expect(run.body.eventsCount).toBeGreaterThan(5);

    // Run listing with search and stale flag.
    const list = await server.json<{
      runs: Array<{ record: { id: string }; possiblyInterrupted: boolean }>;
    }>('/api/runs?search=review-fix&status=completed');
    expect(list.status).toBe(200);
    expect(list.body.runs.some((item) => item.record.id === runId)).toBe(true);
    expect(list.body.runs.every((item) => item.possiblyInterrupted === false)).toBe(true);

    // Spec snapshot + mermaid endpoint.
    const specRes = await server.json<{
      specId: string;
      specHash: string;
      mermaid: string;
      spec: { id: string };
      source: string;
    }>(`/api/runs/${runId}/spec`);
    expect(specRes.status).toBe(200);
    expect(specRes.body.specId).toBe('review-fix-loop');
    expect(specRes.body.source).toBe('snapshot');
    expect(specRes.body.mermaid).toContain('flowchart TD');

    // Report export (Markdown and JSON).
    const mdRes = await server.request(`/api/runs/${runId}/report?format=md`);
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get('content-type')).toContain('text/markdown');
    const md = await mdRes.text();
    expect(md).toContain(`# 运行报告 ${runId}`);
    expect(md).toContain('## 审查结论');
    const jsonRes = await server.json<{ runId: string; findings: unknown[] }>(
      `/api/runs/${runId}/report?format=json`,
    );
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.body.runId).toBe(runId);
    const badFormat = await server.json<{ error: { code: string } }>(
      `/api/runs/${runId}/report?format=pdf`,
    );
    expect(badFormat.status).toBe(400);

    // Version file access + path traversal guard + diff.
    const fileRes = await server.json<{ content: string; bytes: number }>(
      `/api/runs/${runId}/versions/code_v1/file?path=src/app.ts`,
    );
    expect(fileRes.status).toBe(200);
    expect(fileRes.body.content).toContain('a + b');
    const traversal = await server.json<{ error: { code: string } }>(
      `/api/runs/${runId}/versions/code_v1/file?path=../secret.txt`,
    );
    expect(traversal.status).toBe(400);
    const diff = await server.json<{
      from: string;
      to: string;
      files: Array<{ path: string; status: string }>;
    }>(`/api/runs/${runId}/diff?from=code_v1&to=code_v1`);
    expect(diff.status).toBe(200);
    expect(diff.body.files).toHaveLength(1);
    expect(diff.body.files[0]).toMatchObject({ path: 'src/app.ts', status: 'unchanged' });

    // Durable events + invariants.
    const eventsRes = await server.json<{
      events: Array<{
        version: number;
        id: string;
        seq: number;
        ts: string;
        runId?: string;
        type: string;
        data: Record<string, unknown>;
      }>;
      lastSeq: number;
    }>(`/api/runs/${runId}/events`);
    expect(eventsRes.status).toBe(200);
    const events = eventsRes.body.events;
    expect(events.length).toBe(run.body.eventsCount);
    expect(events[0]).toMatchObject({ version: 1, seq: 0, type: 'run.started', runId });
    expect(events[0]!.id).toBe(`${runId}:0`);
    for (let index = 1; index < events.length; index += 1) {
      expect(events[index]!.seq).toBe(events[index - 1]!.seq + 1);
      expect(events[index]!.id).toBe(`${runId}:${events[index]!.seq}`);
      expect(events[index]!.version).toBe(1);
    }
    const last = events[events.length - 1]!;
    expect(last.type).toBe('run.completed');
    const toolStarted = events.find((event) => event.type === 'tool.started');
    const toolCompleted = events.find((event) => event.type === 'tool.completed');
    expect(toolStarted).toBeDefined();
    expect(toolCompleted).toBeDefined();
    expect(toolStarted!.seq).toBeLessThan(toolCompleted!.seq);
    expect(toolCompleted!.data.callId).toBe(toolStarted!.data.callId);
    const usageIndex = events.findIndex((event) => event.type === 'usage.updated');
    expect(usageIndex).toBeGreaterThan(-1);
    expect(usageIndex).toBeLessThan(events.length - 1);

    // SSE replay from scratch (?after=0).
    const sseRes = await server.handle.app.fetch(
      new Request(`http://127.0.0.1/api/runs/${runId}/stream`, {
        headers: { authorization: `Bearer ${server.token}` },
      }),
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const reader = startSseReader(sseRes);
    const text = await reader.readUntil(
      (buffer) => buffer.includes('event: run.completed'),
      5000,
    );
    await reader.close();
    const frames = parseSseDataFrames(text);
    const durableFrames = frames.filter((frame) => typeof frame.event === 'string');
    expect(durableFrames.length).toBe(events.length);
    expect(durableFrames[0]).toMatchObject({ id: '0', event: 'run.started' });
    const envelope0 = durableFrames[0]!.data as { version: number; id: string; seq: number };
    expect(envelope0.version).toBe(1);
    expect(envelope0.id).toBe(`${runId}:0`);
    expect(envelope0.seq).toBe(0);
    expect((durableFrames[durableFrames.length - 1]!.data as { type: string }).type).toBe(
      'run.completed',
    );

    // Last-Event-ID takes precedence over ?after.
    const midSeq = events[Math.floor(events.length / 2)]!.seq;
    const resumeRes = await server.handle.app.fetch(
      new Request(`http://127.0.0.1/api/runs/${runId}/stream`, {
        headers: {
          authorization: `Bearer ${server.token}`,
          'last-event-id': `${runId}:${midSeq}`,
        },
      }),
    );
    const resumeReader = startSseReader(resumeRes);
    const resumeText = await resumeReader.readUntil(
      (buffer) => buffer.includes('event: run.completed'),
      5000,
    );
    await resumeReader.close();
    const resumeFrames = parseSseDataFrames(resumeText).filter(
      (frame) => typeof frame.event === 'string',
    );
    expect(resumeFrames.length).toBe(events.length - midSeq - 1);
    expect((resumeFrames[0]!.data as { seq: number }).seq).toBe(midSeq + 1);

    // ?after cursor without Last-Event-ID.
    const afterRes = await server.handle.app.fetch(
      new Request(`http://127.0.0.1/api/runs/${runId}/stream?after=${midSeq}`, {
        headers: { authorization: `Bearer ${server.token}` },
      }),
    );
    const afterReader = startSseReader(afterRes);
    const afterText = await afterReader.readUntil(
      (buffer) => buffer.includes('event: run.completed'),
      5000,
    );
    await afterReader.close();
    const afterFrames = parseSseDataFrames(afterText).filter(
      (frame) => typeof frame.event === 'string',
    );
    expect(afterFrames.length).toBe(events.length - midSeq - 1);

    // Bare sequence Last-Event-ID and mismatched scope handling.
    const bareRes = await server.handle.app.fetch(
      new Request(`http://127.0.0.1/api/runs/${runId}/stream`, {
        headers: {
          authorization: `Bearer ${server.token}`,
          'last-event-id': String(midSeq),
        },
      }),
    );
    const bareReader = startSseReader(bareRes);
    const bareText = await bareReader.readUntil(
      (buffer) => buffer.includes('event: run.completed'),
      5000,
    );
    await bareReader.close();
    const bareFrames = parseSseDataFrames(bareText).filter(
      (frame) => typeof frame.event === 'string',
    );
    expect((bareFrames[0]!.data as { seq: number }).seq).toBe(midSeq + 1);
    const mismatchRes = await server.json<{ error: { code: string } }>(
      `/api/runs/${runId}/stream`,
      { headers: { 'last-event-id': 'r-20260101-ffff:0' } },
    );
    expect(mismatchRes.status).toBe(400);

    // Invalid Last-Event-ID -> 400 envelope.
    const badCursor = await server.json<{ error: { code: string } }>(
      `/api/runs/${runId}/stream`,
      { headers: { 'last-event-id': 'not-a-cursor' } },
    );
    expect(badCursor.status).toBe(400);
    expect(badCursor.body.error.code).toBe('bad_request');

    // SSE streams 404 for unknown runs.
    const missingStream = await server.json<{ error: { code: string } }>(
      '/api/runs/r-20260101-ffff/stream',
    );
    expect(missingStream.status).toBe(404);
  });

  it('delivers live SSE events including heartbeats and supports slow-consumer reconnect replay', async () => {
    const model = cleanRunScript(60);
    const server = await startTestServer({ model, heartbeatMs: 40, sseBufferLimit: 2 });
    const start = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'review-fix-loop', requirement: '实现 add 函数' },
    });
    const runId = start.body.runId;
    const liveRes = await server.handle.app.fetch(
      new Request(`http://127.0.0.1/api/runs/${runId}/stream`, {
        headers: { authorization: `Bearer ${server.token}` },
      }),
    );
    const reader = startSseReader(liveRes);
    const liveText = await reader.readUntil((buffer) => buffer.includes('event: run.completed'), 8000);
    await reader.close();
    const liveFrames = parseSseDataFrames(liveText).filter(
      (frame) => typeof frame.event === 'string',
    );
    expect(liveFrames.length).toBeGreaterThan(5);
    const seqs = liveFrames.map((frame) => (frame.data as { seq: number }).seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    for (let index = 1; index < seqs.length; index += 1) {
      expect(seqs[index]).toBe(seqs[index - 1]! + 1);
    }

    // Heartbeat comment arrives while idle.
    const hbRes = await server.handle.app.fetch(
      new Request(`http://127.0.0.1/api/runs/${runId}/stream?after=${seqs[seqs.length - 1]}`, {
        headers: { authorization: `Bearer ${server.token}` },
      }),
    );
    const hbReader = startSseReader(hbRes);
    const hbText = await hbReader.readUntil((buffer) => buffer.includes(': heartbeat'), 1500);
    await hbReader.close();
    expect(hbText).toContain(': heartbeat');

    // Replaying after a client disconnect never loses events: a stream closed
    // mid-flight is fully recovered by reconnecting with Last-Event-ID.
    const partialRes = await server.handle.app.fetch(
      new Request(`http://127.0.0.1/api/runs/${runId}/stream`, {
        headers: { authorization: `Bearer ${server.token}` },
      }),
    );
    const partialReader = startSseReader(partialRes);
    const firstChunk = await partialReader.readUntil((buffer) => buffer.includes('data:'), 5000);
    await partialReader.close();
    const firstFrames = parseSseDataFrames(firstChunk).filter(
      (frame) => typeof frame.event === 'string',
    );
    expect(firstFrames.length).toBeGreaterThan(0);
    const lastSeen = (firstFrames[firstFrames.length - 1]!.data as { seq: number }).seq;
    const reconnect = await server.handle.app.fetch(
      new Request(`http://127.0.0.1/api/runs/${runId}/stream`, {
        headers: {
          authorization: `Bearer ${server.token}`,
          'last-event-id': `${runId}:${lastSeen}`,
        },
      }),
    );
    const reconnectReader = startSseReader(reconnect);
    const reconnectText = await reconnectReader.readUntil(
      (buffer) => buffer.includes('event: run.completed'),
      5000,
    );
    await reconnectReader.close();
    const reconnectFrames = parseSseDataFrames(reconnectText).filter(
      (frame) => typeof frame.event === 'string',
    );
    const combinedSeqs = [
      ...firstFrames.map((frame) => (frame.data as { seq: number }).seq),
      ...reconnectFrames.map((frame) => (frame.data as { seq: number }).seq),
    ];
    expect(combinedSeqs).toEqual(liveFrames.map((frame) => (frame.data as { seq: number }).seq));
  });

  it('disconnects a slow live consumer and replays every event on reconnect without loss', async () => {
    const model = cleanRunScript(40);
    const server = await startTestServer({ model, sseBufferLimit: 2, heartbeatMs: 1000 });
    const start = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'review-fix-loop', requirement: '慢消费者' },
    });
    const runId = start.body.runId;
    const slowRes = await server.handle.app.fetch(
      new Request(`http://127.0.0.1/api/runs/${runId}/stream`, {
        headers: { authorization: `Bearer ${server.token}` },
      }),
    );
    const slowReader = startSseReader(slowRes);
    // Do not read while the run emits live events: the small buffer limit forces a disconnect.
    await waitUntil(async () => {
      const res = await server.json<{ record: { status: string } }>(`/api/runs/${runId}`);
      return res.body.record.status === 'completed' ? true : undefined;
    });
    const partial = await slowReader.readUntil(() => false, 2000);
    await slowReader.close();
    const partialFrames = parseSseDataFrames(partial).filter(
      (frame) => typeof frame.event === 'string',
    );
    expect(partialFrames.length).toBeGreaterThan(0);
    expect(partialFrames.some((frame) => frame.event === 'run.completed')).toBe(false);
    const lastSeen = (partialFrames[partialFrames.length - 1]!.data as { seq: number }).seq;

    const reconnectRes = await server.handle.app.fetch(
      new Request(`http://127.0.0.1/api/runs/${runId}/stream`, {
        headers: {
          authorization: `Bearer ${server.token}`,
          'last-event-id': `${runId}:${lastSeen}`,
        },
      }),
    );
    const reconnectReader = startSseReader(reconnectRes);
    const reconnectText = await reconnectReader.readUntil(
      (buffer) => buffer.includes('event: run.completed'),
      8000,
    );
    await reconnectReader.close();
    const reconnectFrames = parseSseDataFrames(reconnectText).filter(
      (frame) => typeof frame.event === 'string',
    );
    const allEvents = await server.json<{ events: Array<{ seq: number }> }>(
      `/api/runs/${runId}/events`,
    );
    const combined = [
      ...partialFrames.map((frame) => (frame.data as { seq: number }).seq),
      ...reconnectFrames.map((frame) => (frame.data as { seq: number }).seq),
    ];
    expect(combined).toEqual(allEvents.body.events.map((event) => event.seq));
  });

  it('cancels an active run cooperatively and treats repeated cancel as terminal', async () => {
    const dir = makeTempDir();
    const gate = createBlockingChatModel([
      {
        toolCalls: [
          {
            id: 'c1',
            name: 'write_file',
            arguments: { path: 'src/app.ts', content: 'export const a = 1;\n' },
          },
        ],
      },
      { content: fence({ files: [{ path: 'src/app.ts' }], summary: '实现' }) },
    ]);
    const server = await startTestServer({
      dir,
      core: createFakeCoreRuntime({ llm: gate.model, appHome: dir }),
    });
    const start = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'review-fix-loop', requirement: '慢速任务' },
    });
    const runId = start.body.runId;
    await gate.entered;
    const cancelPromise = server.json<{ runId: string; status: string; alreadyTerminal: boolean }>(
      `/api/runs/${runId}/cancel`,
      { method: 'POST', body: { reason: '用户取消' } },
    );
    await gate.aborted;
    gate.release();
    const cancel = await cancelPromise;
    expect(cancel.status).toBe(200);
    expect(cancel.body.runId).toBe(runId);
    expect(cancel.body.status).toBe('cancelled');
    expect(cancel.body.alreadyTerminal).toBe(false);
    const again = await server.json<{ status: string; alreadyTerminal: boolean }>(
      `/api/runs/${runId}/cancel`,
      { method: 'POST' },
    );
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ status: 'cancelled', alreadyTerminal: true });
    const events = await server.json<{ events: Array<{ type: string }> }>(
      `/api/runs/${runId}/events`,
    );
    expect(events.body.events[events.body.events.length - 1]!.type).toBe('run.cancelled');
  });

  it('restarts from a version as a new run with parent link and inherits settings', async () => {
    const dir = makeTempDir();
    const model = twoRunScript();
    const baseCore = createFakeCoreRuntime({ llm: model, appHome: dir });
    const seenModelRefs: string[] = [];
    const core = {
      ...baseCore,
      llm: {
        ...baseCore.llm,
        createModel: (resolved: Parameters<typeof baseCore.llm.createModel>[0]) => {
          seenModelRefs.push(resolved.modelRef);
          return baseCore.llm.createModel(resolved);
        },
      },
    };
    const server = await startTestServer({ dir, core });
    const start = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'review-fix-loop', requirement: '实现 add 函数', maxIterations: 1 },
    });
    const parentId = start.body.runId;
    await waitUntil(async () => {
      const res = await server.json<{ record: { status: string } }>(`/api/runs/${parentId}`);
      return res.body.record.status === 'completed' ? true : undefined;
    });
    seenModelRefs.length = 0;

    const restart = await server.json<{
      runId: string;
      parentRunId: string;
      fromVersion?: string;
      status: string;
    }>(`/api/runs/${parentId}/restart`, {
      method: 'POST',
      body: { fromVersion: 'code_v1', modelRef: 'Provider/restart-model' },
    });
    expect(restart.status).toBe(201);
    expect(restart.body.parentRunId).toBe(parentId);
    expect(restart.body.runId).not.toBe(parentId);
    expect(restart.body.fromVersion).toBe('code_v1');
    expect(restart.body.status).toBe('completed');

    const child = await server.json<{
      record: {
        id: string;
        parentRunId?: string;
        parentSpecHash?: string;
        status: string;
        modelRef?: string;
      };
      spec?: {
        roles: Array<{ model?: string }>;
        nodes: Array<{ type?: string; config?: { model?: string } }>;
      };
      state: { input_kind: string; code_ref?: { ref: string } };
      versions: Array<{ versionName: string }>;
    }>(`/api/runs/${restart.body.runId}`);
    expect(child.body.record).toMatchObject({
      parentRunId: parentId,
      status: 'completed',
      modelRef: 'Provider/restart-model',
    });
    expect(child.body.spec?.roles.every((role) => role.model === 'Provider/restart-model')).toBe(
      true,
    );
    const agentNodes = child.body.spec?.nodes.filter((node) => node.type === 'agent') ?? [];
    expect(agentNodes.length).toBeGreaterThan(0);
    expect(agentNodes.every((node) => node.config?.model === 'Provider/restart-model')).toBe(true);
    expect(seenModelRefs.length).toBeGreaterThan(0);
    expect(seenModelRefs.every((ref) => ref === 'Provider/restart-model')).toBe(true);
    expect(child.body.record.parentSpecHash).toBeTruthy();
    expect(child.body.state.input_kind).toBe('existing');
    expect(child.body.versions.map((version) => version.versionName)).toContain('code_v1');
    const parentEvents = await server.json<{ events: Array<{ type: string }> }>(
      `/api/runs/${parentId}/events`,
    );
    expect(parentEvents.body.events.some((event) => event.type === 'run.restarted')).toBe(true);

    const missingParent = await server.json<{ error: { code: string } }>(
      '/api/runs/r-20260101-ffff/restart',
      { method: 'POST', body: {} },
    );
    expect(missingParent.status).toBe(404);
    expect(missingParent.body.error.code).toBe('not_found');

    const badVersion = await server.json<{ error: { code: string } }>(
      `/api/runs/${parentId}/restart`,
      { method: 'POST', body: { fromVersion: 'code_v99' } },
    );
    expect(badVersion.status).toBe(400);
    expect(badVersion.body.error.code).toBe('bad_request');

    for (const input of [
      { maxIterations: 999 },
      { maxIterations: 1.5 },
      { roundsMode: 'weird' },
      { severeOnly: 'yes' },
      { blockingCount: 0 },
      { usage: { calls: 99 } },
      { _nodeExecutions: ['x'] },
      { _fixExecutions: ['x'] },
      { approvalDecision: 'approve' },
    ]) {
      const badControlInput = await server.json<{ error: { code: string } }>(
        `/api/runs/${parentId}/restart`,
        { method: 'POST', body: { input } },
      );
      expect(badControlInput.status).toBe(422);
      expect(badControlInput.body.error.code).toBe('validation_failed');
    }
    const undeclared = await server.json<{ error: { code: string } }>(
      `/api/runs/${parentId}/restart`,
      { method: 'POST', body: { input: { undeclared_key: true } } },
    );
    expect(undeclared.status).toBe(400);
    expect(undeclared.body.error.code).toBe('bad_request');
  });
});
