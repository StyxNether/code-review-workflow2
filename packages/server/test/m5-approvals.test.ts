import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RunLockService,
  ScriptedChatModel,
  closeAllSqliteOwners,
  createCoreRuntimePort,
  type CoreRuntimePort,
  type WorkflowSpec,
} from '@crw2/workflow';
import {
  cleanupTestResources,
  fence,
  flushEventLoop,
  makeTempDir,
  startTestServer,
  waitUntil,
} from './helpers.js';

afterEach(async () => {
  await cleanupTestResources();
  closeAllSqliteOwners();
});

function writeWorkflow(dir: string, spec: unknown): void {
  const workflowsDir = path.join(dir, 'workflows');
  fs.mkdirSync(workflowsDir, { recursive: true });
  const id = (spec as { id: string }).id;
  fs.writeFileSync(path.join(workflowsDir, `${id}.json`), JSON.stringify(spec, null, 2));
}

function approvalSpec(): WorkflowSpec {
  return {
    specVersion: 1,
    id: 'approval-demo',
    name: '人工审批演示',
    roles: [],
    state: {
      result: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
    },
    nodes: [
      {
        id: 'approve',
        type: 'human_approval',
        prompt: '是否继续？',
        onDeny: 'denied_path',
        config: { approvalKind: 'manual', autoPolicy: 'never' },
      },
      { id: 'approved_path', type: 'agent', role: 'reviewer', task: 'approved branch', outputs: ['result'] },
      { id: 'denied_path', type: 'agent', role: 'reviewer', task: 'denied branch', outputs: ['result'] },
    ],
    edges: [{ from: 'approve', to: 'approved_path', when: 'approved' }],
    entry: 'approve',
    limits: { maxNodeExecutions: 10, maxSteps: 20, maxToolRounds: 5, maxTotalTokens: 100_000 },
  } as unknown as WorkflowSpec;
}

function deletionSpec(): WorkflowSpec {
  return {
    specVersion: 1,
    id: 'deletion-demo',
    name: '删除审批演示',
    roles: [
      {
        id: 'encoder',
        prompt: '编码',
        tools: ['read_file', 'write_file', 'edit_file', 'glob'],
        permissions: 'auto',
      },
      {
        id: 'fixer',
        prompt: '修复',
        tools: ['read_file', 'write_file', 'edit_file', 'glob'],
        permissions: 'auto',
      },
    ],
    state: {
      review_result: {
        reducer: { kind: 'replace' },
        type: 'findings',
        initial: {
          findings: [
            { id: 'f-1', severity: '严重', location: 'old.txt:1', issue: '应删除旧文件' },
          ],
          summary: '存在旧文件',
        },
      },
      fixes: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
      code_v1: { reducer: { kind: 'replace' }, type: 'ref', initial: null },
    },
    nodes: [
      {
        id: 'encode',
        type: 'agent',
        role: 'encoder',
        task: '写入初始文件',
        outputs: ['code_v1'],
        contract: 'code_result',
      },
      {
        id: 'fix',
        type: 'agent',
        role: 'fixer',
        task: '按 findings 修复（可能提议删除文件）',
        inputs: ['review_result', 'code_v1'],
        outputs: ['fixes', 'code_v1'],
        contract: 'fix_result',
      },
    ],
    edges: [{ from: 'encode', to: 'fix' }],
    entry: 'encode',
    limits: { maxNodeExecutions: 10, maxSteps: 20, maxToolRounds: 10, maxTotalTokens: 100_000 },
  } as unknown as WorkflowSpec;
}

