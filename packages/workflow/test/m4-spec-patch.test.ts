import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ScriptedChatModel,
  SpecPatchError,
  SpecPatchService,
  applyJsonPatch,
  CURRENT_SCHEMA_VERSION,
  closeAllSqliteOwners,
  computeNormalizedJsonDiff,
  computeSpecHash,
  createFakeCoreRuntime,
  decideSpecPatch,
  getLatestApprovedSpecRevision,
  getBuiltinTemplate,
  getSpecRevision,
  getSqliteOwner,
  listSpecRevisions,
  migrateSqliteSchema,
  parseWorkflowSpec,
  proposeSpecPatch,
  registerSpecRevision,
  renderJsonDiffText,
  runWorkflow,
  validateJsonPatchOperations,
  JsonPatchError,
  type CoreRuntimePort,
  type UserApprovalRequest,
  type WorkflowSpec,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-m4-patch-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
  migrateSqliteSchema(owner);
  return { dir, owner, runsRoot: path.join(dir, 'runs') };
}

const singleReview = () => parseWorkflowSpec(getBuiltinTemplate('single-review'));

function toolNodeSpec(baseRevisionId: string, patch: unknown): WorkflowSpec {
  return parseWorkflowSpec({
    specVersion: 1,
    id: 'patch-demo',
    name: '补丁演示',
    roles: [],
    state: {
      patch_result: { reducer: { kind: 'replace' }, type: 'json' },
    },
    nodes: [
      {
        id: 'propose',
        type: 'tool',
        tool: 'propose_spec_patch',
        outputs: ['patch_result'],
        config: {
          params: {
            baseRevisionId,
            patch,
            rationale: '工具节点提交补丁',
          },
        },
      },
    ],
    edges: [],
    entry: 'propose',
    limits: { maxNodeExecutions: 3, maxSteps: 5 },
  });
}

describe('M4 JSON Patch: RFC6902 application, limits and normalized diff', () => {
  it('applies add/remove/replace/move/copy/test with pointer escaping', () => {
    const base = {
      name: 'a',
      nodes: [{ id: 'n1', task: 'x' }, { id: 'n2', task: 'y' }],
      'a/b~c': { value: 1 },
      nested: { keep: true, drop: 'me' },
    };
    const patched = applyJsonPatch(base, [
      { op: 'replace', path: '/name', value: 'b' },
      { op: 'add', path: '/nodes/2', value: { id: 'n3', task: 'z' } },
      { op: 'remove', path: '/nested/drop' },
      { op: 'move', from: '/nodes/1', path: '/nodes/0' },
      { op: 'copy', from: '/name', path: '/nested/copied' },
      { op: 'test', path: '/a~1b~0c', value: { value: 1 } },
      { op: 'replace', path: '/a~1b~0c/value', value: 2 },
    ]);
    expect(patched).toEqual({
      name: 'b',
      nodes: [
        { id: 'n2', task: 'y' },
        { id: 'n1', task: 'x' },
        { id: 'n3', task: 'z' },
      ],
      'a/b~c': { value: 2 },
      nested: { keep: true, copied: 'b' },
    });
    // Original document is never mutated.
    expect(base.name).toBe('a');
    expect(base.nodes).toHaveLength(2);
    expect(() =>
      applyJsonPatch(base, [{ op: 'test', path: '/name', value: 'wrong' }]),
    ).toThrowError(/test 操作不匹配/);
    expect(() =>
      applyJsonPatch(base, [{ op: 'remove', path: '/missing' }]),
    ).toThrowError(/目标不存在/);
    expect(() =>
      applyJsonPatch(base, [{ op: 'replace', path: '/nodes/5/id', value: 'x' }]),
    ).toThrowError(/不存在/);
    expect(() =>
      applyJsonPatch(base, [{ op: 'move', from: '/nested', path: '/nested/child' }]),
    ).toThrowError(/子路径/);
    // Same-location move still requires the source to exist (RFC6902).
    expect(() =>
      applyJsonPatch(base, [{ op: 'move', from: '/missing', path: '/missing' }]),
    ).toThrowError(/目标不存在|路径不存在/);
    // RFC6902 test equality ignores object member order.
    expect(() =>
      applyJsonPatch({ obj: { a: 1, b: 2 } }, [{ op: 'test', path: '/obj', value: { b: 2, a: 1 } }]),
    ).not.toThrow();
    // RFC6901 allows the empty-string member name ("/" pointer).
    expect(
      applyJsonPatch({ '': 1, keep: true }, [{ op: 'replace', path: '/', value: 2 }]),
    ).toEqual({ '': 2, keep: true });
  });

  it('rejects forbidden paths, root edits, prototype keys, excessive operations and oversize patches', () => {
    const limits = {
      allowedRootKeys: ['name', 'nodes'],
      maxOperations: 3,
      maxPatchBytes: 1024,
      maxPathLength: 64,
      maxPathDepth: 4,
      forbiddenKeys: ['__proto__', 'prototype', 'constructor'],
    };
    const doc = { name: 'a', nodes: [], id: 'fixed' };
    expect(() => applyJsonPatch(doc, [{ op: 'replace', path: '', value: {} }], limits)).toThrowError(
      /根文档/,
    );
    expect(() => applyJsonPatch(doc, [{ op: 'replace', path: '/id', value: 'x' }], limits)).toThrowError(
      /白名单/,
    );
    expect(() =>
      applyJsonPatch(doc, [{ op: 'add', path: '/nodes/0/__proto__', value: { polluted: true } }], limits),
    ).toThrowError(/禁止/);
    expect(() =>
      applyJsonPatch(doc, [{ op: 'add', path: '/nodes/0/constructor', value: 1 }], limits),
    ).toThrowError(/禁止/);
    expect(() =>
      applyJsonPatch(
        doc,
        Array.from({ length: 4 }, () => ({ op: 'add', path: '/nodes/-', value: 1 })),
        limits,
      ),
    ).toThrowError(/操作数/);
    expect(() =>
      applyJsonPatch(
        doc,
        [{ op: 'add', path: '/nodes/-', value: 'x'.repeat(2048) }],
        limits,
      ),
    ).toThrowError(/大小/);
    expect(() =>
      applyJsonPatch(doc, [{ op: 'add', path: '/nodes/0/a/b/c/d/e', value: 1 }], limits),
    ).toThrowError(/深度/);
    expect(() =>
      validateJsonPatchOperations([{ op: 'add', path: '/nodes/01', value: 1 }], limits),
    ).not.toThrow();
    expect(() =>
      applyJsonPatch(doc, [{ op: 'replace', path: '/nodes/01', value: 1 }], limits),
    ).toThrowError(JsonPatchError);
    expect(() =>
      validateJsonPatchOperations([{ op: 'add', path: '/name' }], limits),
    ).toThrowError(/必须包含 value/);
    expect(() =>
      validateJsonPatchOperations([{ op: 'move', path: '/name' }], limits),
    ).toThrowError(/必须包含 from/);
  });

  it('computes deterministic normalized diffs and readable text', () => {
    const base = { name: 'a', nodes: [{ id: 'n1' }], limits: { maxSteps: 1 } };
    const next = { name: 'b', nodes: [{ id: 'n1' }, { id: 'n2' }], limits: { maxSteps: 1 } };
    const diff = computeNormalizedJsonDiff(base, next);
    expect(diff).toEqual([
      { op: 'replace', path: '/name', value: 'b' },
      { op: 'replace', path: '/nodes', value: [{ id: 'n1' }, { id: 'n2' }] },
    ]);
    expect(computeNormalizedJsonDiff(base, next)).toEqual(diff);
    expect(renderJsonDiffText(diff)).toContain('~ /name = "b"');
    expect(computeNormalizedJsonDiff(base, base)).toEqual([]);
    // Key-order-only differences are structural equality, not a diff.
    expect(computeNormalizedJsonDiff({ a: 1, b: 2 }, { b: 2, a: 1 })).toEqual([]);
  });
});

