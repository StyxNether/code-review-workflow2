import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ScriptedChatModel,
  closeAllSqliteOwners,
  computeSpecHash,
  createFakeCoreRuntime,
  parseWorkflowSpec,
} from '@crw2/workflow';
import {
  cleanupTestResources,
  createBlockingChatModel,
  fence,
  makeTempDir,
  startTestServer,
  waitUntil,
} from './helpers.js';

afterEach(async () => {
  await cleanupTestResources();
  closeAllSqliteOwners();
});

describe('M5 server workflows: spec view, mermaid, revisions and patch approval', () => {
  it('lists workflows, shows Spec/mermaid/validation and drives patch propose/approve/reject/stale flow', async () => {
    const server = await startTestServer();

    const list = await server.json<{
      workflows: Array<{
        id: string;
        source: string;
        latestRevisionId?: string;
        revisionCount: number;
        pendingPatches: number;
        specHash: string;
      }>;
    }>('/api/workflows');
    expect(list.status).toBe(200);
    const ids = list.body.workflows.map((item) => item.id);
    expect(ids).toEqual(
      expect.arrayContaining(['review-fix-loop', 'parallel-review', 'single-review', 'chat-session', 'custom']),
    );
    const customSummary = list.body.workflows.find((item) => item.id === 'custom')!;
    expect(customSummary.source).toBe('builtin');
    expect(customSummary.revisionCount).toBeGreaterThanOrEqual(1);
    expect(customSummary.pendingPatches).toBe(0);
    expect(customSummary.latestRevisionId).toMatch(/^rev_/);
    expect(customSummary.specHash).toMatch(/^sha256:/);

    const detail = await server.json<{
      workflowId: string;
      spec: { id: string; description?: string; name: string };
      specHash: string;
      mermaid: string;
      validation: { valid: boolean; errors: string[] };
      latestApprovedRevisionId?: string;
      revisions: Array<{ id: string; status: string; specHash: string }>;
    }>('/api/workflows/custom');
    expect(detail.status).toBe(200);
    expect(detail.body.spec.id).toBe('custom');
    expect(detail.body.mermaid).toContain('flowchart TD');
    expect(detail.body.validation).toEqual({ valid: true, errors: [] });
    expect(detail.body.revisions.length).toBeGreaterThanOrEqual(1);
    const baseRevisionId = detail.body.latestApprovedRevisionId!;
    const originalDescription = detail.body.spec.description;
    const originalName = detail.body.spec.name;

    const patches = await server.json<{ patches: Array<{ id: string; status: string }> }>(
      '/api/workflows/custom/patches',
    );
    expect(patches.status).toBe(200);
    expect(patches.body.patches.some((item) => item.id === baseRevisionId && item.status === 'approved')).toBe(true);

    const proposed = await server.json<{
      ok: boolean;
      status: string;
      revisionId: string;
      diff?: string;
      diffText?: string;
      revision?: { status: string; patch?: unknown[] };
    }>('/api/workflows/custom/patches', {
      method: 'POST',
      body: {
        patch: [{ op: 'replace', path: '/description', value: '更新后的工作流描述' }],
        rationale: '更新说明文本',
      },
    });
    expect(proposed.status).toBe(201);
    expect(proposed.body).toMatchObject({ ok: true, status: 'proposed' });
    expect(proposed.body.revisionId).toMatch(/^rev_/);
    expect(proposed.body.diff).toBeTruthy();
    expect(proposed.body.diffText).toContain('更新后的工作流描述');

    // Pending revisions do not change the effective spec until approved.
    const beforeApprove = await server.json<{ spec: { description?: string } }>('/api/workflows/custom');
    expect(beforeApprove.body.spec.description).toBe(originalDescription);
    const pendingList = await server.json<{ workflows: Array<{ id: string; pendingPatches: number }> }>(
      '/api/workflows',
    );
    expect(pendingList.body.workflows.find((item) => item.id === 'custom')!.pendingPatches).toBe(1);

    const approved = await server.json<{
      ok: boolean;
      status: string;
      revisionId: string;
      revision?: { status: string; decidedBy?: string; reason?: string };
    }>(`/api/workflows/custom/patches/${proposed.body.revisionId}/approve`, {
      method: 'POST',
      body: { reason: '同意更新' },
    });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ ok: true, status: 'approved' });
    expect(approved.body.revision).toMatchObject({ status: 'approved', decidedBy: 'user', reason: '同意更新' });

    const afterApprove = await server.json<{
      spec: { description?: string; name: string };
      latestApprovedRevisionId?: string;
      revisions: Array<{ id: string; status: string; diff?: string }>;
    }>('/api/workflows/custom');
    expect(afterApprove.body.spec.description).toBe('更新后的工作流描述');
    expect(afterApprove.body.latestApprovedRevisionId).toBe(proposed.body.revisionId);
    expect(afterApprove.body.revisions).toHaveLength(2);

    // Repeated approve is idempotent.
    const approveAgain = await server.json<{ status: string; ok: boolean }>(
      `/api/workflows/custom/patches/${proposed.body.revisionId}/approve`,
      { method: 'POST', body: {} },
    );
    expect(approveAgain.status).toBe(200);
    expect(approveAgain.body).toMatchObject({ ok: true, status: 'approved' });

    // Stale base revision -> 409 conflict envelope.
    const stale = await server.json<{ error: { code: string; details?: { reason?: string } } }>(
      '/api/workflows/custom/patches',
      {
        method: 'POST',
        body: {
          baseRevisionId,
          patch: [{ op: 'replace', path: '/name', value: '旧基线提案' }],
          rationale: '基于旧修订',
        },
      },
    );
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('conflict');
    expect(stale.body.error.details?.reason).toBe('base_revision_not_head');

    // Validation failure records a rejected revision without replacing the approved one.
    const invalidPatch = await server.json<{
      ok: boolean;
      status: string;
      revisionId: string;
      errors?: string[];
    }>('/api/workflows/custom/patches', {
      method: 'POST',
      body: {
        patch: [{ op: 'replace', path: '/name', value: 123 }],
        rationale: '非法补丁',
      },
    });
    expect(invalidPatch.status).toBe(200);
    expect(invalidPatch.body.ok).toBe(false);
    expect(invalidPatch.body.status).toBe('rejected');
    expect(invalidPatch.body.errors?.join(' ')).toContain('Spec 校验失败');
    const afterInvalid = await server.json<{ spec: { name: string }; revisions: Array<{ id: string; status: string }> }>(
      '/api/workflows/custom',
    );
    expect(afterInvalid.body.spec.name).toBe(originalName);
    expect(
      afterInvalid.body.revisions.some(
        (revision) => revision.id === invalidPatch.body.revisionId && revision.status === 'rejected',
      ),
    ).toBe(true);

    // Explicit rejection flow.
    const second = await server.json<{ status: string; revisionId: string }>(
      '/api/workflows/custom/patches',
      {
        method: 'POST',
        body: {
          patch: [{ op: 'replace', path: '/name', value: '不应生效的名称' }],
          rationale: '待拒绝提案',
        },
      },
    );
    expect(second.status).toBe(201);
    const rejected = await server.json<{
      ok: boolean;
      status: string;
      revision?: { status: string; reason?: string };
    }>(`/api/workflows/custom/patches/${second.body.revisionId}/reject`, {
      method: 'POST',
      body: { reason: '不需要' },
    });
    expect(rejected.status).toBe(200);
    expect(rejected.body).toMatchObject({ ok: false, status: 'rejected' });
    expect(rejected.body.revision).toMatchObject({ status: 'rejected', reason: '不需要' });
    const afterReject = await server.json<{ spec: { name: string } }>('/api/workflows/custom');
    expect(afterReject.body.spec.name).toBe(originalName);

    // Error envelopes for missing workflow / revision / malformed proposal.
    const missingWorkflow = await server.json<{ error: { code: string } }>('/api/workflows/no-such');
    expect(missingWorkflow.status).toBe(404);
    const missingApprove = await server.json<{ error: { code: string } }>(
      '/api/workflows/custom/patches/rev_doesnotexist/approve',
      { method: 'POST', body: {} },
    );
    expect(missingApprove.status).toBe(404);
    const malformed = await server.json<{ error: { code: string } }>('/api/workflows/custom/patches', {
      method: 'POST',
      body: { patch: 'not-an-array', rationale: 'x' },
    });
    expect(malformed.status).toBe(422);
    expect(malformed.body.error.code).toBe('validation_failed');
  });
});

