import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalService,
  SharedBudgetLedger,
  ScriptedChatModel,
  closeAllSqliteOwners,
  computeSpecHash,
  createFakeCoreRuntime,
  executePlan,
  getBuiltinTemplate,
  getSqliteOwner,
  listPlanRecords,
  materializePlanSpec,
  migrateSqliteSchema,
  parseWorkflowSpec,
  runWorkflow,
  validateOrchestratorPlan,
  type CoreRuntimePort,
  type PlanExecutionHost,
  type UserApprovalRequest,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-plans-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
  migrateSqliteSchema(owner);
  return { dir, owner, runsRoot: path.join(dir, 'runs') };
}

const parentSpec = () => parseWorkflowSpec(getBuiltinTemplate('chat-session'));

describe('M2 dynamic plans: validation and materialization', () => {
  it('validates plan Zod schema, whitelist, steps, cycles and budget ceilings', () => {
    const spec = parentSpec();
    expect(validateOrchestratorPlan({ kind: 'ask', reply: 'hi' }, spec).ok).toBe(true);
    expect(validateOrchestratorPlan({ kind: 'finish', reply: 'bye' }, spec).ok).toBe(true);
    expect(
      validateOrchestratorPlan(
        { kind: 'run_template', template: 'single-review', rationale: '单次审查' },
        spec,
      ).ok,
    ).toBe(true);
    const badTemplate = validateOrchestratorPlan(
      { kind: 'run_template', template: 'custom', rationale: '不在白名单' },
      spec,
    );
    expect(badTemplate.ok).toBe(false);
    expect(badTemplate.errors.join(' ')).toContain('allowedTemplates');
    const badZod = validateOrchestratorPlan({ kind: 'run_template', template: 'single-review' }, spec);
    expect(badZod.ok).toBe(false);
    expect(badZod.errors.join(' ')).toContain('rationale');

    const allowedRef = spec.orchestration!.allowedNodes[0]!;
    const validNodes = validateOrchestratorPlan(
      {
        kind: 'run_nodes',
        nodes: [allowedRef],
        edges: [],
        rationale: '复用允许节点',
      },
      spec,
    );
    expect(validNodes.ok).toBe(true);
    const unknownRef = validateOrchestratorPlan(
      {
        kind: 'run_nodes',
        nodes: [{ ref: 'review-fix-loop:encode', type: 'agent', role: 'encoder' }],
        edges: [],
        rationale: 'x',
      },
      spec,
    );
    expect(unknownRef.ok).toBe(false);
    expect(unknownRef.errors.join(' ')).toContain('allowedNodes');
    const badType = validateOrchestratorPlan(
      {
        kind: 'run_nodes',
        nodes: [{ ...allowedRef, type: 'tool' }],
        edges: [],
        rationale: 'x',
      },
      spec,
    );
    expect(badType.ok).toBe(false);
    const cycle = validateOrchestratorPlan(
      {
        kind: 'run_nodes',
        nodes: [
          { ref: allowedRef.ref, id: 'n1', type: allowedRef.type, role: allowedRef.role },
          { ref: allowedRef.ref, id: 'n2', type: allowedRef.type, role: allowedRef.role },
        ],
        edges: [
          { from: 'n1', to: 'n2' },
          { from: 'n2', to: 'n1' },
        ],
        rationale: 'x',
      },
      spec,
    );
    expect(cycle.ok).toBe(false);
    expect(cycle.errors.join(' ')).toContain('循环');
    const tooManySteps = validateOrchestratorPlan(
      {
        kind: 'run_nodes',
        nodes: Array.from({ length: 9 }, (_, index) => ({
          ref: allowedRef.ref,
          id: `n${index}`,
          type: allowedRef.type,
          role: allowedRef.role,
        })),
        edges: [],
        rationale: 'x',
      },
      spec,
    );
    expect(tooManySteps.ok).toBe(false);
    expect(tooManySteps.errors.join(' ')).toContain('maxSteps');
    const overBudget = validateOrchestratorPlan(
      {
        kind: 'run_nodes',
        nodes: [allowedRef],
        edges: [],
        budget: { maxTokens: 40001 },
        rationale: 'x',
      },
      spec,
    );
    expect(overBudget.ok).toBe(false);
    expect(overBudget.errors.join(' ')).toContain('maxPlanBudget');
    const noOrchestration = parseWorkflowSpec({
      specVersion: 1,
      id: 'no-orch',
      name: '无白名单',
      roles: [],
      nodes: [{ id: 'g', type: 'gate', condition: 'always' }],
      edges: [],
      entry: 'g',
      limits: {},
    });
    expect(validateOrchestratorPlan({ kind: 'ask', reply: 'x' }, noOrchestration).ok).toBe(false);
  });

  it('materializes immutable child specs with independent specHash and parent provenance', () => {
    const parent = parentSpec();
    const parentHash = computeSpecHash(parent);
    const plan = {
      kind: 'run_template' as const,
      template: 'single-review',
      params: {
        requirement: '只检查这段需求',
        maxIterations: 2,
        roundsMode: 'exact' as const,
        severeOnly: true,
      },
      rationale: '单次审查',
    };
    const materialized = materializePlanSpec({
      parentSpec: parent,
      parentSpecHash: parentHash,
      parentRunId: 'r-20260101-aaaa',
      plan,
      planRecordId: 'pl_test01',
      depth: 1,
    });
    expect(materialized.spec.id).toBe('chat-session-plan-pl_test01');
    expect(materialized.specHash).toBe(computeSpecHash(materialized.spec));
    expect(materialized.specHash).not.toBe(parentHash);
    expect(materialized.mermaid).toContain('flowchart TD');
    expect(materialized.mermaid).toContain(materialized.specHash);
    expect(materialized.spec.state?.requirement?.initial).toBe('只检查这段需求');
    expect(materialized.spec.state?.maxIterations?.initial).toBe(2);
    expect(materialized.spec.state?.roundsMode?.initial).toBe('exact');
    expect(materialized.spec.state?.severeOnly?.initial).toBe(true);
    expect(materialized.provenance).toEqual({
      parentRunId: 'r-20260101-aaaa',
      parentSpecHash: parentHash,
      planRecordId: 'pl_test01',
      depth: 1,
    });
    expect(materialized.spec.metadata).toMatchObject({
      parentRunId: 'r-20260101-aaaa',
      parentSpecHash: parentHash,
      planRecordId: 'pl_test01',
      depth: 1,
    });
    // parent snapshot untouched
    expect(parent.id).toBe('chat-session');
    expect(parent.state?.requirement?.initial).toBe('');

    const allowedRef = parent.orchestration!.allowedNodes[0]!;
    const nodesPlan = {
      kind: 'run_nodes' as const,
      nodes: [{ ...allowedRef, id: 'plan_review' }],
      edges: [],
      rationale: '只跑白名单审查节点',
    };
    const nodesMaterialized = materializePlanSpec({
      parentSpec: parent,
      parentSpecHash: parentHash,
      parentRunId: 'r-20260101-aaaa',
      plan: nodesPlan,
      planRecordId: 'pl_test02',
      depth: 1,
    });
    expect(nodesMaterialized.spec.nodes.map((node) => node.id)).toEqual(['plan_review']);
    expect(nodesMaterialized.spec.entry).toBe('plan_review');
    expect(nodesMaterialized.spec.state?.review_result?.type).toBe('findings');
    expect(nodesMaterialized.spec.state?.requirement?.type).toBe('string');
    expect(nodesMaterialized.spec.state?.code_v1?.type).toBe('ref');
    expect(nodesMaterialized.spec.metadata).toMatchObject({
      parentRunId: 'r-20260101-aaaa',
      parentSpecHash: parentHash,
      planRecordId: 'pl_test02',
      depth: 1,
    });
    expect(() =>
      materializePlanSpec({
        parentSpec: parent,
        parentSpecHash: parentHash,
        parentRunId: 'r-20260101-aaaa',
        plan: {
          kind: 'run_nodes',
          nodes: [{ ref: 'unknown:node', type: 'agent', role: 'reviewer' }],
          edges: [],
          rationale: 'x',
        },
        planRecordId: 'pl_test03',
        depth: 1,
      }),
    ).toThrow(/不可解析/);
  });
});

