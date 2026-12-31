import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ScriptedChatModel,
  SessionError,
  closeAllSqliteOwners,
  createFakeCoreRuntime,
  createRunRecord,
  createWorkLogRecord,
  indexRunRecord,
  indexWorkLog,
  type CoreRuntimePort,
  type RunRecord,
  type WorkflowSpec,
} from '@crw2/workflow';
import {
  cleanupTestResources,
  fence,
  makeTempDir,
  startTestServer,
  waitUntil,
  type TestServer,
} from './helpers.js';

afterEach(async () => {
  await cleanupTestResources();
  closeAllSqliteOwners();
});

function gateSpec(id = 'simple-gate'): WorkflowSpec {
  return {
    specVersion: 1,
    id,
    name: `门控工作流 ${id}`,
    roles: [],
    state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
    nodes: [{ id: 'start', type: 'gate', condition: 'always' }],
    edges: [],
    entry: 'start',
    limits: { maxNodeExecutions: 5, maxSteps: 10 },
  } as unknown as WorkflowSpec;
}

function writeWorkflowFile(dir: string, spec: unknown): void {
  const workflowsDir = path.join(dir, 'workflows');
  fs.mkdirSync(workflowsDir, { recursive: true });
  const id = (spec as { id: string }).id;
  fs.writeFileSync(path.join(workflowsDir, `${id}.json`), JSON.stringify(spec, null, 2), 'utf8');
}

async function createGateRun(server: TestServer, workflowId = 'simple-gate'): Promise<string> {
  const start = await server.json<{ runId: string }>('/api/runs', {
    method: 'POST',
    body: { workflowId },
  });
  expect(start.status).toBe(202);
  return start.body.runId;
}

async function waitRunCompleted(
  server: TestServer,
  runId: string,
): Promise<{ record: { status: string } }> {
  return waitUntil(async () => {
    const res = await server.json<{ record: { status: string } }>(`/api/runs/${runId}`);
    return res.body.record.status === 'completed' ? res.body : undefined;
  });
}