describe('M5 server sessions: create, run round, resume, workspace binding, reviews/usage', () => {
  it('runs an orchestrator ask round as a complete Run and exposes session detail/resume/reviews/usage', async () => {
    const model = new ScriptedChatModel([
      { content: fence({ intent: 'ask', reply: '你好，请描述需求' }) },
    ]);
    const server = await startTestServer({ model });
    const workspaceDir = makeTempDir('crw2-ws-');
    const workspace = await server.json<{ id: string }>('/api/workspaces', {
      method: 'POST',
      body: { path: workspaceDir },
    });
    const created = await server.json<{
      session: {
        id: string;
        status: string;
        settings: {
          rounds?: { maxIterations: number; roundsMode: string };
          severeOnly?: boolean;
          projectId?: string;
        };
        rounds: unknown[];
      };
      resume: { settings: unknown };
    }>('/api/sessions', {
      method: 'POST',
      body: {
        workspaceId: workspace.body.id,
        maxIterations: 2,
        roundsMode: 'exact',
        severeOnly: true,
      },
    });
    expect(created.status).toBe(201);
    const sessionId = created.body.session.id;
    expect(sessionId).toMatch(/^s-\d{8}-[a-f0-9]{4}$/);
    expect(created.body.session.settings).toMatchObject({
      rounds: { maxIterations: 2, roundsMode: 'exact' },
      severeOnly: true,
      projectId: workspace.body.id,
    });
    expect(created.body.resume.settings).toBeTruthy();

    const listed = await server.json<{ sessions: Array<{ id: string }> }>('/api/sessions');
    expect(listed.status).toBe(200);
    expect(listed.body.sessions.map((session) => session.id)).toContain(sessionId);

    const message = await server.json<{
      sessionId: string;
      runId: string;
      roundNo: number;
      status: string;
    }>(`/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      body: { message: '你好', round: 1 },
    });
    expect(message.status).toBe(202);
    expect(message.body).toMatchObject({ sessionId, roundNo: 1, status: 'running' });
    const runId = message.body.runId;
    expect(runId).toMatch(/^r-\d{8}-[a-f0-9]{4}$/);

    const finished = await waitUntil(async () => {
      const res = await server.json<{
        session: {
          latestVersion?: unknown;
          rounds: Array<{
            roundNo: number;
            runId: string;
            intent: string;
            status: string;
            message: string;
            reply: string;
            selectedWorkflow: string;
            selectionReason: string;
            maxIterations: number;
            roundsMode: string;
            roundsSource?: string;
          }>;
        };
        activeRunId?: string;
      }>(`/api/sessions/${sessionId}`);
      return res.body.session.rounds.length === 1 ? res.body : undefined;
    });
    expect(finished.session.rounds[0]).toMatchObject({
      roundNo: 1,
      runId,
      intent: 'ask',
      status: 'completed',
      message: '你好',
      reply: '你好，请描述需求',
      selectedWorkflow: 'none',
      selectionReason: 'ask_reply',
      maxIterations: 1,
      roundsSource: 'cli',
    });
    expect(finished.session.latestVersion).toBeUndefined();
    expect(finished.activeRunId).toBeUndefined();

    const runDetail = await server.json<{ record: { id: string; sessionId?: string; kind: string } }>(
      `/api/runs/${runId}`,
    );
    expect(runDetail.status).toBe(200);
    expect(runDetail.body.record).toMatchObject({ id: runId, sessionId, kind: 'session_round' });

    const resumed = await server.json<{
      session: { id: string; rounds: unknown[] };
      resume: { settings: { rounds?: { maxIterations: number } }; runs: Array<{ runId: string }> };
    }>(`/api/sessions/${sessionId}/resume`, { method: 'POST' });
    expect(resumed.status).toBe(200);
    expect(resumed.body.session.id).toBe(sessionId);
    expect(resumed.body.resume.runs[0]!.runId).toBe(runId);

    const missingSession = await server.json<{ error: { code: string } }>(
      '/api/sessions/s-20260101-ffff',
    );
    expect(missingSession.status).toBe(404);
    const badMessage = await server.json<{ error: { code: string } }>(
      `/api/sessions/${sessionId}/messages`,
      { method: 'POST', body: { message: '' } },
    );
    expect(badMessage.status).toBe(422);
    const badRound = await server.json<{ error: { code: string } }>(
      `/api/sessions/${sessionId}/messages`,
      { method: 'POST', body: { message: '你好', round: 11 } },
    );
    expect(badRound.status).toBe(422);
    const badSessionId = await server.json<{ error: { code: string } }>(
      '/api/sessions/not-an-id',
    );
    expect(badSessionId.status).toBe(400);
    expect(badSessionId.body.error.code).toBe('bad_request');

    // Reviews and usage aggregation reflect completed runs.
    const reviews = await server.json<{
      reviews: Array<{ runId: string; specId: string; findings: unknown[]; fixes: unknown[] }>;
    }>('/api/reviews');
    expect(reviews.status).toBe(200);
    expect(reviews.body.reviews.some((review) => review.runId === runId)).toBe(true);
    const filteredReviews = await server.json<{ reviews: Array<{ runId: string }> }>(
      `/api/reviews?runId=${runId}`,
    );
    expect(filteredReviews.body.reviews).toHaveLength(1);
    const usage = await server.json<{
      totals: { runs: number; calls: number };
      runs: Array<{ runId: string; usage?: { calls?: number } }>;
    }>('/api/usage');
    expect(usage.status).toBe(200);
    expect(usage.body.totals.runs).toBeGreaterThanOrEqual(1);
    expect(usage.body.runs.some((run) => run.runId === runId)).toBe(true);
  });

  it('cancels an active session round and reports the cancelled round', async () => {
    const dir = makeTempDir();
    const gate = createBlockingChatModel([
      { content: fence({ intent: 'ask', reply: '迟到的回复' }) },
    ]);
    const server = await startTestServer({
      dir,
      core: createFakeCoreRuntime({ llm: gate.model, appHome: dir }),
    });
    const created = await server.json<{ session: { id: string } }>('/api/sessions', {
      method: 'POST',
      body: {},
    });
    const sessionId = created.body.session.id;
    const start = await server.json<{ runId: string }>(`/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      body: { message: '慢任务' },
    });
    expect(start.status).toBe(202);
    await gate.entered;
    const cancelPromise = server.json<{
      sessionId: string;
      cancelled: boolean;
      runId?: string;
      status?: string;
    }>(`/api/sessions/${sessionId}/cancel`, { method: 'POST', body: {} });
    await gate.aborted;
    gate.release();
    const cancel = await cancelPromise;
    expect(cancel.status).toBe(200);
    expect(cancel.body).toMatchObject({ sessionId, cancelled: true, runId: start.body.runId });
    const after = await waitUntil(async () => {
      const res = await server.json<{
        session: { rounds: Array<{ runId: string; status: string }> };
      }>(`/api/sessions/${sessionId}`);
      return res.body.session.rounds.length === 1 ? res.body : undefined;
    });
    expect(after.session.rounds[0]).toMatchObject({
      runId: start.body.runId,
      status: 'cancelled',
    });
    const cancelAgain = await server.json<{ cancelled: boolean }>(
      `/api/sessions/${sessionId}/cancel`,
      { method: 'POST', body: {} },
    );
    expect(cancelAgain.body.cancelled).toBe(false);
    const cancelMissing = await server.json<{ error: { code: string } }>(
      '/api/sessions/s-20260101-ffff/cancel',
      { method: 'POST', body: {} },
    );
    expect(cancelMissing.status).toBe(404);
    expect(cancelMissing.body.error.code).toBe('not_found');
  });
});