describe('M4 spec patches: revision lifecycle and approval policy', () => {
  it('proposes, diffs, explicitly approves and keeps immutable revision history', async () => {
    const { owner } = setupEnv();
    const baseSpec = singleReview();
    const base = registerSpecRevision(owner, { workflowId: baseSpec.id, spec: baseSpec });
    expect(base.id).toBe('rev_base_' + base.specHash.replace('sha256:', '').slice(0, 12));
    expect(base.status).toBe('approved');
    // Idempotent base registration.
    expect(registerSpecRevision(owner, { workflowId: baseSpec.id, spec: baseSpec }).id).toBe(base.id);

    const patch = [
      { op: 'replace', path: '/nodes/0/task', value: '审查用户输入并输出 review_result' },
      { op: 'add', path: '/nodes/0/config', value: { maxToolRounds: 3 } },
    ];
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const proposed = await proposeSpecPatch(
      owner,
      {
        workflowId: baseSpec.id,
        baseRevisionId: base.id,
        patch,
        rationale: '收紧审查任务并限制工具轮次',
        actor: 'agent:reviewer',
      },
      { emitEvent: (type, data) => events.push({ type, data }) },
    );
    expect(proposed).toMatchObject({ ok: true, status: 'proposed', reason: 'awaiting_approval' });
    expect(proposed.revisionId).toMatch(/^rev_[0-9a-f]{16}$/);
    const pending = getSpecRevision(owner, proposed.revisionId)!;
    expect(pending).toMatchObject({
      status: 'proposed',
      parentRevisionId: base.id,
      rationale: '收紧审查任务并限制工具轮次',
    });
    expect(pending.spec.nodes[0]).toMatchObject({
      task: '审查用户输入并输出 review_result',
      config: { maxToolRounds: 3 },
    });
    expect(pending.specHash).not.toBe(base.specHash);
    expect(pending.patch).toEqual(patch);
    const diffOps = JSON.parse(pending.diff!) as Array<{ op: string; path: string }>;
    expect(diffOps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ op: 'replace', path: '/nodes' }),
      ]),
    );
    // Base revision remains immutable.
    expect(getSpecRevision(owner, base.id)?.spec.nodes[0]).not.toHaveProperty('config');
    expect(events.map((event) => event.type)).toEqual(['spec.patch_proposed']);

    const approved = decideSpecPatch(
      owner,
      proposed.revisionId,
      { decision: 'approve', reason: '同意补丁', actor: 'user' },
      { emitEvent: (type, data) => events.push({ type, data }) },
    );
    expect(approved).toMatchObject({
      ok: true,
      status: 'approved',
      revisionId: proposed.revisionId,
      actor: 'user',
      reason: '同意补丁',
    });
    expect(getLatestApprovedSpecRevision(owner, baseSpec.id)?.id).toBe(proposed.revisionId);
    expect(listSpecRevisions(owner, baseSpec.id).map((revision) => revision.status)).toEqual([
      'approved',
      'approved',
    ]);
    // Repeated decisions are idempotent.
    const repeat = decideSpecPatch(owner, proposed.revisionId, {
      decision: 'deny',
      actor: 'other',
      reason: '迟到决定',
    });
    expect(repeat).toMatchObject({ status: 'approved', alreadyDecided: true });
    expect(repeat.revision?.decidedBy).toBe('user');
    expect(events.map((event) => event.type)).toEqual([
      'spec.patch_proposed',
      'spec.patch_approved',
    ]);
  });

  it('rejects stale-base proposals at propose and decision time instead of reverting newer revisions', async () => {
    const { owner } = setupEnv();
    const baseSpec = singleReview();
    const base = registerSpecRevision(owner, { workflowId: baseSpec.id, spec: baseSpec });
    const first = await proposeSpecPatch(
      owner,
      {
        workflowId: baseSpec.id,
        baseRevisionId: base.id,
        patch: [{ op: 'replace', path: '/name', value: '版本 2' }],
        rationale: '首个补丁',
        actor: 'agent',
      },
      { approvalPolicy: 'policy_allowed', autoApprove: true },
    );
    expect(first.status).toBe('approved');
    // New proposals must target the current approved head.
    await expect(
      proposeSpecPatch(
        owner,
        {
          workflowId: baseSpec.id,
          baseRevisionId: base.id,
          patch: [{ op: 'replace', path: '/description', value: '基于旧基线' }],
          rationale: '陈旧基线',
          actor: 'agent',
        },
        { approvalPolicy: 'policy_allowed', autoApprove: true },
      ),
    ).rejects.toMatchObject({ code: 'base_revision_not_head' });
    expect(getLatestApprovedSpecRevision(owner, baseSpec.id)?.id).toBe(first.revisionId);

    // Two pending proposals on the same head: whichever is approved second is stale.
    const firstPending = await proposeSpecPatch(
      owner,
      {
        workflowId: baseSpec.id,
        baseRevisionId: first.revisionId!,
        patch: [{ op: 'replace', path: '/description', value: '分支 A' }],
        rationale: '分支 A',
        actor: 'agent',
      },
      { interactionMode: 'interactive' },
    );
    const secondHead = await proposeSpecPatch(
      owner,
      {
        workflowId: baseSpec.id,
        baseRevisionId: first.revisionId!,
        patch: [{ op: 'replace', path: '/description', value: '分支 B' }],
        rationale: '分支 B',
        actor: 'agent',
      },
      { approvalPolicy: 'policy_allowed', autoApprove: true },
    );
    expect(secondHead.status).toBe('approved');
    const staleDecision = decideSpecPatch(owner, firstPending.revisionId, {
      decision: 'approve',
      actor: 'user',
      reason: '迟到批准',
    });
    expect(staleDecision).toMatchObject({ ok: false, status: 'rejected', actor: 'policy' });
    expect(staleDecision.reason).toContain('stale_base');
    expect(getLatestApprovedSpecRevision(owner, baseSpec.id)?.id).toBe(secondHead.revisionId);
  });

  it('re-presents pending proposals for approval and rejects on provider failure', async () => {
    const { owner } = setupEnv();
    const baseSpec = singleReview();
    const base = registerSpecRevision(owner, { workflowId: baseSpec.id, spec: baseSpec });
    const patch = [{ op: 'replace', path: '/description', value: '待审批补丁' }];
    const pending = await proposeSpecPatch(
      owner,
      {
        workflowId: baseSpec.id,
        baseRevisionId: base.id,
        patch,
        rationale: '等待审批',
        actor: 'agent',
      },
      { interactionMode: 'interactive' },
    );
    expect(pending.status).toBe('proposed');
    let providerCalls = 0;
    const approved = await proposeSpecPatch(
      owner,
      {
        workflowId: baseSpec.id,
        baseRevisionId: base.id,
        patch,
        rationale: '等待审批',
        actor: 'agent',
      },
      {
        interactionMode: 'interactive',
        approvalProvider: () => {
          providerCalls += 1;
          return { decision: 'approve', reason: '补批', actor: 'user' };
        },
      },
    );
    expect(providerCalls).toBe(1);
    expect(approved).toMatchObject({
      ok: true,
      status: 'approved',
      revisionId: pending.revisionId,
    });

    const retryPatch = [{ op: 'replace', path: '/description', value: '审批器异常' }];
    let failure: unknown;
    try {
      await proposeSpecPatch(
        owner,
        {
          workflowId: baseSpec.id,
          baseRevisionId: approved.revisionId!,
          patch: retryPatch,
          rationale: '审批器抛错',
          actor: 'agent',
        },
        {
          interactionMode: 'interactive',
          approvalProvider: () => {
            throw new Error('provider unavailable');
          },
        },
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(SpecPatchError);
    expect((failure as SpecPatchError).code).toBe('approval_provider_error');
    const pendingAfterFailure = listSpecRevisions(owner, baseSpec.id).find(
      (revision) => revision.rationale === '审批器抛错',
    );
    expect(pendingAfterFailure?.status).toBe('proposed');
    // The deterministic revisionId was retained, so retrying the same patch can
    // still be presented and approved instead of being permanently rejected.
    const retried = await proposeSpecPatch(
      owner,
      {
        workflowId: baseSpec.id,
        baseRevisionId: approved.revisionId!,
        patch: retryPatch,
        rationale: '审批器抛错',
        actor: 'agent',
      },
      {
        interactionMode: 'interactive',
        approvalProvider: () => ({ decision: 'approve', reason: '重试批准', actor: 'user' }),
      },
    );
    expect(retried).toMatchObject({
      ok: true,
      status: 'approved',
      revisionId: pendingAfterFailure?.id,
    });
  });

  it('never lets caller limits override safety guards and only allows tightening', async () => {
    const { owner } = setupEnv();
    const baseSpec = singleReview();
    const base = registerSpecRevision(owner, { workflowId: baseSpec.id, spec: baseSpec });
    await expect(
      proposeSpecPatch(
        owner,
        {
          workflowId: baseSpec.id,
          baseRevisionId: base.id,
          patch: [{ op: 'replace', path: '/id', value: 'hacked' }],
          rationale: '尝试放宽白名单',
          actor: 'agent',
          limits: {
            allowedRootKeys: ['id'],
            forbiddenKeys: [],
            maxPatchBytes: 10_000_000,
            maxOperations: 1000,
          },
        },
        { approvalPolicy: 'policy_allowed', autoApprove: true },
      ),
    ).rejects.toMatchObject({ code: 'invalid_patch' });
    await expect(
      proposeSpecPatch(
        owner,
        {
          workflowId: baseSpec.id,
          baseRevisionId: base.id,
          patch: [
            { op: 'replace', path: '/name', value: 'a' },
            { op: 'replace', path: '/description', value: 'b' },
          ],
          rationale: '尝试放宽操作数',
          actor: 'agent',
          limits: { maxOperations: 1 },
        },
        { approvalPolicy: 'policy_allowed', autoApprove: true },
      ),
    ).rejects.toMatchObject({ code: 'invalid_patch' });
    expect(getSpecRevision(owner, base.id)?.spec.id).toBe(baseSpec.id);
  });

  it('validates workflow/spec and parent provenance when registering revisions', () => {
    const { owner } = setupEnv();
    const baseSpec = singleReview();
    expect(() =>
      registerSpecRevision(owner, { workflowId: 'other-workflow', spec: baseSpec }),
    ).toThrowError(SpecPatchError);
    const base = registerSpecRevision(owner, { workflowId: baseSpec.id, spec: baseSpec });
    expect(() =>
      registerSpecRevision(owner, {
        workflowId: baseSpec.id,
        spec: baseSpec,
        revisionId: 'rev_parent0001',
        parentRevisionId: 'rev_missing0001',
      }),
    ).toThrowError(SpecPatchError);
    const child = registerSpecRevision(owner, {
      workflowId: baseSpec.id,
      spec: baseSpec,
      revisionId: 'rev_child00001',
      parentRevisionId: base.id,
    });
    expect(child.parentRevisionId).toBe(base.id);
  });

  it('rejects on explicit deny, non-interactive default and policy auto-approves only when allowed', async () => {
    const { owner } = setupEnv();
    const baseSpec = singleReview();
    const base = registerSpecRevision(owner, { workflowId: baseSpec.id, spec: baseSpec });
    const patch = [{ op: 'replace', path: '/name', value: '补丁后的名字' }];

    // Interactive provider denies.
    const denied = await proposeSpecPatch(
      owner,
      { workflowId: baseSpec.id, baseRevisionId: base.id, patch, rationale: '拒绝测试', actor: 'agent' },
      {
        interactionMode: 'interactive',
        approvalProvider: () => ({ decision: 'deny', reason: '不需要', actor: 'user' }),
      },
    );
    expect(denied).toMatchObject({ ok: false, status: 'rejected', reason: '不需要', actor: 'user' });
    expect(getLatestApprovedSpecRevision(owner, baseSpec.id)?.id).toBe(base.id);
    expect(getSpecRevision(owner, denied.revisionId)?.reason).toBe('不需要');

    // Non-interactive fail-closed denies by default.
    const nonInteractive = await proposeSpecPatch(
      owner,
      {
        workflowId: baseSpec.id,
        baseRevisionId: base.id,
        patch: [{ op: 'replace', path: '/name', value: '非交互名字' }],
        rationale: '非交互测试',
        actor: 'agent',
      },
      { interactionMode: 'non_interactive' },
    );
    expect(nonInteractive).toMatchObject({
      ok: false,
      status: 'rejected',
      reason: 'non_interactive',
      actor: 'system',
    });
    expect(getLatestApprovedSpecRevision(owner, baseSpec.id)?.id).toBe(base.id);

    // Explicit policy alone does not auto-approve without the flag.
    const pending = await proposeSpecPatch(
      owner,
      {
        workflowId: baseSpec.id,
        baseRevisionId: base.id,
        patch: [{ op: 'replace', path: '/name', value: '策略名字' }],
        rationale: '策略测试',
        actor: 'agent',
      },
      { interactionMode: 'interactive', approvalPolicy: 'policy_allowed' },
    );
    expect(pending.status).toBe('proposed');

    // policy_allowed + autoApprove records actor=policy and reason=policy_allowed.
    const auto = await proposeSpecPatch(
      owner,
      {
        workflowId: baseSpec.id,
        baseRevisionId: base.id,
        patch: [{ op: 'replace', path: '/description', value: '自动批准的描述' }],
        rationale: '自动批准测试',
        actor: 'agent',
      },
      { approvalPolicy: 'policy_allowed', autoApprove: true, interactionMode: 'interactive' },
    );
    expect(auto).toMatchObject({
      ok: true,
      status: 'approved',
      actor: 'policy',
      reason: 'policy_allowed',
    });
    expect(getSpecRevision(owner, auto.revisionId)?.decidedBy).toBe('policy');
    expect(getLatestApprovedSpecRevision(owner, baseSpec.id)?.id).toBe(auto.revisionId);
  });

  it('records validation failures as rejected revisions and keeps the old approved revision', async () => {
    const { owner } = setupEnv();
    const baseSpec = singleReview();
    const base = registerSpecRevision(owner, { workflowId: baseSpec.id, spec: baseSpec });
    const rejected = await proposeSpecPatch(
      owner,
      {
        workflowId: baseSpec.id,
        baseRevisionId: base.id,
        patch: [{ op: 'replace', path: '/entry', value: 'missing_node' }],
        rationale: '无效入口',
        actor: 'agent',
      },
      { interactionMode: 'interactive' },
    );
    expect(rejected).toMatchObject({ ok: false, status: 'rejected', actor: 'validation' });
    expect(rejected.reason).toContain('entry');
    expect(getSpecRevision(owner, rejected.revisionId)).toMatchObject({
      status: 'rejected',
      decidedBy: 'validation',
    });
    expect(getLatestApprovedSpecRevision(owner, baseSpec.id)?.id).toBe(base.id);

    // Invalid paths/limits are rejected before any revision row is written.
    await expect(
      proposeSpecPatch(
        owner,
        {
          workflowId: baseSpec.id,
          baseRevisionId: base.id,
          patch: [{ op: 'replace', path: '/id', value: 'hacked' }],
          rationale: '越权修改',
          actor: 'agent',
        },
        { interactionMode: 'interactive' },
      ),
    ).rejects.toThrowError(SpecPatchError);
    expect(listSpecRevisions(owner, baseSpec.id)).toHaveLength(2);
    await expect(
      proposeSpecPatch(
        owner,
        {
          workflowId: baseSpec.id,
          baseRevisionId: 'rev_missing',
          patch: [{ op: 'replace', path: '/name', value: 'x' }],
          rationale: '缺失基础',
          actor: 'agent',
        },
        { interactionMode: 'interactive' },
      ),
    ).rejects.toMatchObject({ code: 'base_revision_not_found' });
  });

  it('rejects at approval time when the stored proposal no longer compiles, keeping the old revision', () => {
    const { owner } = setupEnv();
    const baseSpec = singleReview();
    const base = registerSpecRevision(owner, { workflowId: baseSpec.id, spec: baseSpec });
    const broken = structuredClone(baseSpec) as Record<string, unknown>;
    (broken as { entry: string }).entry = 'missing';
    const now = new Date().toISOString();
    owner
      .prepare(
        `INSERT INTO spec_revisions
          (id, workflow_id, parent_revision_id, spec_json, spec_hash, patch_json, diff, actor, rationale, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?)`,
      )
      .run(
        'rev_broken0001',
        baseSpec.id,
        base.id,
        JSON.stringify(broken),
        computeSpecHash(broken as unknown as WorkflowSpec),
        JSON.stringify([{ op: 'replace', path: '/entry', value: 'missing' }]),
        '[]',
        'agent',
        '损坏提案',
        now,
      );
    const decided = decideSpecPatch(owner, 'rev_broken0001', {
      decision: 'approve',
      actor: 'user',
      reason: '尝试批准',
    });
    expect(decided).toMatchObject({ ok: false, status: 'rejected', actor: 'compile' });
    expect(decided.reason).toContain('编译失败');
    expect(getLatestApprovedSpecRevision(owner, baseSpec.id)?.id).toBe(base.id);
  });

  it('supports the service facade and applies approved revisions only to later runs', async () => {
    const { dir, owner, runsRoot } = setupEnv();
    const baseSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'patch-demo',
      name: '补丁演示',
      roles: [],
      nodes: [
        { id: 'gate', type: 'gate', condition: 'always' },
      ],
      edges: [],
      entry: 'gate',
      limits: { maxNodeExecutions: 3, maxSteps: 5 },
    });
    const service = new SpecPatchService(owner, { interactionMode: 'interactive' });
    const base = service.registerBase({ workflowId: baseSpec.id, spec: baseSpec });
    const proposal = await service.propose(
      {
        workflowId: baseSpec.id,
        baseRevisionId: base.id,
        patch: [{ op: 'replace', path: '/name', value: '补丁演示 v2' }],
        rationale: '改名',
        actor: 'orchestrator',
      },
      { approvalProvider: () => ({ decision: 'approve', reason: '可以', actor: 'user' }) },
    );
    expect(proposal.status).toBe('approved');
    const approvedSpec = service.get(proposal.revisionId)!.spec;
    const core = createFakeCoreRuntime({ llm: new ScriptedChatModel([]), appHome: dir });
    const oldRun = await runWorkflow({
      spec: baseSpec,
      owner,
      core,
      runsRoot,
      runId: 'r-20260407-0001',
    });
    const newRun = await runWorkflow({
      spec: approvedSpec,
      owner,
      core,
      runsRoot,
      runId: 'r-20260407-0002',
      specRevision: proposal.revisionId,
    });
    expect(oldRun.status).toBe('completed');
    expect(newRun.status).toBe('completed');
    const oldSnapshot = JSON.parse(fs.readFileSync(path.join(oldRun.runDir, 'spec.json'), 'utf8')) as {
      name: string;
    };
    const newSnapshot = JSON.parse(fs.readFileSync(path.join(newRun.runDir, 'spec.json'), 'utf8')) as {
      name: string;
    };
    expect(oldSnapshot.name).toBe('补丁演示');
    expect(newSnapshot.name).toBe('补丁演示 v2');
    const newRecord = JSON.parse(fs.readFileSync(path.join(newRun.runDir, 'run.json'), 'utf8')) as {
      specRevision?: string;
      specHash: string;
    };
    expect(newRecord.specRevision).toBe(proposal.revisionId);
    expect(newRecord.specHash).toBe(proposal.revision?.specHash);
    // Supplying a revision id with a mismatching Spec is rejected before running.
    await expect(
      runWorkflow({
        spec: baseSpec,
        owner,
        core,
        runsRoot,
        runId: 'r-20260407-0006',
        specRevision: proposal.revisionId,
      }),
    ).rejects.toMatchObject({ name: 'RunControlError', code: 'hash_mismatch' });
  });
});