function planHost(
  env: ReturnType<typeof setupEnv>,
  overrides: Partial<PlanExecutionHost> = {},
): {
  host: PlanExecutionHost;
  events: Array<{ type: string; data?: unknown }>;
  childRequests: unknown[];
  approvals: ApprovalService;
  providerCalls: Array<{ kind: string; prompt?: string }>;
} {
  const events: Array<{ type: string; data?: unknown }> = [];
  const childRequests: unknown[] = [];
  const providerCalls: Array<{ kind: string; prompt?: string }> = [];
  const approvals = new ApprovalService(env.owner);
  const budget = new SharedBudgetLedger(env.owner, 'r-20260101-bbbb', { maxTokens: 100_000 });
  const host: PlanExecutionHost = {
    owner: env.owner,
    runId: 'r-20260101-bbbb',
    runsRoot: env.runsRoot,
    nodeId: 'orchestrator',
    parentSpec: parentSpec(),
    parentSpecHash: computeSpecHash(parentSpec()),
    depth: 0,
    executionNo: 1,
    attemptNo: 1,
    budget,
    approvalPolicy: 'explicit',
    interactionMode: 'interactive',
    approvals,
    approvalProvider: (request) => {
      providerCalls.push({ kind: request.kind, ...(request.prompt !== undefined ? { prompt: request.prompt } : {}) });
      return { decision: 'approve', reason: 'ok', actor: 'user' };
    },
    emitEvent: (type, data) => {
      events.push({ type, ...(data !== undefined ? { data } : {}) });
    },
    executeChildRun: async (request) => {
      childRequests.push(request);
      return {
        runId: 'r-20260101-cccc',
        status: 'completed',
        state: {},
        specHash: computeSpecHash(request.spec),
      };
    },
    ...overrides,
  };
  return { host, events, childRequests, approvals, providerCalls };
}