function writeSpecPatchDemoWorkflow(dir: string): { baseRevisionId: string } {
  const specRaw = {
    specVersion: 1,
    id: 'spec-patch-demo',
    name: '运行时补丁演示',
    description: 'original description',
    roles: [
      {
        id: 'patcher',
        prompt: '提案者',
        tools: ['propose_spec_patch', 'read_file'],
        permissions: 'auto',
      },
    ],
    state: {
      result: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
    },
    nodes: [
      { id: 'propose', type: 'agent', role: 'patcher', task: '提出 Spec 补丁', outputs: ['result'] },
    ],
    edges: [],
    entry: 'propose',
    limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
  };
  const specHash = computeSpecHash(parseWorkflowSpec(specRaw));
  const baseRevisionId = `rev_base_${specHash.replace(/^sha256:/, '').slice(0, 12)}`;
  fs.mkdirSync(path.join(dir, 'workflows'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'workflows', 'spec-patch-demo.json'),
    JSON.stringify(specRaw, null, 2),
  );
  return { baseRevisionId };
}

function proposeThenCompleteModel(baseRevisionId: string): ScriptedChatModel {
  return new ScriptedChatModel((callIndex, messages) => {
    if (messages.some((message) => message.role === 'tool' && message.name === 'propose_spec_patch')) {
      return { content: '补丁提案完成' };
    }
    return {
      toolCalls: [
        {
          id: `p-${callIndex + 1}`,
          name: 'propose_spec_patch',
          arguments: {
            baseRevisionId,
            patch: [{ op: 'replace', path: '/description', value: '运行中批准的新描述' }],
            rationale: '运行中提出补丁',
          },
        },
      ],
    };
  });
}