describe('M4 sqlite migration v4/v5', () => {
  it('upgrades a v3 database with sessions, spec_revisions.reason and run_locks owner metadata', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-m4-migrate-'));
    tempDirs.push(dir);
    const owner = getSqliteOwner(path.join(dir, 'upgrade.sqlite'));
    owner.raw.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        parent_run_id TEXT,
        status TEXT NOT NULL,
        spec_id TEXT NOT NULL,
        spec_revision TEXT,
        spec_hash TEXT NOT NULL,
        record_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE run_locks (
        run_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        acquired_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL
      );
      CREATE TABLE spec_revisions (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        parent_revision_id TEXT,
        spec_json TEXT NOT NULL,
        spec_hash TEXT NOT NULL,
        patch_json TEXT,
        diff TEXT,
        actor TEXT NOT NULL,
        rationale TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        decided_by TEXT
      );
      CREATE TABLE role_memory_events (
        role TEXT NOT NULL,
        event_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL,
        event_type TEXT NOT NULL,
        scope TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        entry_id TEXT,
        target_id TEXT,
        actor TEXT NOT NULL,
        batch_id TEXT,
        ts TEXT NOT NULL,
        line_no INTEGER NOT NULL,
        event_json TEXT NOT NULL,
        UNIQUE (role, idempotency_key)
      );
    `);
    const insertMigration = owner.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)');
    for (const version of [1, 2, 3]) insertMigration.run(version, '2026-01-01T00:00:00.000Z');
    const result = migrateSqliteSchema(owner);
    expect(result).toMatchObject({
      fromVersion: 3,
      toVersion: CURRENT_SCHEMA_VERSION,
      applied: [4, 5, 6, 7],
    });
    const revisionColumns = (
      owner.prepare('PRAGMA table_info(spec_revisions)').all() as Array<{ name: string }>
    ).map((column) => column.name);
    expect(revisionColumns).toContain('reason');
    const sessionsColumns = (
      owner.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
    ).map((column) => column.name);
    expect(sessionsColumns).toEqual(
      expect.arrayContaining(['id', 'status', 'latest_version', 'settings_json', 'record_json']),
    );
    const lockColumns = (
      owner.prepare('PRAGMA table_info(run_locks)').all() as Array<{ name: string }>
    ).map((column) => column.name);
    expect(lockColumns).toEqual(expect.arrayContaining(['owner_pid', 'owner_host']));
  });
});

describe('M4 spec patches: propose_spec_patch tool integration', () => {
  it('lets an agent call propose_spec_patch, requiring interactive approval and recording events/decisions', async () => {
    const { dir, owner, runsRoot } = setupEnv();
    const baseSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'agent-patch-demo',
      name: 'Agent 补丁演示',
      roles: [
        {
          id: 'patcher',
          prompt: '你是补丁代理，只通过 propose_spec_patch 提交提案。',
          tools: ['propose_spec_patch'],
          permissions: 'auto',
        },
      ],
      state: {
        result: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        {
          id: 'patch_agent',
          type: 'agent',
          role: 'patcher',
          task: '提交 Spec 补丁提案',
          outputs: ['result'],
        },
      ],
      edges: [],
      entry: 'patch_agent',
      limits: { maxNodeExecutions: 3, maxSteps: 5, maxToolRounds: 3 },
    });
    const base = registerSpecRevision(owner, { workflowId: baseSpec.id, spec: baseSpec });
    const patch = [{ op: 'replace', path: '/name', value: 'Agent 补丁演示 v2' }];
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          {
            id: 'p1',
            name: 'propose_spec_patch',
            arguments: {
              baseRevisionId: base.id,
              patch,
              rationale: '代理提议更名',
            },
          },
        ],
      },
      { content: '补丁提案已提交' },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: dir });
    const approvals: UserApprovalRequest[] = [];
    const result = await runWorkflow({
      spec: baseSpec,
      owner,
      core,
      runsRoot,
      runId: 'r-20260407-0003',
      interactionMode: 'interactive',
      approvalProvider: (request) => {
        approvals.push(request);
        return { decision: 'approve', reason: '同意代理提案', actor: 'user' };
      },
    });
    expect(result.status).toBe('completed');
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ kind: 'spec_patch', nodeId: 'patch_agent' });
    const revisions = listSpecRevisions(owner, baseSpec.id);
    expect(revisions).toHaveLength(2);
    const approved = revisions.find((revision) => revision.id !== base.id)!;
    expect(approved).toMatchObject({
      status: 'approved',
      decidedBy: 'user',
      reason: '同意代理提案',
      actor: 'patcher',
      parentRevisionId: base.id,
    });
    expect(approved.spec.name).toBe('Agent 补丁演示 v2');
    const workLog = result.workLogs.find((log) => log.nodeId === 'patch_agent')!;
    expect(
      workLog.decisions.some(
        (decision) => decision.kind === 'spec.patch' && decision.outcome === 'approved',
      ),
    ).toBe(true);
    expect(workLog.toolEvents.some((event) => event.name === 'propose_spec_patch' && event.status === 'ok')).toBe(true);
    const events = owner
      .prepare('SELECT type FROM run_events WHERE run_id = ? ORDER BY seq')
      .all('r-20260407-0003') as Array<{ type: string }>;
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['spec.patch_proposed', 'spec.patch_approved']),
    );
    // The running run keeps its own snapshot.
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(result.runDir, 'spec.json'), 'utf8'),
    ) as { name: string };
    expect(snapshot.name).toBe('Agent 补丁演示');
  });

  it('supports the tool as a deterministic tool node and returns structured errors for bad patches', async () => {
    const { dir, owner, runsRoot } = setupEnv();
    const baseSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'patch-demo',
      name: '补丁演示',
      roles: [],
      nodes: [{ id: 'gate', type: 'gate', condition: 'always' }],
      edges: [],
      entry: 'gate',
      limits: { maxNodeExecutions: 3, maxSteps: 5 },
    });
    const base = registerSpecRevision(owner, { workflowId: baseSpec.id, spec: baseSpec });
    const patch = [{ op: 'replace', path: '/name', value: '补丁演示 v2' }];
    const specWithTool = toolNodeSpec(base.id, patch);
    const core = createFakeCoreRuntime({ llm: new ScriptedChatModel([]), appHome: dir });
    const result = await runWorkflow({
      spec: specWithTool,
      owner,
      core,
      runsRoot,
      runId: 'r-20260407-0004',
      specPatchApprovalPolicy: 'policy_allowed',
      autoApproveSpecPatches: true,
    });
    expect(result.status).toBe('completed');
    const output = result.state.patch_result as {
      ok: boolean;
      status: string;
      revisionId: string;
      diff: string;
    };
    expect(output).toMatchObject({ ok: true, status: 'approved' });
    expect(output.revisionId).toMatch(/^rev_[0-9a-f]{16}$/);
    expect(getSpecRevision(owner, output.revisionId)?.decidedBy).toBe('policy');

    // Bad patch path returns a structured tool error instead of failing the run.
    const badSpec = toolNodeSpec(base.id, [{ op: 'replace', path: '/id', value: 'hacked' }]);
    const badResult = await runWorkflow({
      spec: badSpec,
      owner,
      core,
      runsRoot,
      runId: 'r-20260407-0005',
      specPatchApprovalPolicy: 'policy_allowed',
      autoApproveSpecPatches: true,
    });
    expect(badResult.status).toBe('completed');
    const badOutput = badResult.state.patch_result as { ok: boolean; status: string; code: string };
    expect(badOutput).toMatchObject({ ok: false, status: 'error', code: 'invalid_patch' });
  });
});

describe('M4 spec patches: strict JSON values and decision races', () => {
  it('rejects non-JSON patch values including NaN, Infinity, undefined, functions and class instances', () => {
    const limits = {
      maxOperations: 10,
      maxPatchBytes: 4096,
      maxPathLength: 256,
      maxPathDepth: 8,
    };
    const invalidValues: unknown[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      undefined,
      () => 1,
      Symbol('s'),
      BigInt(1),
      { nested: undefined },
      { nested: Number.NaN },
      [1, undefined],
      new Date(),
    ];
    for (const value of invalidValues) {
      expect(
        () => validateJsonPatchOperations([{ op: 'add', path: '/x', value }], limits),
        JSON.stringify(String(value)),
      ).toThrowError(JsonPatchError);
    }
    expect(
      validateJsonPatchOperations([{ op: 'add', path: '/x', value: { ok: [1, true, null, 's'] } }], limits),
    ).toHaveLength(1);
  });

  it('rejects approval when stored specHash no longer matches and handles concurrent decision races', async () => {
    const { owner } = setupEnv();
    const baseSpec = singleReview();
    const base = registerSpecRevision(owner, { workflowId: baseSpec.id, spec: baseSpec });

    const pending = await proposeSpecPatch(
      owner,
      {
        workflowId: baseSpec.id,
        baseRevisionId: base.id,
        patch: [{ op: 'replace', path: '/name', value: '哈希校验' }],
        rationale: '校验哈希',
        actor: 'agent',
      },
      { interactionMode: 'interactive' },
    );
    expect(pending.status).toBe('proposed');
    owner
      .prepare('UPDATE spec_revisions SET spec_hash = ? WHERE id = ?')
      .run('sha256:not-matching', pending.revisionId);
    const rejected = decideSpecPatch(owner, pending.revisionId, {
      decision: 'approve',
      actor: 'user',
    });
    expect(rejected).toMatchObject({ ok: false, status: 'rejected' });
    expect(rejected.reason).toContain('specHash 不一致');
    expect(getLatestApprovedSpecRevision(owner, baseSpec.id)?.id).toBe(base.id);

    // Simulate another decider winning between read and conditional UPDATE.
    const racyPending = await proposeSpecPatch(
      owner,
      {
        workflowId: baseSpec.id,
        baseRevisionId: base.id,
        patch: [{ op: 'replace', path: '/name', value: '并发决定' }],
        rationale: '并发决定',
        actor: 'agent',
      },
      { interactionMode: 'interactive' },
    );
    expect(racyPending.status).toBe('proposed');
    const events: Array<{ type: string }> = [];
    const originalPrepare = owner.prepare.bind(owner);
    const prototype = Object.getPrototypeOf(owner) as { prepare: (sql: string) => unknown };
    let raced = false;
    const spy = vi.spyOn(prototype, 'prepare').mockImplementation(function (
      this: unknown,
      sql: string,
    ) {
      const statement = originalPrepare(sql) as {
        run: (...args: unknown[]) => { changes: number };
      };
      if (
        !raced &&
        sql.includes('UPDATE spec_revisions') &&
        sql.includes("WHERE id = ? AND status = 'proposed'")
      ) {
        return {
          ...statement,
          run: (...args: unknown[]) => {
            raced = true;
            originalPrepare(
              "UPDATE spec_revisions SET status = 'approved', decided_by = ?, decided_at = ? WHERE id = ?",
            ).run('other-decider', new Date().toISOString(), args[4]);
            return statement.run(...args);
          },
        };
      }
      return statement;
    });
    let result;
    try {
      result = decideSpecPatch(
        owner,
        racyPending.revisionId,
        { decision: 'approve', actor: 'user' },
        {
          emitEvent: (type) => {
            events.push({ type });
          },
        },
      );
    } finally {
      spy.mockRestore();
    }
    expect(result).toMatchObject({
      ok: true,
      status: 'approved',
      alreadyDecided: true,
      actor: 'other-decider',
    });
    expect(events).toHaveLength(0);
  });
});