describe('M5 server residual fixes: settings propagation and invalid settings', () => {
  it('re-reads settings on every session round and forwards contextTokenBudget', async () => {
    const dir = makeTempDir();
    const model = new ScriptedChatModel([
      { content: fence({ intent: 'ask', reply: '第一轮' }) },
      { content: fence({ intent: 'ask', reply: '第二轮' }) },
      { content: fence({ intent: 'ask', reply: '新会话第一轮' }) },
    ]);
    const baseCore = createFakeCoreRuntime({ llm: model, appHome: dir });
    const seenModels: Array<{ modelRef?: string; model?: string; thinking?: string }> = [];
    const core: CoreRuntimePort = {
      ...baseCore,
      llm: {
        ...baseCore.llm,
        createModel: (resolved) => {
          seenModels.push({ ...resolved });
          return baseCore.llm.createModel(resolved);
        },
      },
    };
    const server = await startTestServer({ dir, core });
    const created = await server.json<{ session: { id: string } }>('/api/sessions', {
      method: 'POST',
      body: {},
    });
    expect(created.status).toBe(201);
    const sessionId = created.body.session.id;

    const updated = await server.json<{
      settings: {
        modelRef?: string;
        thinking?: string;
        permissionMode: string;
        disableExec: boolean;
        rounds: { default: number; limit: number };
        contextTokenBudget?: number;
        compaction: { threshold: number };
        command: { timeoutMs: number };
      };
    }>('/api/config', {
      method: 'PUT',
      body: {
        modelRef: 'Provider/new-model',
        thinking: 'high',
        permissionMode: 'full',
        disableExec: true,
        rounds: { default: 5, limit: 8 },
        contextTokenBudget: 4096,
        compaction: { threshold: 0.5 },
        command: { timeoutMs: 12_345 },
      },
    });
    expect(updated.status).toBe(200);

    const first = await server.json<{ runId: string }>(
      `/api/sessions/${sessionId}/messages`,
      { method: 'POST', body: { message: '你好' } },
    );
    expect(first.status).toBe(202);
    const done1 = await waitUntil(async () => {
      const res = await server.json<{ session: { rounds: Array<Record<string, unknown>> } }>(
        `/api/sessions/${sessionId}`,
      );
      return res.body.session.rounds.length === 1 ? res.body : undefined;
    });
    expect(done1.session.rounds[0]).toMatchObject({ maxIterations: 5, roundsSource: 'config' });
    const run1 = await server.json<{
      record: { disableExec?: boolean; modelRef?: string };
    }>(`/api/runs/${first.body.runId}`);
    expect(run1.body.record).toMatchObject({
      disableExec: true,
      modelRef: 'Provider/new-model',
    });
    expect(seenModels.some((item) => item.modelRef === 'Provider/new-model' && item.thinking === 'high')).toBe(
      true,
    );
    const options = (
      server.handle.ctx.sessionService as unknown as {
        options: Record<string, unknown>;
      }
    ).options;
    expect(options).toMatchObject({
      defaultModelRef: 'Provider/new-model',
      defaultThinking: 'high',
      defaultPermissionMode: 'full',
      defaultCompactionThreshold: 0.5,
      defaultCommandTimeoutMs: 12_345,
      contextTokenBudget: 4096,
      disableExec: true,
    });

    // A second config change must apply to the next round (not just startup).
    const updated2 = await server.json('/api/config', {
      method: 'PUT',
      body: {
        modelRef: 'Provider/second-model',
        thinking: 'low',
        permissionMode: 'auto',
        disableExec: false,
        rounds: { default: 2, limit: 4 },
        contextTokenBudget: 2048,
        compaction: { threshold: 0.25 },
        command: { timeoutMs: 9876 },
      },
    });
    expect(updated2.status).toBe(200);
    const second = await server.json<{ runId: string }>(
      `/api/sessions/${sessionId}/messages`,
      { method: 'POST', body: { message: '再来一轮' } },
    );
    expect(second.status).toBe(202);
    const done2 = await waitUntil(async () => {
      const res = await server.json<{ session: { rounds: Array<Record<string, unknown>> } }>(
        `/api/sessions/${sessionId}`,
      );
      return res.body.session.rounds.length === 2 ? res.body : undefined;
    });
    // Current-session rounds (persisted from round 1) keep precedence over config
    // default per Design §11; the new roundsConfig still reaches the service.
    expect(done2.session.rounds[1]).toMatchObject({ maxIterations: 5, roundsSource: 'session' });
    expect(options.roundsConfig).toEqual({ default: 2, limit: 4 });
    const run2 = await server.json<{
      record: { disableExec?: boolean; modelRef?: string };
    }>(`/api/runs/${second.body.runId}`);
    expect(run2.body.record).toMatchObject({
      disableExec: false,
      modelRef: 'Provider/second-model',
    });
    expect(
      seenModels.some((item) => item.modelRef === 'Provider/second-model' && item.thinking === 'low'),
    ).toBe(true);
    expect(options).toMatchObject({
      defaultModelRef: 'Provider/second-model',
      defaultThinking: 'low',
      defaultPermissionMode: 'auto',
      defaultCompactionThreshold: 0.25,
      defaultCommandTimeoutMs: 9876,
      contextTokenBudget: 2048,
      disableExec: false,
    });

    // A fresh session without its own rounds setting resolves the latest config default.
    const created2 = await server.json<{ session: { id: string } }>('/api/sessions', {
      method: 'POST',
      body: {},
    });
    const freshId = created2.body.session.id;
    const freshMessage = await server.json<{ runId: string }>(
      `/api/sessions/${freshId}/messages`,
      { method: 'POST', body: { message: '新会话' } },
    );
    expect(freshMessage.status).toBe(202);
    const doneFresh = await waitUntil(async () => {
      const res = await server.json<{ session: { rounds: Array<Record<string, unknown>> } }>(
        `/api/sessions/${freshId}`,
      );
      return res.body.session.rounds.length === 1 ? res.body : undefined;
    });
    expect(doneFresh.session.rounds[0]).toMatchObject({ maxIterations: 2, roundsSource: 'config' });
  });

  it('forwards contextTokenBudget into session rounds so compaction uses the configured budget', async () => {
    const dir = makeTempDir();
    const model = new ScriptedChatModel([
      { content: fence({ intent: 'ask', reply: '答'.repeat(8000) }) },
      { content: fence({ intent: 'ask', reply: '第二轮' }) },
    ]);
    const server = await startTestServer({ dir, model });
    const put = await server.json('/api/config', {
      method: 'PUT',
      body: { contextTokenBudget: 1024, compaction: { threshold: 1 } },
    });
    expect(put.status).toBe(200);
    const created = await server.json<{ session: { id: string } }>('/api/sessions', {
      method: 'POST',
      body: {},
    });
    const sessionId = created.body.session.id;
    const longMessage = '长'.repeat(9000);
    const first = await server.json<{ runId: string }>(
      `/api/sessions/${sessionId}/messages`,
      { method: 'POST', body: { message: longMessage } },
    );
    expect(first.status).toBe(202);
    await waitUntil(async () => {
      const res = await server.json<{ session: { rounds: unknown[] } }>(`/api/sessions/${sessionId}`);
      return res.body.session.rounds.length === 1 ? true : undefined;
    });
    const events = await server.json<{ events: Array<{ type: string }> }>(
      `/api/runs/${first.body.runId}/events`,
    );
    // With the configured 1024-token budget, threshold 1 triggers compaction on
    // the long round; the default 8192 budget would not.
    expect(events.body.events.map((event) => event.type)).toContain('context.compacted');
  });

  it('rejects settings-dependent endpoints with the error envelope when settings.json is invalid', async () => {
    const dir = makeTempDir();
    writeWorkflowFile(dir, gateSpec());
    const server = await startTestServer({ dir });
    const parentRunId = await createGateRun(server);
    await waitRunCompleted(server, parentRunId);

    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ rounds: { default: 9, limit: 2 } }),
      'utf8',
    );

    const createRun = await server.json<{ error: { code: string; message: string } }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'simple-gate' },
    });
    expect(createRun.status).toBe(409);
    expect(createRun.body.error.code).toBe('conflict');
    expect(createRun.body.error.message).toContain('settings.json 无效');

    const restart = await server.json<{ error: { code: string } }>(
      `/api/runs/${parentRunId}/restart`,
      { method: 'POST', body: {} },
    );
    expect(restart.status).toBe(409);
    expect(restart.body.error.code).toBe('conflict');

    const probe = await server.json<{ error: { code: string } }>('/api/config/test', {
      method: 'POST',
      body: {},
    });
    expect(probe.status).toBe(409);
    expect(probe.body.error.code).toBe('conflict');

    const session = await server.json<{ session: { id: string; rounds: unknown[] } }>('/api/sessions', {
      method: 'POST',
      body: {},
    });
    expect(session.status).toBe(201);
    const sessionId = session.body.session.id;
    const message = await server.json<{ error: { code: string; message: string } }>(
      `/api/sessions/${sessionId}/messages`,
      { method: 'POST', body: { message: '你好' } },
    );
    expect(message.status).toBe(409);
    expect(message.body.error.code).toBe('conflict');
    expect(message.body.error.message).toContain('settings.json 无效');
    const detail = await server.json<{
      session: { rounds: unknown[] };
      activeRunId?: string;
    }>(`/api/sessions/${sessionId}`);
    expect(detail.body.session.rounds).toEqual([]);
    expect(detail.body.activeRunId).toBeUndefined();

    // PUT /api/config stays consistent (409) and diagnostics remain readable.
    const put = await server.json<{ error: { code: string; message: string } }>('/api/config', {
      method: 'PUT',
      body: { permissionMode: 'auto' },
    });
    expect(put.status).toBe(409);
    expect(put.body.error.code).toBe('conflict');
    expect(put.body.error.message).toContain('拒绝静默覆盖');
    const config = await server.json<{ valid: boolean; errors: string[] }>('/api/config');
    expect(config.status).toBe(200);
    expect(config.body.valid).toBe(false);
    expect(config.body.errors.join(' ')).toContain('0 ≤ default ≤ limit ≤ 20');
    const bootstrap = await server.json<{ config: { valid: boolean; errors: string[] } }>(
      '/api/bootstrap',
    );
    expect(bootstrap.status).toBe(200);
    expect(bootstrap.body.config.valid).toBe(false);
  });

  it('masks data-dir/home paths inside config snapshot errors on /api/config and /api/bootstrap', async () => {
    const server = await startTestServer();
    const store = server.handle.ctx.settings as unknown as {
      snapshot: () => ReturnType<typeof server.handle.ctx.settings.snapshot>;
    };
    const originalSnapshot = store.snapshot.bind(server.handle.ctx.settings);
    store.snapshot = () => {
      const base = originalSnapshot();
      return {
        ...base,
        valid: false,
        errors: [
          `EACCES: permission denied, open '${server.dir}${path.sep}settings.json'`,
          `ENOENT: no such file, open '${os.homedir()}${path.sep}.crw${path.sep}settings.json'`,
        ],
      };
    };
    try {
      const config = await server.json<{ valid: boolean; errors: string[] }>('/api/config');
      expect(config.status).toBe(200);
      expect(JSON.stringify(config.body)).not.toContain(server.dir);
      expect(JSON.stringify(config.body)).not.toContain(JSON.stringify(os.homedir()).slice(1, -1));
      expect(config.body.errors.join(' ')).toContain('<data>');
      expect(config.body.errors.join(' ')).toContain('<home>');
      const bootstrap = await server.json<{ config: { errors: string[] } }>('/api/bootstrap');
      expect(bootstrap.status).toBe(200);
      expect(JSON.stringify(bootstrap.body)).not.toContain(server.dir);
      expect(bootstrap.body.config.errors.join(' ')).toContain('<data>');
    } finally {
      store.snapshot = originalSnapshot;
    }
  });
});