function deletionModel(): ScriptedChatModel {
  return new ScriptedChatModel([
    {
      toolCalls: [
        { id: 'w1', name: 'write_file', arguments: { path: 'old.txt', content: 'legacy file\n' } },
        { id: 'w2', name: 'write_file', arguments: { path: 'main.ts', content: 'export const x = 1;\n' } },
      ],
    },
    { content: fence({ files: [{ path: 'old.txt' }, { path: 'main.ts' }] }) },
    {
      content: fence({
        fixes: [{ finding_id: 'f-1', status: 'fixed', note: '删除旧文件' }],
        deleted: [{ path: 'old.txt', reason: '冗余旧文件', finding_id: 'f-1' }],
      }),
    },
  ]);
}

describe('M5 server approvals: human approval, continue and idempotent decisions', () => {
  it('interrupts for human approval, keeps it pending on continue, resumes on decision and stays idempotent', async () => {
    const dir = makeTempDir();
    writeWorkflow(dir, approvalSpec());
    const model = new ScriptedChatModel([{ content: 'approved-result' }]);
    const server = await startTestServer({ dir, model });
    const start = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'approval-demo' },
    });
    expect(start.status).toBe(202);
    const runId = start.body.runId;

    const interrupted = await waitUntil(async () => {
      const res = await server.json<{ record: { status: string } }>(`/api/runs/${runId}`);
      return res.body.record.status === 'interrupted' ? res.body : undefined;
    });
    expect(interrupted.record.status).toBe('interrupted');

    const pending = await server.json<{
      approvals: Array<{
        id: string;
        kind: string;
        status: string;
        prompt?: string;
        runId: string;
        nodeId: string;
      }>;
    }>(`/api/approvals?status=pending&runId=${runId}`);
    expect(pending.status).toBe(200);
    expect(pending.body.approvals).toHaveLength(1);
    const approval = pending.body.approvals[0]!;
    expect(approval).toMatchObject({
      kind: 'human_approval',
      status: 'pending',
      prompt: '是否继续？',
      runId,
      nodeId: 'approve',
    });

    // Continue without a decision keeps the approval pending and does not invoke the model.
    const continued = await server.json<{ status: string; resumed: boolean; interrupted: boolean }>(
      `/api/runs/${runId}/continue`,
      { method: 'POST', body: { reason: '检查' } },
    );
    expect(continued.status).toBe(200);
    expect(continued.body).toMatchObject({
      status: 'interrupted',
      resumed: false,
      interrupted: true,
    });
    expect(model.callCount).toBe(0);
    const stillPending = await server.json<{ approvals: Array<{ id: string; status: string }> }>(
      `/api/approvals?status=pending&runId=${runId}`,
    );
    expect(stillPending.body.approvals.map((item) => item.id)).toEqual([approval.id]);

    // Approval resumes the run in the background.
    const approved = await server.json<{
      approvalId: string;
      decision: string;
      status: string;
      consumed: boolean;
      decidedAt?: string;
    }>(`/api/approvals/${approval.id}/decision`, {
      method: 'POST',
      body: { decision: 'approve', reason: '可以继续' },
    });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({
      approvalId: approval.id,
      decision: 'approve',
      status: 'approved',
      consumed: true,
    });
    expect(approved.body.decidedAt).toBeTruthy();

    const completed = await waitUntil(async () => {
      const res = await server.json<{
        record: { status: string };
        state: { result?: string };
      }>(`/api/runs/${runId}`);
      return res.body.record.status === 'completed' ? res.body : undefined;
    });
    expect(completed.state.result).toBe('approved-result');
    expect(model.callCount).toBe(1);

    // Repeated decision is idempotent: existing decision wins, no side effects repeat.
    const repeat = await server.json<{ decision: string; status: string; consumed: boolean }>(
      `/api/approvals/${approval.id}/decision`,
      { method: 'POST', body: { decision: 'deny', reason: '改主意' } },
    );
    expect(repeat.status).toBe(200);
    expect(repeat.body).toMatchObject({ decision: 'approve', status: 'approved', consumed: true });
    await waitUntil(async () =>
      server.handle.ctx.isRunActive(runId) ? undefined : true,
    );
    await flushEventLoop();
    expect(model.callCount).toBe(1);
    const resolved = await server.json<{
      approvals: Array<{
        id: string;
        status: string;
        consumedAt?: string;
        decision?: { decision: string; reason?: string };
      }>;
    }>(`/api/approvals?runId=${runId}`);
    expect(resolved.body.approvals[0]).toMatchObject({
      id: approval.id,
      status: 'approved',
      decision: { decision: 'approve', reason: '可以继续' },
    });
    expect(resolved.body.approvals[0]!.consumedAt).toBeTruthy();

    // Continue on a terminal run is a conflict; missing run is not found.
    const conflict = await server.json<{ error: { code: string } }>(`/api/runs/${runId}/continue`, {
      method: 'POST',
      body: {},
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('conflict');
    const notFound = await server.json<{ error: { code: string } }>(
      '/api/runs/r-20260101-ffff/continue',
      { method: 'POST', body: {} },
    );
    expect(notFound.status).toBe(404);
    expect(notFound.body.error.code).toBe('not_found');

    // Unknown approval and invalid body keep the error envelope.
    const unknownApproval = await server.json<{ error: { code: string } }>(
      '/api/approvals/ap_doesnotexist/decision',
      { method: 'POST', body: { decision: 'approve' } },
    );
    expect(unknownApproval.status).toBe(404);
    const invalidDecision = await server.json<{ error: { code: string } }>(
      `/api/approvals/${approval.id}/decision`,
      { method: 'POST', body: { decision: 'maybe' } },
    );
    expect(invalidDecision.status).toBe(422);
    expect(invalidDecision.body.error.code).toBe('validation_failed');
  });

  it('retries resume on a repeated decision when the first resume attempt failed on a lock', async () => {
    const dir = makeTempDir();
    writeWorkflow(dir, approvalSpec());
    const model = new ScriptedChatModel([{ content: 'resumed-after-retry' }]);
    const server = await startTestServer({ dir, model });
    const start = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'approval-demo' },
    });
    const runId = start.body.runId;
    await waitUntil(async () => {
      const res = await server.json<{ record: { status: string } }>(`/api/runs/${runId}`);
      return res.body.record.status === 'interrupted' ? true : undefined;
    });
    const pending = await server.json<{ approvals: Array<{ id: string }> }>(
      `/api/approvals?status=pending&runId=${runId}`,
    );
    const approvalId = pending.body.approvals[0]!.id;
    const locks = new RunLockService(server.handle.ctx.owner);
    locks.acquire(runId, 'blocker');
    try {
      const first = await server.json<{ decision: string; status: string }>(
        `/api/approvals/${approvalId}/decision`,
        { method: 'POST', body: { decision: 'approve', reason: '首次批准' } },
      );
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ decision: 'approve', status: 'approved' });
      const stillInterrupted = await waitUntil(async () => {
        const res = await server.json<{ record: { status: string } }>(`/api/runs/${runId}`);
        return res.body.record.status === 'interrupted' &&
          !server.handle.ctx.isRunActive(runId)
          ? res.body
          : undefined;
      });
      expect(stillInterrupted.record.status).toBe('interrupted');
      expect(model.callCount).toBe(0);
    } finally {
      locks.release(runId, 'blocker');
    }
    const retry = await server.json<{ decision: string; status: string }>(
      `/api/approvals/${approvalId}/decision`,
      { method: 'POST', body: { decision: 'approve', reason: '重试' } },
    );
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ decision: 'approve', status: 'approved' });
    const completed = await waitUntil(async () => {
      const res = await server.json<{ record: { status: string }; state: { result?: string } }>(
        `/api/runs/${runId}`,
      );
      return res.body.record.status === 'completed' ? res.body : undefined;
    });
    expect(completed.state.result).toBe('resumed-after-retry');
    expect(model.callCount).toBe(1);
  });

  it('reports a lock conflict for continue while another owner holds the run lock', async () => {
    const dir = makeTempDir();
    writeWorkflow(dir, approvalSpec());
    const server = await startTestServer({ dir, model: new ScriptedChatModel([]) });
    const start = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'approval-demo' },
    });
    const runId = start.body.runId;
    await waitUntil(async () => {
      const res = await server.json<{ record: { status: string } }>(`/api/runs/${runId}`);
      return res.body.record.status === 'interrupted' ? true : undefined;
    });
    const locks = new RunLockService(server.handle.ctx.owner);
    locks.acquire(runId, 'other-owner');
    try {
      const res = await server.json<{ error: { code: string; details?: { reason?: string } } }>(
        `/api/runs/${runId}/continue`,
        { method: 'POST', body: {} },
      );
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('conflict');
    } finally {
      locks.release(runId, 'other-owner');
    }
  });
});