describe('M2 dynamic plans: approval policy and bounded child runs', () => {
  const runTemplatePlan = {
    kind: 'run_template' as const,
    template: 'single-review',
    rationale: '执行单次审查',
  };

  it('executes ask/finish plans without approval or child runs', async () => {
    const env = setupEnv();
    const { host, childRequests, providerCalls, events } = planHost(env);
    const ask = await executePlan(host, { kind: 'ask', reply: '请补充需求' });
    expect(ask).toMatchObject({ ok: true, status: 'executed', planKind: 'ask', reply: '请补充需求' });
    expect(childRequests).toHaveLength(0);
    expect(providerCalls).toHaveLength(0);
    expect(events.map((event) => event.type)).toEqual(['plan.proposed', 'plan.recorded']);
    const finish = await executePlan(host, { kind: 'finish', reply: '完成' });
    expect(finish).toMatchObject({ ok: true, planKind: 'finish', reply: '完成' });
  });

  it('defaults to explicit user approval and records rejected/approved decisions', async () => {
    const env = setupEnv();
    const approved = planHost(env);
    const approvedResult = await executePlan(approved.host, runTemplatePlan);
    expect(approvedResult).toMatchObject({ ok: true, status: 'executed', planKind: 'run_template' });
    expect(approved.providerCalls).toHaveLength(1);
    expect(approved.providerCalls[0]?.kind).toBe('plan');
    expect(approved.childRequests).toHaveLength(1);
    const childDir = path.join(env.runsRoot, 'r-20260101-cccc');
    fs.mkdirSync(childDir, { recursive: true });
    fs.writeFileSync(
      path.join(childDir, 'run.json'),
      JSON.stringify({
        recordVersion: 1,
        id: 'r-20260101-cccc',
        kind: 'plan',
        status: 'completed',
        specId: 'plan-child',
        specHash: approvedResult.specHash,
        startedAt: '2026-01-01T00:00:00.000Z',
        finishedAt: '2026-01-01T00:00:01.000Z',
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(childDir, 'state.json'),
      JSON.stringify({
        snapshotVersion: 1,
        ts: '2026-01-01T00:00:00.000Z',
        specHash: approvedResult.specHash,
        state: { review_result: { findings: [], summary: '回放子状态' } },
      }),
      'utf8',
    );
    const replayResult = await executePlan(approved.host, runTemplatePlan);
    expect(replayResult).toMatchObject({ ok: true, status: 'executed', planRecordId: approvedResult.planRecordId });
    expect(replayResult.childResult?.state).toEqual({
      review_result: { findings: [], summary: '回放子状态' },
    });
    expect(approved.providerCalls).toHaveLength(1);
    expect(approved.childRequests).toHaveLength(1);
    expect(listPlanRecords(env.owner, 'r-20260101-bbbb')).toHaveLength(1);
    const approvedRecord = listPlanRecords(env.owner, 'r-20260101-bbbb')[0]!;
    expect(approvedRecord.status).toBe('executed');
    expect(approvedRecord.childRunId).toBe('r-20260101-cccc');
    expect(approvedRecord.specHash).toBeTruthy();
    expect(approvedRecord.spec?.id).toBe(`chat-session-plan-${approvedRecord.id}`);
    expect(approvedRecord.decision).toMatchObject({ decision: 'approve', reason: 'ok', actor: 'user' });
    expect(approved.events.map((event) => event.type)).toEqual([
      'plan.proposed',
      'approval.requested',
      'approval.resolved',
      'plan.recorded',
    ]);
    const recordedData = approved.events[3]?.data as { mermaid?: string; parentSpecHash?: string; depth?: number };
    expect(recordedData.mermaid).toContain('flowchart TD');
    expect(recordedData.parentSpecHash).toMatch(/^sha256:/);
    expect(recordedData.depth).toBe(1);

    const deniedEnv = setupEnv();
    const denied = planHost(deniedEnv, {
      approvalProvider: () => ({ decision: 'deny', reason: '太复杂', actor: 'user' }),
    });
    const deniedResult = await executePlan(denied.host, runTemplatePlan);
    expect(deniedResult).toMatchObject({ ok: false, status: 'rejected', reason: '太复杂' });
    expect(deniedResult.reply).toContain('太复杂');
    expect(denied.childRequests).toHaveLength(0);
    expect(listPlanRecords(deniedEnv.owner, 'r-20260101-bbbb')[0]?.status).toBe('rejected');
    expect(denied.events.map((event) => event.type)).toEqual([
      'plan.proposed',
      'approval.requested',
      'approval.resolved',
      'plan.rejected',
    ]);
  });

  it('fails closed for non-interactive explicit approval and auto-approves only under policy_allowed + flag', async () => {
    const env = setupEnv();
    const nonInteractive = planHost(env, { interactionMode: 'non_interactive' });
    const rejected = await executePlan(nonInteractive.host, runTemplatePlan);
    expect(rejected).toMatchObject({ ok: false, status: 'rejected', reason: 'non_interactive' });
    expect(nonInteractive.providerCalls).toHaveLength(0);
    expect(nonInteractive.childRequests).toHaveLength(0);

    const autoEnv = setupEnv();
    const auto = planHost(autoEnv, { approvalPolicy: 'policy_allowed', autoApprovePlans: true });
    const autoResult = await executePlan(auto.host, runTemplatePlan);
    expect(autoResult).toMatchObject({ ok: true, status: 'executed' });
    expect(auto.providerCalls).toHaveLength(0);
    expect(auto.childRequests).toHaveLength(1);
    const row = listPlanRecords(autoEnv.owner, 'r-20260101-bbbb')[0]!;
    expect(row.decision).toMatchObject({ decision: 'approve', reason: 'policy_allowed', actor: 'policy' });

    const policyNoFlagEnv = setupEnv();
    const policyNoFlag = planHost(policyNoFlagEnv, { approvalPolicy: 'policy_allowed' });
    const result = await executePlan(policyNoFlag.host, runTemplatePlan);
    expect(result.ok).toBe(true);
    expect(policyNoFlag.providerCalls).toHaveLength(1);
  });

  it('records whitelist, depth and budget rejections without side effects', async () => {
    const env = setupEnv();
    const whitelist = planHost(env);
    const bad = await executePlan(whitelist.host, {
      kind: 'run_template',
      template: 'custom',
      rationale: '越权模板',
    });
    expect(bad).toMatchObject({ ok: false, status: 'rejected' });
    expect(bad.reason).toContain('allowedTemplates');
    expect(whitelist.childRequests).toHaveLength(0);
    expect(whitelist.providerCalls).toHaveLength(0);
    expect(whitelist.events.map((event) => event.type)).toEqual(['plan.proposed', 'plan.rejected']);

    const depthEnv = setupEnv();
    const deep = planHost(depthEnv, { depth: 2 });
    const depthRejected = await executePlan(deep.host, runTemplatePlan);
    expect(depthRejected).toMatchObject({ ok: false, status: 'rejected' });
    expect(depthRejected.reason).toContain('maxDepth');
    expect(deep.childRequests).toHaveLength(0);

    const budgetEnv = setupEnv();
    const budgetHost = planHost(budgetEnv, {
      budget: new SharedBudgetLedger(budgetEnv.owner, 'r-20260101-bbbb', { maxTokens: 100 }),
    });
    const budgetRejected = await executePlan(budgetHost.host, runTemplatePlan);
    expect(budgetRejected).toMatchObject({ ok: false, status: 'rejected' });
    expect(budgetRejected.reason).toContain('预算');
    expect(budgetHost.childRequests).toHaveLength(0);
  });

  it('records failed child statuses and enforces orchestrator maxPlanSteps', async () => {
    const env = setupEnv();
    const failing = planHost(env, {
      executeChildRun: async () => ({
        runId: 'r-20260101-f001',
        status: 'budget_exhausted',
        state: {},
        specHash: 'sha256:child',
        error: { code: 'budget_exhausted', message: '子预算耗尽' },
      }),
    });
    const result = await executePlan(failing.host, runTemplatePlan);
    expect(result).toMatchObject({ ok: false, status: 'failed', childRunId: 'r-20260101-f001' });
    expect(result.reason).toContain('子预算耗尽');
    const record = listPlanRecords(env.owner, 'r-20260101-bbbb')[0]!;
    expect(record.status).toBe('failed');
    expect(record.childRunId).toBe('r-20260101-f001');

    const stepsEnv = setupEnv();
    const allowedRef = parentSpec().orchestration!.allowedNodes[0]!;
    const limited = planHost(stepsEnv, { maxPlanSteps: 1 });
    const rejected = await executePlan(limited.host, {
      kind: 'run_nodes',
      nodes: [
        { ...allowedRef, id: 'n1' },
        { ...allowedRef, id: 'n2' },
      ],
      edges: [],
      rationale: '超过节点级 maxPlanSteps',
    });
    expect(rejected).toMatchObject({ ok: false, status: 'rejected' });
    expect(rejected.reason).toContain('maxSteps=1');
    expect(limited.childRequests).toHaveLength(0);
    expect(limited.providerCalls).toHaveLength(0);
  });

  it('materializes run_nodes plans and passes a capped budget to the child run', async () => {
    const env = setupEnv();
    const allowedRef = parentSpec().orchestration!.allowedNodes[0]!;
    const captured: { budget?: unknown; depth?: number; specHash?: string } = {};
    const hostEnv = planHost(env, {
      executeChildRun: async (request) => {
        captured.depth = request.depth;
        const snap = request.budget.snapshot();
        captured.budget = snap;
        captured.specHash = computeSpecHash(request.spec);
        return { runId: 'r-20260101-dddd', status: 'completed', state: {}, specHash: captured.specHash };
      },
    });
    const result = await executePlan(hostEnv.host, {
      kind: 'run_nodes',
      nodes: [{ ...allowedRef, id: 'plan_review' }],
      edges: [],
      budget: { maxTokens: 500, maxNodeExecutions: 1 },
      rationale: '受限节点计划',
    });
    expect(result).toMatchObject({ ok: true, status: 'executed', childRunId: 'r-20260101-dddd' });
    expect(captured.depth).toBe(1);
    expect(captured.budget).toMatchObject({ maxTokens: 500, maxNodeExecutions: 1 });
    const record = listPlanRecords(env.owner, 'r-20260101-bbbb')[0]!;
    expect(record.spec?.nodes.map((node) => node.id)).toEqual(['plan_review']);
  });
});

describe('M2 dynamic plans: orchestrator plan node end-to-end', () => {
  function planParentSpec() {
    const base = structuredClone(getBuiltinTemplate('chat-session'));
    return parseWorkflowSpec({
      ...base,
      id: 'plan-parent',
      name: '计划父工作流',
      nodes: [
        {
          id: 'orchestrator',
          type: 'orchestrator',
          role: 'orchestrator',
          task: '生成受限编排计划',
          inputs: ['user_message'],
          outputs: ['orchestrator_route'],
          config: { mode: 'plan', planContract: 'OrchestratorPlan' },
        },
      ],
      edges: [],
      entry: 'orchestrator',
    });
  }

  function fence(value: unknown): string {
    return `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
  }

  it('executes an approved run_template plan as an immutable child run', async () => {
    const { dir, owner, runsRoot } = setupEnv();
    const model = new ScriptedChatModel([
      {
        content: fence({
          kind: 'run_template',
          template: 'single-review',
          params: { requirement: '内联需求：检查这段说明' },
          rationale: '用户要求单次审查',
        }),
      },
      {
        toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/a.ts' } }],
      },
      {
        content: fence({ findings: [], summary: '已检查内联需求，未发现问题' }),
      },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: dir });
    const requests: UserApprovalRequest[] = [];
    const parentSpec = planParentSpec();
    const result = await runWorkflow({
      spec: parentSpec,
      input: { user_message: '帮我审查一下' },
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-eeee',
      interactionMode: 'interactive',
      approvalProvider: (request) => {
        requests.push(request);
        return { decision: 'approve', reason: '同意计划', actor: 'user' };
      },
      toolOverrides: { read_file: async () => ({ ok: true, content: 'const a = 1;' }) },
    });
    expect(result.status).toBe('completed');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ kind: 'plan', nodeId: 'orchestrator' });
    const output = result.state.orchestrator_route as {
      kind: string;
      status: string;
      planRecordId: string;
      childRunId: string;
      specHash: string;
    };
    expect(output).toMatchObject({ kind: 'run_template', status: 'executed' });
    expect(output.specHash).toBeTruthy();
    expect(output.specHash).not.toBe(computeSpecHash(parentSpec));
    const records = listPlanRecords(owner, 'r-20260101-eeee');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ status: 'executed', kind: 'run_template', childRunId: output.childRunId });
    expect(records[0]?.parentSpecHash).toBe(computeSpecHash(parentSpec));
    expect(records[0]?.depth).toBe(1);
    const childRow = owner
      .prepare("SELECT id, status, parent_run_id, spec_hash FROM runs WHERE id = ?")
      .get(output.childRunId) as { id: string; status: string; parent_run_id: string; spec_hash: string };
    expect(childRow).toMatchObject({ status: 'completed', parent_run_id: 'r-20260101-eeee' });
    expect(childRow.spec_hash).toBe(output.specHash);
    const childSpec = JSON.parse(
      fs.readFileSync(path.join(runsRoot, output.childRunId, 'spec.json'), 'utf8'),
    ) as { id: string; state?: { requirement?: { initial?: string } } };
    expect(childSpec.id).toBe(`plan-parent-plan-${output.planRecordId}`);
    expect(childSpec.state?.requirement?.initial).toBe('内联需求：检查这段说明');
    const childRunRecord = JSON.parse(
      fs.readFileSync(path.join(runsRoot, output.childRunId, 'run.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(childRunRecord).toMatchObject({
      parentRunId: 'r-20260101-eeee',
      parentSpecHash: computeSpecHash(parentSpec),
      planRecordId: output.planRecordId,
      depth: 1,
    });
    expect(model.callCount).toBe(3);
    expect((result.state.usage as { calls: number }).calls).toBeGreaterThanOrEqual(3);
    const events = owner
      .prepare('SELECT type, data_json FROM run_events WHERE run_id = ? ORDER BY seq')
      .all('r-20260101-eeee') as Array<{ type: string; data_json: string }>;
    const types = events.map((event) => event.type);
    expect(types).toContain('plan.proposed');
    expect(types).toContain('plan.recorded');
    const recorded = events.find((event) => event.type === 'plan.recorded')!;
    expect(JSON.parse(recorded.data_json).mermaid).toContain('flowchart TD');
    const approvals = new ApprovalService(owner).listByRun('r-20260101-eeee');
    expect(approvals.some((row) => row.kind === 'plan' && row.status === 'approved')).toBe(true);
  });

  it('rejects a non-whitelisted plan and records plan.rejected without retrying', async () => {
    const { dir, owner, runsRoot } = setupEnv();
    const model = new ScriptedChatModel([
      {
        content: fence({
          kind: 'run_template',
          template: 'custom',
          rationale: '使用未授权模板',
        }),
      },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec: planParentSpec(),
      input: { user_message: '随便操作' },
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-ffff',
    });
    expect(result.status).toBe('completed');
    expect(model.callCount).toBe(1);
    const output = result.state.orchestrator_route as { status: string; reason: string; reply: string };
    expect(output.status).toBe('rejected');
    expect(output.reason).toContain('allowedTemplates');
    expect(output.reply).toContain('计划被拒绝');
    const records = listPlanRecords(owner, 'r-20260101-ffff');
    expect(records[0]?.status).toBe('rejected');
    const runCount = owner.prepare('SELECT COUNT(*) AS count FROM runs').get() as { count: number };
    expect(runCount.count).toBe(1);
    const events = owner
      .prepare('SELECT type FROM run_events WHERE run_id = ? ORDER BY seq')
      .all('r-20260101-ffff') as Array<{ type: string }>;
    expect(events.map((event) => event.type)).toContain('plan.rejected');
  });

  it('counts invalid orchestrator output as a failed attempt and retries once', async () => {
    const { dir, owner, runsRoot } = setupEnv();
    const model = new ScriptedChatModel([
      { content: '不是合法 JSON 围栏' },
      { content: fence({ kind: 'ask', reply: '请直接描述你的需求' }) },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec: planParentSpec(),
      input: { user_message: '你好' },
      owner,
      core,
      runsRoot,
      runId: 'r-20260404-0001',
    });
    expect(result.status).toBe('completed');
    expect(model.callCount).toBe(2);
    const logs = result.workLogs.filter((log) => log.nodeId === 'orchestrator');
    expect(logs.map((log) => log.outcome).sort()).toEqual(['abandoned', 'completed']);
    expect(logs.find((log) => log.outcome === 'abandoned')?.error?.category).toBe('contract');
    expect(result.state.orchestrator_route).toMatchObject({
      kind: 'ask',
      status: 'executed',
      reply: '请直接描述你的需求',
    });
  });
  it('propagates a failed plan child run to the parent run and marks the plan failed', async () => {
    const { dir, owner, runsRoot } = setupEnv();
    const model = new ScriptedChatModel([
      {
        content: fence({
          kind: 'run_template',
          template: 'single-review',
          params: { requirement: '内联需求：会失败' },
          rationale: '测试子 run 失败',
        }),
      },
      { content: 'invalid-1' },
      { content: 'invalid-2' },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec: planParentSpec(),
      input: { user_message: '运行计划' },
      owner,
      core,
      runsRoot,
      runId: 'r-20260404-0002',
      interactionMode: 'interactive',
      approvalProvider: () => ({ decision: 'approve', reason: 'ok', actor: 'user' }),
    });
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('contract_violation');
    const records = listPlanRecords(owner, 'r-20260404-0002');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ status: 'failed' });
    const childRow = owner
      .prepare('SELECT id, status FROM runs WHERE parent_run_id = ?')
      .get('r-20260404-0002') as { id: string; status: string } | undefined;
    expect(childRow?.status).toBe('failed');
    expect(records[0]?.childRunId).toBe(childRow?.id);
  });

});

function writeChildRunArtifacts(
  runsRoot: string,
  runId: string,
  specHash: string,
  status: string,
  state: Record<string, unknown>,
  error?: { code: string; message: string; retryable?: boolean },
): void {
  const dir = path.join(runsRoot, runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      recordVersion: 1,
      id: runId,
      kind: 'plan',
      status,
      specId: 'plan-child',
      specHash,
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:01.000Z',
      ...(error !== undefined ? { error } : {}),
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'state.json'),
    JSON.stringify({ snapshotVersion: 1, ts: '2026-01-01T00:00:00.000Z', specHash, state }),
    'utf8',
  );
}

describe('M2 dynamic plans: memory/contract inheritance and replay hardening', () => {
  const runTemplatePlan = {
    kind: 'run_template' as const,
    template: 'single-review',
    rationale: '执行单次审查',
  };

  it('inherits the parent memory policy into both plan child kinds', () => {
    const base = structuredClone(getBuiltinTemplate('chat-session')) as ReturnType<typeof parentSpec>;
    base.memory = { enabled: false, read: 'none', write: 'none' };
    const parent = parseWorkflowSpec(base);
    const parentHash = computeSpecHash(parent);
    const restricted = materializePlanSpec({
      parentSpec: parent,
      parentSpecHash: parentHash,
      parentRunId: 'r-20260101-aaaa',
      plan: { kind: 'run_template', template: 'single-review', rationale: '模板计划' },
      planRecordId: 'pl_mem01',
      depth: 1,
    });
    expect(restricted.spec.memory).toMatchObject({
      enabled: false,
      read: 'none',
      write: 'none',
    });
    const allowedRef = parent.orchestration!.allowedNodes[0]!;
    const nodesPlan = materializePlanSpec({
      parentSpec: parent,
      parentSpecHash: parentHash,
      parentRunId: 'r-20260101-aaaa',
      plan: {
        kind: 'run_nodes',
        nodes: [{ ...allowedRef, id: 'only_review' }],
        edges: [],
        rationale: '节点计划',
      },
      planRecordId: 'pl_mem02',
      depth: 1,
    });
    expect(nodesPlan.spec.memory).toMatchObject({
      enabled: false,
      read: 'none',
      write: 'none',
    });

    const writeOff = structuredClone(getBuiltinTemplate('chat-session')) as ReturnType<typeof parentSpec>;
    writeOff.memory = { enabled: true, read: 'role', write: 'none' };
    const writeOffParent = parseWorkflowSpec(writeOff);
    const fromTemplate = materializePlanSpec({
      parentSpec: writeOffParent,
      parentSpecHash: computeSpecHash(writeOffParent),
      parentRunId: 'r-20260101-aaaa',
      plan: { kind: 'run_template', template: 'review-fix-loop', rationale: '模板计划' },
      planRecordId: 'pl_mem03',
      depth: 1,
    });
    expect(fromTemplate.spec.memory).toMatchObject({ write: 'none' });
  });

  it('merges referenced template contracts for run_nodes and rejects conflicting definitions', () => {
    const templateSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'contract-tpl',
      name: '契约模板',
      roles: [{ id: 'worker', prompt: '工作', tools: [] }],
      state: {
        out: { reducer: { kind: 'replace' }, type: 'json', initial: null },
      },
      contracts: {
        custom_out: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
        },
      },
      nodes: [
        {
          id: 'work',
          type: 'agent',
          role: 'worker',
          task: '产出',
          outputs: ['out'],
          contract: 'custom_out',
        },
      ],
      edges: [],
      entry: 'work',
      limits: { maxNodeExecutions: 3 },
    });
    const base = structuredClone(getBuiltinTemplate('chat-session')) as Record<string, unknown>;
    const orchestration = {
      allowedTemplates: ['contract-tpl'],
      allowedNodeTypes: ['agent'],
      allowedNodes: [{ ref: 'contract-tpl:work', type: 'agent', role: 'worker' }],
      maxSteps: 4,
      maxDepth: 2,
      maxPlanBudget: {},
    };
    const parent = parseWorkflowSpec(
      {
        ...base,
        id: 'contract-parent',
        roles: [
          ...(base.roles as Array<Record<string, unknown>>),
          { id: 'worker', prompt: '工作', tools: [] },
        ],
        orchestration,
      },
      { knownTemplates: { 'contract-tpl': templateSpec } },
    );
    const resolved = materializePlanSpec({
      parentSpec: parent,
      parentSpecHash: computeSpecHash(parent),
      parentRunId: 'r-20260101-bbbb',
      plan: {
        kind: 'run_nodes',
        nodes: [{ ref: 'contract-tpl:work', id: 'work', type: 'agent', role: 'worker' }],
        edges: [],
        rationale: '自定义契约节点',
      },
      planRecordId: 'pl_contract01',
      depth: 1,
      knownTemplates: { 'contract-tpl': templateSpec },
      resolveTemplate: (id) => (id === 'contract-tpl' ? templateSpec : getBuiltinTemplate(id)),
    });
    expect(resolved.spec.contracts?.custom_out).toBeDefined();
    expect(resolved.spec.nodes[0]?.id).toBe('work');

    const conflictingParent = parseWorkflowSpec(
      {
        ...base,
        id: 'contract-conflict',
        roles: [
          ...(base.roles as Array<Record<string, unknown>>),
          { id: 'worker', prompt: '工作', tools: [] },
        ],
        orchestration,
        contracts: {
          custom_out: { type: 'object', properties: { different: { type: 'string' } } },
        },
      },
      { knownTemplates: { 'contract-tpl': templateSpec } },
    );
    expect(() =>
      materializePlanSpec({
        parentSpec: conflictingParent,
        parentSpecHash: computeSpecHash(conflictingParent),
        parentRunId: 'r-20260101-bbbb',
        plan: {
          kind: 'run_nodes',
          nodes: [{ ref: 'contract-tpl:work', id: 'work', type: 'agent', role: 'worker' }],
          edges: [],
          rationale: '冲突契约',
        },
        planRecordId: 'pl_contract02',
        depth: 1,
        knownTemplates: { 'contract-tpl': templateSpec },
        resolveTemplate: (id) => (id === 'contract-tpl' ? templateSpec : getBuiltinTemplate(id)),
      }),
    ).toThrow(/已合并契约定义冲突|plan_contract_conflict/);
  });

  it('replays failed plan children with their real status/error and cleans approval failures', async () => {
    const env = setupEnv();
    const budgetHost = planHost(env, {
      executeChildRun: async (request) => {
        const specHash = computeSpecHash(request.spec);
        const childRunId = request.runId!;
        const error = { code: 'budget_exhausted', message: '子预算耗尽' };
        writeChildRunArtifacts(env.runsRoot, childRunId, specHash, 'budget_exhausted', {}, error);
        return { runId: childRunId, status: 'budget_exhausted', state: {}, specHash, error };
      },
    });
    const first = await executePlan(budgetHost.host, runTemplatePlan);
    expect(first).toMatchObject({ ok: false, status: 'failed' });
    const replay = await executePlan(budgetHost.host, runTemplatePlan);
    expect(replay).toMatchObject({ ok: false, status: 'failed', childRunId: first.childRunId });
    expect(replay.childResult).toMatchObject({
      runId: first.childRunId,
      status: 'budget_exhausted',
      error: { code: 'budget_exhausted', message: '子预算耗尽' },
    });

    const fatalEnv = setupEnv();
    const fatalHost = planHost(fatalEnv, {
      executeChildRun: async (request) => {
        const specHash = computeSpecHash(request.spec);
        const childRunId = request.runId!;
        const error = { code: 'contract_violation', message: '子 run 契约失败' };
        writeChildRunArtifacts(fatalEnv.runsRoot, childRunId, specHash, 'failed', {}, error);
        return { runId: childRunId, status: 'failed', state: {}, specHash, error };
      },
    });
    const failedFirst = await executePlan(fatalHost.host, runTemplatePlan);
    expect(failedFirst).toMatchObject({ ok: false, status: 'failed' });
    const failedReplay = await executePlan(fatalHost.host, runTemplatePlan);
    expect(failedReplay.childResult).toMatchObject({
      status: 'failed',
      error: { code: 'contract_violation', message: '子 run 契约失败' },
    });

    const providerEnv = setupEnv();
    const providerHost = planHost(providerEnv, {
      approvalProvider: () => {
        throw new Error('provider down');
      },
    });
    const providerResult = await executePlan(providerHost.host, runTemplatePlan);
    expect(providerResult).toMatchObject({ ok: false, status: 'rejected' });
    expect(providerResult.reason).toContain('approval_error');
    const approvalRows = providerHost.approvals.listByRun('r-20260101-bbbb');
    expect(approvalRows).toHaveLength(1);
    expect(approvalRows[0]).toMatchObject({ status: 'denied' });
    expect(approvalRows[0]?.decision?.reason).toContain('approval_error');
    expect(listPlanRecords(providerEnv.owner, 'r-20260101-bbbb')[0]).toMatchObject({
      status: 'rejected',
    });
    expect(providerHost.events.some((event) => event.type === 'approval.resolved')).toBe(true);
  });

  it('rejects executed plan replays with missing or mismatched child state', async () => {
    const env = setupEnv();
    const hostEnv = planHost(env);
    const result = await executePlan(hostEnv.host, runTemplatePlan);
    expect(result).toMatchObject({ ok: true, status: 'executed', childRunId: 'r-20260101-cccc' });
    const childDir = path.join(env.runsRoot, 'r-20260101-cccc');
    fs.mkdirSync(childDir, { recursive: true });
    fs.writeFileSync(
      path.join(childDir, 'run.json'),
      JSON.stringify({
        recordVersion: 1,
        id: 'r-20260101-cccc',
        kind: 'plan',
        status: 'completed',
        specId: 'plan-child',
        specHash: result.specHash,
        startedAt: '2026-01-01T00:00:00.000Z',
        finishedAt: '2026-01-01T00:00:01.000Z',
      }),
      'utf8',
    );
    // Missing state snapshot must not masquerade as completed with {}.
    const missingState = await executePlan(hostEnv.host, runTemplatePlan);
    expect(missingState).toMatchObject({ ok: false, status: 'failed' });
    expect(missingState.childResult?.status).toBe('failed');
    expect(missingState.childResult?.error?.code).toBe('plan_child_state_missing');

    fs.writeFileSync(
      path.join(childDir, 'state.json'),
      JSON.stringify({
        snapshotVersion: 1,
        ts: '2026-01-01T00:00:00.000Z',
        specHash: 'sha256:different',
        state: {},
      }),
      'utf8',
    );
    const mismatched = await executePlan(hostEnv.host, runTemplatePlan);
    expect(mismatched).toMatchObject({ ok: false, status: 'failed' });
    expect(mismatched.childResult?.error?.code).toBe('plan_child_state_mismatch');
  });
});