describe('M5 server residual fixes: spec fallbacks, reports, workflows and events', () => {
  it('degrades historical detail/spec/report instead of 500 when a referenced child workflow was deleted', async () => {
    const dir = makeTempDir();
    const workflowsDir = path.join(dir, 'workflows');
    fs.mkdirSync(workflowsDir, { recursive: true });
    const child = {
      specVersion: 1,
      id: 'history-child',
      name: '历史子流程',
      roles: [{ id: 'worker', prompt: '执行', tools: [], permissions: 'auto' }],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        {
          id: 'work',
          type: 'agent',
          role: 'worker',
          task: '回声',
          inputs: ['requirement'],
          outputs: ['out'],
        },
      ],
      edges: [],
      entry: 'work',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    };
    const parent = {
      specVersion: 1,
      id: 'history-parent',
      name: '历史父流程',
      roles: [],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        { id: 'sub', type: 'subworkflow', specRef: 'history-child', inputs: ['requirement'], outputs: ['out'] },
      ],
      edges: [],
      entry: 'sub',
      limits: { maxNodeExecutions: 10, maxSteps: 20, maxSubworkflowDepth: 2 },
    };
    fs.writeFileSync(path.join(workflowsDir, 'history-child.json'), JSON.stringify(child), 'utf8');
    fs.writeFileSync(path.join(workflowsDir, 'history-parent.json'), JSON.stringify(parent), 'utf8');
    const model = new ScriptedChatModel([{ content: 'ECHO' }]);
    const server = await startTestServer({ dir, model });
    const runId = await createGateRun(server, 'history-parent');
    await waitRunCompleted(server, runId);

    // Deleting the child keeps the parent workflow (latest effective spec exists).
    fs.rmSync(path.join(workflowsDir, 'history-child.json'));
    const detail1 = await server.json<{ spec: { id: string }; specSnapshotWarning?: string }>(
      `/api/runs/${runId}`,
    );
    expect(detail1.status).toBe(200);
    expect(detail1.body.spec.id).toBe('history-parent');
    expect(detail1.body.specSnapshotWarning).toBeTruthy();
    const spec1 = await server.json<{ spec: { id: string }; specSnapshotWarning?: string }>(
      `/api/runs/${runId}/spec`,
    );
    expect(spec1.status).toBe(200);
    expect(spec1.body.spec.id).toBe('history-parent');
    expect(spec1.body.specSnapshotWarning).toBeTruthy();
    const report1 = await server.request(`/api/runs/${runId}/report?format=md`);
    expect(report1.status).toBe(200);

    // Deleting the parent too falls back to the structurally valid snapshot.
    fs.rmSync(path.join(workflowsDir, 'history-parent.json'));
    const detail2 = await server.json<{ spec: { id: string }; specSnapshotWarning?: string }>(
      `/api/runs/${runId}`,
    );
    expect(detail2.status).toBe(200);
    expect(detail2.body.spec.id).toBe('history-parent');
    expect(detail2.body.specSnapshotWarning).toBeTruthy();
    const spec2 = await server.json<{ spec: { id: string }; specSnapshotWarning?: string }>(
      `/api/runs/${runId}/spec`,
    );
    expect(spec2.status).toBe(200);
    expect(spec2.body.spec.id).toBe('history-parent');
    expect(spec2.body.specSnapshotWarning).toBeTruthy();
    const report2 = await server.request(`/api/runs/${runId}/report?format=md`);
    expect(report2.status).toBe(200);
    expect(await report2.text()).toContain(`# 运行报告 ${runId}`);
  });

  it('sanitizes Markdown and JSON reports and escapes Markdown table cells', async () => {
    const dir = makeTempDir();
    writeWorkflowFile(dir, gateSpec());
    const server = await startTestServer({ dir });
    const runId = await createGateRun(server);
    await waitRunCompleted(server, runId);
    const statePath = path.join(dir, 'runs', runId, 'state.json');
    const snapshot = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
      state: Record<string, unknown>;
    };
    const secret = 'sk-test-secret-placeholder-123';
    snapshot.state.review_result = {
      summary: `摘要 ${secret} ${server.dir}`,
      findings: [
        {
          id: 'f|1',
          severity: '严重',
          location: `${server.dir}${path.sep}src|a.ts\nline2`,
          issue: `token ${secret} ${os.homedir()}${path.sep}secret`,
          suggestion: 'fix | it\nnext',
        },
      ],
    };
    fs.writeFileSync(statePath, JSON.stringify(snapshot), 'utf8');

    const mdRes = await server.request(`/api/runs/${runId}/report?format=md`);
    expect(mdRes.status).toBe(200);
    const md = await mdRes.text();
    expect(md).not.toContain(secret);
    expect(md).not.toContain(server.dir);
    expect(md).not.toContain(JSON.stringify(os.homedir()).slice(1, -1));
    expect(md).toContain('<data>');
    expect(md).toContain('src\\|a.ts<br>line2');
    expect(md).toContain('fix \\| it<br>next');

    const jsonRes = await server.request(`/api/runs/${runId}/report?format=json`);
    expect(jsonRes.status).toBe(200);
    const rawJson = await jsonRes.text();
    expect(rawJson).not.toContain(secret);
    expect(rawJson).not.toContain(server.dir);
    expect(rawJson).not.toContain(JSON.stringify(os.homedir()).slice(1, -1));
    const parsed = JSON.parse(rawJson) as {
      findings: Array<{ issue: string; location: string }>;
    };
    expect(parsed.findings[0]!.location).toContain('<data>');
    expect(parsed.findings[0]!.issue).toContain('<home>');
  });

  it('rescans custom workflows for revisions/patches and reflects hot add/delete', async () => {
    const dir = makeTempDir();
    const server = await startTestServer({ dir });
    const spec = gateSpec('hot-added');
    writeWorkflowFile(dir, spec);

    const revisions = await server.json<{ revisions: Array<{ id: string; status: string }> }>(
      '/api/workflows/hot-added/revisions',
    );
    expect(revisions.status).toBe(200);
    expect(revisions.body.revisions.length).toBeGreaterThanOrEqual(1);
    expect(revisions.body.revisions.some((item) => item.status === 'approved')).toBe(true);
    const patches = await server.json<{ patches: Array<{ status: string }> }>(
      '/api/workflows/hot-added/patches',
    );
    expect(patches.status).toBe(200);
    expect(patches.body.patches.length).toBeGreaterThanOrEqual(1);
    expect(server.handle.ctx.getWorkflow('hot-added')?.id).toBe('hot-added');

    fs.rmSync(path.join(dir, 'workflows', 'hot-added.json'));
    const deletedRevisions = await server.json<{ error: { code: string } }>(
      '/api/workflows/hot-added/revisions',
    );
    expect(deletedRevisions.status).toBe(404);
    expect(deletedRevisions.body.error.code).toBe('not_found');
    const deletedPatches = await server.json<{ error: { code: string } }>(
      '/api/workflows/hot-added/patches',
    );
    expect(deletedPatches.status).toBe(404);
    expect(server.handle.ctx.getWorkflow('hot-added')).toBeUndefined();
  });

  it('uses effective spec metadata in workflow list and bootstrap after an approved patch', async () => {
    const dir = makeTempDir();
    writeWorkflowFile(dir, {
      ...gateSpec('meta-demo'),
      name: '原名称',
      description: '原描述',
      metadata: { tags: ['old'] },
    });
    const server = await startTestServer({ dir });
    const detail = await server.json<{ latestApprovedRevisionId?: string; specHash: string }>(
      '/api/workflows/meta-demo',
    );
    const proposed = await server.json<{ status: string; revisionId: string }>(
      '/api/workflows/meta-demo/patches',
      {
        method: 'POST',
        body: {
          baseRevisionId: detail.body.latestApprovedRevisionId,
          patch: [
            { op: 'replace', path: '/name', value: '新名称' },
            { op: 'replace', path: '/description', value: '新描述' },
            { op: 'replace', path: '/metadata/tags', value: ['new', 'v2'] },
          ],
          rationale: '更新目录元数据',
        },
      },
    );
    expect(proposed.status).toBe(201);
    const approved = await server.json<{ status: string }>(
      `/api/workflows/meta-demo/patches/${proposed.body.revisionId}/approve`,
      { method: 'POST', body: {} },
    );
    expect(approved.body.status).toBe('approved');

    const list = await server.json<{
      workflows: Array<{
        id: string;
        name: string;
        description?: string;
        tags: string[];
        specHash: string;
        latestRevisionId?: string;
      }>;
    }>('/api/workflows');
    const summary = list.body.workflows.find((item) => item.id === 'meta-demo')!;
    expect(summary).toMatchObject({
      name: '新名称',
      description: '新描述',
      tags: ['new', 'v2'],
      latestRevisionId: proposed.body.revisionId,
    });
    expect(summary.specHash).not.toBe(detail.body.specHash);
    const bootstrap = await server.json<{
      workflows: Array<{ id: string; name: string; description?: string; tags: string[] }>;
    }>('/api/bootstrap');
    expect(bootstrap.body.workflows.find((item) => item.id === 'meta-demo')).toMatchObject({
      name: '新名称',
      description: '新描述',
      tags: ['new', 'v2'],
    });
  });

  it('paginates events, keeps after cursor for empty results and rejects invalid limits', async () => {
    const dir = makeTempDir();
    writeWorkflowFile(dir, gateSpec());
    const server = await startTestServer({ dir });
    const runId = await createGateRun(server);
    await waitRunCompleted(server, runId);

    const all = await server.json<{
      events: Array<{ seq: number }>;
      lastSeq: number;
      hasMore?: boolean;
      limit?: number;
    }>(`/api/runs/${runId}/events`);
    expect(all.status).toBe(200);
    expect(all.body.events.length).toBeGreaterThanOrEqual(3);
    expect(all.body.lastSeq).toBe(all.body.events[all.body.events.length - 1]!.seq);
    expect(all.body.hasMore).toBe(false);

    // The empty-run cursor (-1) is accepted so callers can replay lastSeq unchanged.
    const minusOne = await server.json<{ events: Array<{ seq: number }> }>(
      `/api/runs/${runId}/events?after=-1`,
    );
    expect(minusOne.status).toBe(200);
    expect(minusOne.body.events.map((event) => event.seq)).toEqual(
      all.body.events.map((event) => event.seq),
    );
    const badCursor = await server.json<{ error: { code: string } }>(
      `/api/runs/${runId}/events?after=-2`,
    );
    expect(badCursor.status).toBe(400);

    const page1 = await server.json<{
      events: Array<{ seq: number }>;
      lastSeq: number;
      hasMore?: boolean;
      limit?: number;
    }>(`/api/runs/${runId}/events?limit=2`);
    expect(page1.status).toBe(200);
    expect(page1.body.limit).toBe(2);
    expect(page1.body.events).toHaveLength(2);
    expect(page1.body.events.map((event) => event.seq)).toEqual([0, 1]);
    expect(page1.body.lastSeq).toBe(1);
    expect(page1.body.hasMore).toBe(true);

    const page2 = await server.json<{
      events: Array<{ seq: number }>;
      lastSeq: number;
      hasMore?: boolean;
    }>(`/api/runs/${runId}/events?after=1&limit=2`);
    expect(page2.body.events.length).toBeGreaterThanOrEqual(1);
    expect(page2.body.events[0]!.seq).toBe(2);
    expect(page2.body.lastSeq).toBe(page2.body.events[page2.body.events.length - 1]!.seq);

    const empty = await server.json<{ events: unknown[]; lastSeq: number }>(
      `/api/runs/${runId}/events?after=${all.body.lastSeq}`,
    );
    expect(empty.body.events).toEqual([]);
    expect(empty.body.lastSeq).toBe(all.body.lastSeq);

    const badLimit = await server.json<{ error: { code: string } }>(
      `/api/runs/${runId}/events?limit=0`,
    );
    expect(badLimit.status).toBe(422);
    expect(badLimit.body.error.code).toBe('validation_failed');
    const tooBig = await server.json<{ error: { code: string } }>(
      `/api/runs/${runId}/events?limit=5001`,
    );
    expect(tooBig.status).toBe(422);

    // A run with zero events must return the caller's cursor (-1, not 0).
    const emptyRunId = 'r-20260101-eeee';
    indexRunRecord(
      server.handle.ctx.owner,
      createRunRecord({
        id: emptyRunId,
        kind: 'run',
        specId: 'simple-gate',
        specHash: 'sha256:empty',
      }),
    );
    const noEvents = await server.json<{ events: unknown[]; lastSeq: number }>(
      `/api/runs/${emptyRunId}/events`,
    );
    expect(noEvents.status).toBe(200);
    expect(noEvents.body.events).toEqual([]);
    expect(noEvents.body.lastSeq).toBe(-1);
    const noEventsAfter = await server.json<{ events: unknown[]; lastSeq: number }>(
      `/api/runs/${emptyRunId}/events?after=7`,
    );
    expect(noEventsAfter.body.lastSeq).toBe(7);
  });

  it('default events page caps at 1000 and reports hasMore for long run histories', async () => {
    const dir = makeTempDir();
    writeWorkflowFile(dir, gateSpec());
    const server = await startTestServer({ dir });
    const runId = 'r-20260101-1000';
    indexRunRecord(
      server.handle.ctx.owner,
      createRunRecord({
        id: runId,
        kind: 'run',
        specId: 'simple-gate',
        specHash: 'sha256:long-events',
      }),
    );
    const insert = server.handle.ctx.owner.prepare(
      'INSERT INTO run_events (run_id, seq, type, data_json, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    const ts = '2026-01-01T00:00:00.000Z';
    server.handle.ctx.owner.transaction(() => {
      for (let seq = 0; seq < 1050; seq += 1) {
        insert.run(runId, seq, 'node.started', JSON.stringify({ nodeId: 'n' }), ts);
      }
    });
    const first = await server.json<{
      events: Array<{ seq: number }>;
      lastSeq: number;
      hasMore?: boolean;
      limit?: number;
    }>(`/api/runs/${runId}/events`);
    expect(first.status).toBe(200);
    expect(first.body.events).toHaveLength(1000);
    expect(first.body.events[0]!.seq).toBe(0);
    expect(first.body.lastSeq).toBe(999);
    expect(first.body.hasMore).toBe(true);
    expect(first.body.limit).toBe(1000);

    const next = await server.json<{
      events: Array<{ seq: number }>;
      lastSeq: number;
      hasMore?: boolean;
    }>(`/api/runs/${runId}/events?after=999`);
    expect(next.body.events).toHaveLength(50);
    expect(next.body.events[0]!.seq).toBe(1000);
    expect(next.body.lastSeq).toBe(1049);
    expect(next.body.hasMore).toBe(false);
  });
});