describe('M5 server approvals: deletion approvals', () => {
  it('exposes deletion approval details (path/hash/size/reason), applies approved deletion once', async () => {
    const dir = makeTempDir();
    writeWorkflow(dir, deletionSpec());
    const model = deletionModel();
    const server = await startTestServer({ dir, model });
    const start = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'deletion-demo' },
    });
    const runId = start.body.runId;
    const pending = await waitUntil(async () => {
      const res = await server.json<{
        approvals: Array<{
          id: string;
          kind: string;
          status: string;
          path?: string;
          sha256?: string;
          size?: number;
          reason?: string;
          prompt?: string;
        }>;
      }>(`/api/approvals?status=pending&runId=${runId}`);
      return res.body.approvals.length > 0 ? res.body.approvals[0] : undefined;
    });
    expect(pending.kind).toBe('deletion');
    expect(pending.status).toBe('pending');
    expect(pending.path).toBe('old.txt');
    expect(pending.sha256).toMatch(/^sha256:/);
    expect(pending.size).toBe('legacy file\n'.length);
    expect(pending.reason).toBe('冗余旧文件');
    expect(pending.prompt).toContain('old.txt');

    const stillRunning = await server.json<{ record: { status: string } }>(`/api/runs/${runId}`);
    expect(stillRunning.body.record.status).toBe('running');

    const approved = await server.json<{ decision: string; status: string; consumed: boolean }>(
      `/api/approvals/${pending.id}/decision`,
      { method: 'POST', body: { decision: 'approve', reason: '确认删除' } },
    );
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ decision: 'approve', status: 'approved', consumed: true });

    const completed = await waitUntil(async () => {
      const res = await server.json<{
        record: { status: string };
        state: { fixes: { fixes: Array<{ status: string }>; deleted?: string[] } };
        deletionApprovals: Array<{
          id: string;
          status: string;
          appliedAt?: string;
          appliedVersion?: string;
          decision?: { reason?: string };
        }>;
        versions: Array<{ versionName: string }>;
      }>(`/api/runs/${runId}`);
      return res.body.record.status === 'completed' ? res.body : undefined;
    });
    expect(completed.state.fixes.fixes[0]!.status).toBe('fixed');
    expect(completed.state.fixes.deleted).toEqual(['old.txt']);
    expect(completed.deletionApprovals).toHaveLength(1);
    expect(completed.deletionApprovals[0]).toMatchObject({
      status: 'approved',
      appliedVersion: 'code_v2',
      decision: { reason: '确认删除' },
    });
    expect(completed.deletionApprovals[0]!.appliedAt).toBeTruthy();
    expect(completed.versions.map((version) => version.versionName)).toEqual(['code_v1', 'code_v2']);

    const deletedFile = await server.json<{ error: { code: string } }>(
      `/api/runs/${runId}/versions/code_v2/file?path=old.txt`,
    );
    expect(deletedFile.status).toBe(404);
    const keptFile = await server.json<{ content: string }>(
      `/api/runs/${runId}/versions/code_v2/file?path=main.ts`,
    );
    expect(keptFile.status).toBe(200);
    expect(keptFile.body.content).toContain('export const x = 1');

    // Repeated decision (even with opposite value) is idempotent and does not re-apply.
    const repeat = await server.json<{ decision: string; status: string }>(
      `/api/approvals/${pending.id}/decision`,
      { method: 'POST', body: { decision: 'deny', reason: '改主意' } },
    );
    expect(repeat.body).toMatchObject({ decision: 'approve', status: 'approved' });
    const afterRepeat = await server.json<{
      versions: Array<{ versionName: string }>;
      deletionApprovals: Array<{ appliedVersion?: string; appliedAt?: string }>;
    }>(`/api/runs/${runId}`);
    expect(afterRepeat.body.versions).toHaveLength(2);
    expect(afterRepeat.body.deletionApprovals[0]!.appliedVersion).toBe('code_v2');
    expect(model.callCount).toBe(3);
  });

  it('cancels a run that is waiting for a deletion approval without applying side effects', async () => {
    const dir = makeTempDir();
    writeWorkflow(dir, deletionSpec());
    const server = await startTestServer({ dir, model: deletionModel() });
    const start = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'deletion-demo' },
    });
    const runId = start.body.runId;
    const pending = await waitUntil(async () => {
      const res = await server.json<{ approvals: Array<{ id: string; kind: string }> }>(
        `/api/approvals?status=pending&runId=${runId}`,
      );
      return res.body.approvals[0];
    });
    expect(pending.kind).toBe('deletion');
    const cancel = await server.json<{ status: string; alreadyTerminal: boolean }>(
      `/api/runs/${runId}/cancel`,
      { method: 'POST', body: { reason: '取消等待审批的运行' } },
    );
    expect(cancel.status).toBe(200);
    expect(cancel.body.status).toBe('cancelled');
    const detail = await server.json<{
      record: { status: string };
      versions: Array<{ versionName: string }>;
      deletionApprovals: Array<{ id: string; status: string; decision?: { reason?: string } }>;
    }>(`/api/runs/${runId}`);
    expect(detail.body.record.status).toBe('cancelled');
    expect(detail.body.versions.map((version) => version.versionName)).toEqual(['code_v1']);
    const deletion = detail.body.deletionApprovals[0];
    expect(deletion).toBeDefined();
    expect(deletion!.status).not.toBe('pending');
    const pendingAfter = await server.json<{ approvals: unknown[] }>(
      `/api/approvals?status=pending&runId=${runId}`,
    );
    expect(pendingAfter.body.approvals).toHaveLength(0);
  });

  it('denies a deletion, marks the fix item skipped with the reason and keeps findings/versions', async () => {
    const dir = makeTempDir();
    writeWorkflow(dir, deletionSpec());
    const server = await startTestServer({ dir, model: deletionModel() });
    const start = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'deletion-demo' },
    });
    const runId = start.body.runId;
    const pending = await waitUntil(async () => {
      const res = await server.json<{ approvals: Array<{ id: string; kind: string }> }>(
        `/api/approvals?status=pending&runId=${runId}`,
      );
      return res.body.approvals[0];
    });
    expect(pending.kind).toBe('deletion');
    const denied = await server.json<{ decision: string; status: string; consumed: boolean }>(
      `/api/approvals/${pending.id}/decision`,
      { method: 'POST', body: { decision: 'deny', reason: '不能删除' } },
    );
    expect(denied.status).toBe(200);
    expect(denied.body).toMatchObject({ decision: 'deny', status: 'denied', consumed: true });
    const completed = await waitUntil(async () => {
      const res = await server.json<{
        record: { status: string };
        state: {
          fixes: { fixes: Array<{ status: string; note: string }> };
          review_result: { findings: unknown[] };
        };
        deletionApprovals: Array<{ status: string; decision?: { reason?: string } }>;
        versions: Array<{ versionName: string }>;
      }>(`/api/runs/${runId}`);
      return res.body.record.status === 'completed' ? res.body : undefined;
    });
    expect(completed.state.fixes.fixes[0]!.status).toBe('skipped');
    expect(completed.state.fixes.fixes[0]!.note).toContain('不能删除');
    expect(completed.state.review_result.findings).toHaveLength(1);
    expect(completed.versions.map((version) => version.versionName)).toEqual(['code_v1']);
    expect(completed.deletionApprovals[0]).toMatchObject({
      status: 'denied',
      decision: { reason: '不能删除' },
    });
  });
  it('syncs a real-core approval timeout into H2 approval rows and run events', async () => {
    const dir = makeTempDir();
    writeWorkflow(dir, {
      specVersion: 1,
      id: 'tool-timeout-demo',
      name: '工具审批超时演示',
      roles: [
        { id: 'worker', prompt: '工作', tools: ['write_file'], permissions: 'ask' },
      ],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        {
          id: 'work',
          type: 'agent',
          role: 'worker',
          task: '写文件',
          inputs: ['requirement'],
          outputs: ['out'],
        },
      ],
      edges: [],
      entry: 'work',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
    const realCore = await createCoreRuntimePort({
      appHome: dir,
      envPrefix: 'CRW2',
      env: {},
      approvalTimeoutMs: 30,
    });
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          { id: 'w1', name: 'write_file', arguments: { path: 'a.txt', content: 'x' } },
        ],
      },
      { content: 'done-after-timeout' },
    ]);
    const core: CoreRuntimePort = {
      ...realCore,
      llm: {
        ...realCore.llm,
        createModel: () => ({
          modelRef: model.modelRef,
          model: model.model,
          invoke: (messages, options) => model.invoke(messages, options),
          stream: (messages, options) => model.stream(messages, options),
        }),
      },
    };
    const server = await startTestServer({ dir, core });
    const start = await server.json<{ runId: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'tool-timeout-demo', input: { requirement: '写文件' } },
    });
    expect(start.status).toBe(202);
    const runId = start.body.runId;
    const terminal = await waitUntil(async () => {
      const res = await server.json<{ record: { status: string } }>(`/api/runs/${runId}`);
      const status = res.body.record.status;
      return ['completed', 'failed', 'cancelled'].includes(status) ? res.body.record : undefined;
    }, 8000);
    expect(terminal.status).toBe('completed');
    const resolved = await waitUntil(async () => {
      const res = await server.json<{
        approvals: Array<{ id: string; status: string; decision?: { decision: string; reason?: string } }>;
      }>(`/api/approvals?runId=${runId}`);
      return res.body.approvals.find((item) => item.status !== 'pending');
    }, 8000);
    expect(resolved).toMatchObject({ status: 'denied' });
    expect(resolved.decision?.reason ?? '').toContain('超时');
    const events = await server.json<{ events: Array<{ type: string; data?: { decision?: string } }> }>(
      `/api/runs/${runId}/events`,
    );
    expect(events.body.events.some((event) => event.type === 'approval.requested')).toBe(true);
    expect(
      events.body.events.some(
        (event) => event.type === 'approval.resolved' && event.data?.decision === 'deny',
      ),
    ).toBe(true);
    // A late user decision is idempotent and must not change the timeout denial.
    const late = await server.json<{ decision: string; alreadyDecided: boolean }>(
      `/api/approvals/${resolved.id}/decision`,
      { method: 'POST', body: { decision: 'approve', reason: '迟到批准' } },
    );
    expect(late.body).toMatchObject({ decision: 'deny' });
    const afterLate = await server.json<{ approvals: Array<{ id: string; status: string }> }>(
      `/api/approvals?runId=${runId}`,
    );
    expect(afterLate.body.approvals.find((item) => item.id === resolved.id)?.status).toBe('denied');
    await realCore.close();
  });

});