describe('M5 server workflows: runtime spec patch proposal waiter', () => {
  it('approves an agent-proposed patch through the workflows patch endpoint to resume the waiting run', async () => {
    const dir = makeTempDir();
    const specRaw = {
      specVersion: 1,
      id: 'spec-patch-demo',
      name: '运行时补丁演示',
      description: 'original description',
      roles: [
        {
          id: 'patcher',
          prompt: '提案者',
          tools: ['propose_spec_patch', 'read_file'],
          permissions: 'auto',
        },
      ],
      state: {
        result: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        { id: 'propose', type: 'agent', role: 'patcher', task: '提出 Spec 补丁', outputs: ['result'] },
      ],
      edges: [],
      entry: 'propose',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    };
    const specHash = computeSpecHash(parseWorkflowSpec(specRaw));
    const baseRevisionId = `rev_base_${specHash.replace(/^sha256:/, '').slice(0, 12)}`;
    fs.mkdirSync(path.join(dir, 'workflows'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'workflows', 'spec-patch-demo.json'),
      JSON.stringify(specRaw, null, 2),
    );
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          {
            id: 'p1',
            name: 'propose_spec_patch',
            arguments: {
              baseRevisionId,
              patch: [{ op: 'replace', path: '/description', value: '运行中批准的新描述' }],
              rationale: '运行中提出补丁',
            },
          },
        ],
      },
      { content: '补丁提案完成' },
    ]);
    const server = await startTestServer({ dir, model });
    const base = await server.json<{ latestApprovedRevisionId?: string }>(
      '/api/workflows/spec-patch-demo',
    );
    expect(base.status).toBe(200);
    expect(base.body.latestApprovedRevisionId).toBe(baseRevisionId);

    const start = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'spec-patch-demo' },
    });
    expect(start.status).toBe(202);
    const runId = start.body.runId;
    const proposed = await waitUntil(async () => {
      const res = await server.json<{
        patches: Array<{ id: string; status: string; rationale: string }>;
      }>('/api/workflows/spec-patch-demo/patches');
      return res.body.patches.find((item) => item.status === 'proposed');
    });
    expect(proposed.rationale).toBe('运行中提出补丁');
    // No ordinary approval row is created for the spec patch; it lives in revisions.
    const approvals = await server.json<{ approvals: unknown[] }>(
      `/api/approvals?status=pending&runId=${runId}`,
    );
    expect(approvals.body.approvals).toHaveLength(0);

    const approved = await server.json<{ ok: boolean; status: string; revisionId: string }>(
      `/api/workflows/spec-patch-demo/patches/${proposed.id}/approve`,
      { method: 'POST', body: { reason: '批准运行时补丁' } },
    );
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ ok: true, status: 'approved', revisionId: proposed.id });

    const completed = await waitUntil(async () => {
      const res = await server.json<{
        record: { status: string };
        state: { result?: string };
      }>(`/api/runs/${runId}`);
      return res.body.record.status === 'completed' ? res.body : undefined;
    });
    expect(completed.state.result).toBe('补丁提案完成');
    const workflow = await server.json<{ spec: { description?: string } }>(
      '/api/workflows/spec-patch-demo',
    );
    expect(workflow.body.spec.description).toBe('运行中批准的新描述');
    const events = await server.json<{ events: Array<{ type: string }> }>(
      `/api/runs/${runId}/events`,
    );
    const types = events.body.events.map((event) => event.type);
    expect(types).toContain('spec.patch_proposed');
    expect(types).toContain('spec.patch_approved');
    expect(types[types.length - 1]).toBe('run.completed');
  });

  it('keeps a waiting spec patch alive when an unrelated run completes', async () => {
    const dir = makeTempDir();
    const { baseRevisionId } = writeSpecPatchDemoWorkflow(dir);
    fs.writeFileSync(
      path.join(dir, 'workflows', 'quick-demo.json'),
      JSON.stringify({
        specVersion: 1,
        id: 'quick-demo',
        name: '快速工作流',
        roles: [],
        state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
        nodes: [{ id: 'start', type: 'gate', condition: 'always' }],
        edges: [],
        entry: 'start',
        limits: { maxNodeExecutions: 5, maxSteps: 10 },
      }),
    );
    const model = proposeThenCompleteModel(baseRevisionId);
    const server = await startTestServer({ dir, model });

    const startA = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'spec-patch-demo' },
    });
    expect(startA.status).toBe(202);
    const proposed = await waitUntil(async () => {
      const res = await server.json<{
        patches: Array<{ id: string; status: string }>;
      }>('/api/workflows/spec-patch-demo/patches');
      return res.body.patches.find((item) => item.status === 'proposed');
    });

    // An unrelated run finishes while A waits on the spec patch approval.
    const startB = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'quick-demo' },
    });
    expect(startB.status).toBe(202);
    await waitUntil(async () => {
      const res = await server.json<{ record: { status: string } }>(
        `/api/runs/${startB.body.runId}`,
      );
      return res.body.record.status === 'completed' ? true : undefined;
    });

    const approved = await server.json<{ status: string }>(
      `/api/workflows/spec-patch-demo/patches/${proposed.id}/approve`,
      { method: 'POST', body: { reason: '批准运行时补丁' } },
    );
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('approved');

    const completed = await waitUntil(async () => {
      const res = await server.json<{
        record: { status: string };
        state: { result?: string };
      }>(`/api/runs/${startA.body.runId}`);
      return res.body.record.status === 'completed' ? res.body : undefined;
    });
    expect(completed.state.result).toBe('补丁提案完成');
  });

  it('cancelling one run sharing a revision waiter keeps the sibling run resumable', async () => {
    const dir = makeTempDir();
    const { baseRevisionId } = writeSpecPatchDemoWorkflow(dir);
    const model = proposeThenCompleteModel(baseRevisionId);
    const server = await startTestServer({ dir, model });

    const startA = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'spec-patch-demo' },
    });
    expect(startA.status).toBe(202);
    const proposed = await waitUntil(async () => {
      const res = await server.json<{
        patches: Array<{ id: string; status: string }>;
      }>('/api/workflows/spec-patch-demo/patches');
      return res.body.patches.find((item) => item.status === 'proposed');
    });

    const startB = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'spec-patch-demo' },
    });
    expect(startB.status).toBe(202);
    // tool.started is emitted right before the tool registers its approval waiter.
    await waitUntil(async () => {
      const res = await server.json<{
        events: Array<{ type: string; data?: { name?: string } }>;
      }>(`/api/runs/${startB.body.runId}/events`);
      return res.body.events.some(
        (event) => event.type === 'tool.started' && event.data?.name === 'propose_spec_patch',
      )
        ? true
        : undefined;
    });

    const cancelled = await server.json<{ status: string; alreadyTerminal: boolean }>(
      `/api/runs/${startB.body.runId}/cancel`,
      { method: 'POST', body: {} },
    );
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({ status: 'cancelled', alreadyTerminal: false });

    const approved = await server.json<{ status: string }>(
      `/api/workflows/spec-patch-demo/patches/${proposed.id}/approve`,
      { method: 'POST', body: { reason: '批准运行时补丁' } },
    );
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('approved');

    const completed = await waitUntil(async () => {
      const res = await server.json<{ record: { status: string }; state: { result?: string } }>(
        `/api/runs/${startA.body.runId}`,
      );
      return res.body.record.status === 'completed' ? res.body : undefined;
    });
    expect(completed.state.result).toBe('补丁提案完成');
  });
});