describe('M5 server residual fixes: reviews, graph mapping, detail flags and sessions', () => {
  it('filters malformed findings safely and paginates /api/reviews with total', async () => {
    const dir = makeTempDir();
    writeWorkflowFile(dir, gateSpec());
    const server = await startTestServer({ dir });
    const runA = await createGateRun(server);
    await waitRunCompleted(server, runA);
    const runB = await createGateRun(server);
    await waitRunCompleted(server, runB);

    const statePath = path.join(dir, 'runs', runA, 'state.json');
    const snapshot = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
      state: Record<string, unknown>;
    };
    snapshot.state.review_result = {
      summary: '畸形 findings',
      findings: [
        { severity: '一般', location: 'b.ts:2', issue: '第二个问题' },
        { severity: '严重', location: 123, issue: '位置非字符串' },
        { severity: '严重', location: 'a.ts:1', issue: '第一个问题' },
      ],
    };
    snapshot.state.fixes = {
      fixes: [
        { finding_id: 'f1', status: 'fixed', note: '已修' },
        { finding_id: 123, status: 'bogus', note: '非法修复项' },
      ],
    };
    fs.writeFileSync(statePath, JSON.stringify(snapshot), 'utf8');

    const filtered = await server.json<{
      reviews: Array<{
        runId: string;
        findings: Array<{ severity: string; location: string }>;
        fixes: unknown[];
      }>;
      total: number;
      limit: number;
      offset: number;
    }>(`/api/reviews?runId=${runA}`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.total).toBe(1);
    expect(filtered.body.limit).toBe(50);
    expect(filtered.body.offset).toBe(0);
    expect(filtered.body.reviews).toHaveLength(1);
    expect(filtered.body.reviews[0]!.findings.map((item) => item.location)).toEqual([
      'a.ts:1',
      'b.ts:2',
    ]);
    expect(filtered.body.reviews[0]!.fixes).toHaveLength(1);

    const page = await server.json<{
      reviews: Array<{ runId: string }>;
      total: number;
      limit: number;
      offset: number;
    }>('/api/reviews?limit=1&offset=0');
    expect(page.status).toBe(200);
    expect(page.body.total).toBe(2);
    expect(page.body.limit).toBe(1);
    expect(page.body.offset).toBe(0);
    expect(page.body.reviews).toHaveLength(1);
    const page2 = await server.json<{
      reviews: Array<{ runId: string }>;
      total: number;
      limit: number;
      offset: number;
    }>('/api/reviews?limit=1&offset=1');
    expect(page2.body.total).toBe(2);
    expect(page2.body.reviews).toHaveLength(1);
    expect(page2.body.reviews[0]!.runId).not.toBe(page.body.reviews[0]!.runId);
    const beyond = await server.json<{ reviews: unknown[]; total: number }>(
      '/api/reviews?limit=1&offset=99',
    );
    expect(beyond.body.reviews).toEqual([]);
    expect(beyond.body.total).toBe(2);

    for (const query of ['limit=0', 'limit=201']) {
      const bad = await server.json<{ error: { code: string } }>(`/api/reviews?${query}`);
      expect(bad.status).toBe(422);
      expect(bad.body.error.code).toBe('validation_failed');
    }
  });

  it('maps interrupted/denied worklog outcomes explicitly instead of completed', async () => {
    const dir = makeTempDir();
    writeWorkflowFile(dir, gateSpec());
    const server = await startTestServer({ dir });
    const runId = await createGateRun(server);
    await waitRunCompleted(server, runId);
    const detail = await server.json<{
      workLogs: Array<Record<string, unknown>>;
      graph: { nodes: Array<{ id: string; status: string }> };
    }>(`/api/runs/${runId}`);
    expect(detail.body.graph.nodes.find((node) => node.id === 'start')?.status).toBe('completed');
    const baseLog = detail.body.workLogs.find((log) => log.nodeId === 'start') as unknown as {
      nodeType: string;
      contextKey: string;
      executionKey: string;
      attemptKey: string;
      attempt: number;
      specHash: string;
      rolePromptHash: string;
      rolePrefixFingerprint: string;
    };
    expect(baseLog).toBeDefined();
    const owner = server.handle.ctx.owner;
    owner
      .prepare("DELETE FROM run_events WHERE run_id = ? AND type LIKE 'node.%'")
      .run(runId);
    const addOutcome = (outcome: 'denied' | 'interrupted'): void => {
      const attempt = baseLog.attempt + (outcome === 'denied' ? 1 : 2);
      const log = createWorkLogRecord({
        runId,
        nodeId: 'start',
        nodeType: baseLog.nodeType as Parameters<typeof createWorkLogRecord>[0]['nodeType'],
        contextKey: baseLog.contextKey,
        executionKey: baseLog.executionKey,
        attemptKey: `${baseLog.executionKey}@${attempt}`,
        attempt,
        specHash: baseLog.specHash,
        rolePromptHash: baseLog.rolePromptHash,
        rolePrefixFingerprint: baseLog.rolePrefixFingerprint,
        durationMs: 1,
        outcome,
      });
      indexWorkLog(owner, log);
    };
    addOutcome('denied');
    const deniedDetail = await server.json<{ graph: { nodes: Array<{ id: string; status: string }> } }>(
      `/api/runs/${runId}`,
    );
    expect(deniedDetail.body.graph.nodes.find((node) => node.id === 'start')?.status).toBe('failed');
    addOutcome('interrupted');
    const interruptedDetail = await server.json<{
      graph: { nodes: Array<{ id: string; status: string }> };
    }>(`/api/runs/${runId}`);
    expect(
      interruptedDetail.body.graph.nodes.find((node) => node.id === 'start')?.status,
    ).toBe('failed');
  });

  it('uses updated_at consistently for possiblyInterrupted in list and detail', async () => {
    const dir = makeTempDir();
    writeWorkflowFile(dir, gateSpec());
    const server = await startTestServer({ dir });
    const runId = await createGateRun(server);
    await waitRunCompleted(server, runId);
    const owner = server.handle.ctx.owner;
    const record = server.handle.ctx.readRunRecord(runId)!;
    const running = { ...record, status: 'running' } as RunRecord & {
      finishedAt?: string;
    };
    delete running.finishedAt;
    const update = (startedAt: string, updatedAt: string): void => {
      running.startedAt = startedAt;
      owner
        .prepare('UPDATE runs SET record_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(running), updatedAt, runId);
    };
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 31 * 60 * 1000).toISOString();

    // Recent startedAt but stale updated_at: both views must flag it.
    update(nowIso, oldIso);
    const list1 = await server.json<{
      runs: Array<{ record: { id: string }; possiblyInterrupted: boolean }>;
    }>('/api/runs');
    expect(
      list1.body.runs.find((item) => item.record.id === runId)?.possiblyInterrupted,
    ).toBe(true);
    const detail1 = await server.json<{ possiblyInterrupted: boolean }>(`/api/runs/${runId}`);
    expect(detail1.body.possiblyInterrupted).toBe(true);

    // Stale startedAt but recent updated_at: neither view may flag it.
    update(oldIso, nowIso);
    const list2 = await server.json<{
      runs: Array<{ record: { id: string }; possiblyInterrupted: boolean }>;
    }>('/api/runs');
    expect(
      list2.body.runs.find((item) => item.record.id === runId)?.possiblyInterrupted,
    ).toBe(false);
    const detail2 = await server.json<{ possiblyInterrupted: boolean }>(`/api/runs/${runId}`);
    expect(detail2.body.possiblyInterrupted).toBe(false);
  });

  it('derives session roleMemoryAttached from memory settings for light detail and strict resume', async () => {
    const server = await startTestServer();
    const created = await server.json<{ session: { id: string } }>('/api/sessions', {
      method: 'POST',
      body: {},
    });
    const sessionId = created.body.session.id;
    const light1 = await server.json<{ resume: { memory: { roleMemoryAttached: boolean } } }>(
      `/api/sessions/${sessionId}`,
    );
    expect(light1.body.resume.memory.roleMemoryAttached).toBe(true);
    const strict1 = await server.json<{ resume: { memory: { roleMemoryAttached: boolean } } }>(
      `/api/sessions/${sessionId}/resume`,
      { method: 'POST' },
    );
    expect(strict1.body.resume.memory.roleMemoryAttached).toBe(true);

    await server.json('/api/config', { method: 'PUT', body: { memory: { enabled: false } } });
    const light2 = await server.json<{ resume: { memory: { roleMemoryAttached: boolean } } }>(
      `/api/sessions/${sessionId}`,
    );
    expect(light2.body.resume.memory.roleMemoryAttached).toBe(false);
    const strict2 = await server.json<{ resume: { memory: { roleMemoryAttached: boolean } } }>(
      `/api/sessions/${sessionId}/resume`,
      { method: 'POST' },
    );
    expect(strict2.body.resume.memory.roleMemoryAttached).toBe(false);

    await server.json('/api/config', { method: 'PUT', body: { memory: { enabled: true } } });
    const light3 = await server.json<{ resume: { memory: { roleMemoryAttached: boolean } } }>(
      `/api/sessions/${sessionId}`,
    );
    expect(light3.body.resume.memory.roleMemoryAttached).toBe(true);
  });

  it('returns an error envelope instead of 202 when a session round fails before creating a run', async () => {
    const server = await startTestServer();
    const created = await server.json<{ session: { id: string } }>('/api/sessions', {
      method: 'POST',
      body: {},
    });
    const sessionId = created.body.session.id;
    const service = server.handle.ctx.sessionService as unknown as {
      runRound: (...args: unknown[]) => Promise<unknown>;
    };
    const original = service.runRound;
    service.runRound = async () => {
      throw new SessionError('conflict', '模拟启动失败：会话锁冲突');
    };
    try {
      const res = await server.json<{ error: { code: string; message: string } }>(
        `/api/sessions/${sessionId}/messages`,
        { method: 'POST', body: { message: '你好' } },
      );
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('conflict');
      expect(res.body.error.message).toContain('模拟启动失败');
      expect(server.handle.ctx.activeRunIds()).toEqual([]);
      const detail = await server.json<{
        session: { rounds: unknown[] };
        activeRunId?: string;
      }>(`/api/sessions/${sessionId}`);
      expect(detail.body.session.rounds).toEqual([]);
      expect(detail.body.activeRunId).toBeUndefined();
    } finally {
      service.runRound = original;
    }
  });

  it('serves 503/404 instead of 500 when index.html or a static asset is unreadable', async () => {
    const webDir = makeTempDir('crw2-web-bad-');
    fs.mkdirSync(path.join(webDir, 'index.html'));
    const server = await startTestServer({ webDistDir: webDir });
    const root = await server.request('/', { auth: false });
    expect(root.status).toBe(503);
    expect(root.status).not.toBe(500);
    expect(await root.text()).toContain('构建产物不存在');

    // Valid index + an unreadable asset path (directory) yields a contained 404.
    fs.rmSync(path.join(webDir, 'index.html'), { recursive: true, force: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), '<div id="root"></div>', 'utf8');
    fs.mkdirSync(path.join(webDir, 'assets', 'app.js'), { recursive: true });
    const okIndex = await server.request('/', { auth: false });
    expect(okIndex.status).toBe(200);
    const badAsset = await server.request('/assets/app.js', { auth: false });
    expect(badAsset.status).toBe(404);
  });
});
