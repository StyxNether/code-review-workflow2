import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ScriptedChatModel,
  closeAllSqliteOwners,
  computeSpecHash,
  createFakeCoreRuntime,
  getBuiltinTemplate,
  getSqliteOwner,
  listPlanRecords,
  migrateSqliteSchema,
  parseWorkflowSpec,
  resolveRoundSettings,
  runWorkflow,
  validateCliRoundRounds,
  validateOrchestratorPlan,
  validateRoundsConfig,
  RoundsValidationError,
  type CoreRuntimePort,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-m4-rounds-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
  migrateSqliteSchema(owner);
  return { dir, owner, runsRoot: path.join(dir, 'runs') };
}

function fence(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
}

describe('M4 rounds: validation and precedence', () => {
  it('validates CLI rounds (0–10) and config rounds (0 ≤ default ≤ limit ≤ 20)', () => {
    expect(validateCliRoundRounds(0)).toBe(0);
    expect(validateCliRoundRounds(10)).toBe(10);
    for (const bad of [-1, 11, 1.5, '3', null]) {
      expect(() => validateCliRoundRounds(bad)).toThrowError(RoundsValidationError);
      try {
        validateCliRoundRounds(bad);
      } catch (error) {
        expect((error as RoundsValidationError).code).toBe('invalid_cli_round');
      }
    }
    expect(validateRoundsConfig({ default: 0, limit: 0 })).toEqual({ default: 0, limit: 0 });
    expect(validateRoundsConfig({ default: 5, limit: 20 })).toEqual({ default: 5, limit: 20 });
    for (const bad of [
      { default: 5, limit: 4 },
      { default: -1, limit: 3 },
      { default: 3, limit: 21 },
      { default: 3 },
      { default: 3, limit: 5, extra: true },
      { default: '3', limit: 5 },
    ]) {
      expect(() => validateRoundsConfig(bad)).toThrowError(RoundsValidationError);
      try {
        validateRoundsConfig(bad);
      } catch (error) {
        expect((error as RoundsValidationError).code).toBe('invalid_rounds_config');
      }
    }
  });

  it('resolves precedence CLI > message > session > config > builtin and clamps message values to 10', () => {
    expect(resolveRoundSettings({})).toMatchObject({
      rounds: 3,
      roundsSource: 'builtin',
      roundsMode: 'up-to',
    });
    expect(resolveRoundSettings({ config: { default: 4, limit: 6 } })).toMatchObject({
      rounds: 4,
      roundsSource: 'config',
    });
    expect(
      resolveRoundSettings({ config: { default: 4, limit: 6 }, sessionRound: 5 }),
    ).toMatchObject({ rounds: 5, roundsSource: 'session' });
    expect(
      resolveRoundSettings({
        config: { default: 4, limit: 6 },
        sessionRound: 5,
        messageRound: 7,
      }),
    ).toMatchObject({ rounds: 7, roundsSource: 'message' });
    expect(
      resolveRoundSettings({
        config: { default: 4, limit: 6 },
        sessionRound: 5,
        messageRound: 7,
        cliRound: 2,
      }),
    ).toMatchObject({ rounds: 2, roundsSource: 'cli' });

    const clamped = resolveRoundSettings({
      messageRound: 15,
      config: { default: 2, limit: 10 },
    });
    expect(clamped).toMatchObject({
      rounds: 10,
      roundsSource: 'message',
      clampedFrom: 15,
    });
    expect(clamped.notes.join(' ')).toContain('夹取');
    expect(resolveRoundSettings({ messageRound: 0 }).rounds).toBe(0);
    expect(
      resolveRoundSettings({ cliRound: 3, messageRound: 15 }).rounds,
    ).toBe(3);
    // Config limit is a consistency bound only: it never caps CLI/message rounds.
    expect(
      resolveRoundSettings({
        config: { default: 2, limit: 2 },
        cliRound: 5,
      }),
    ).toMatchObject({ rounds: 5, roundsSource: 'cli' });
    expect(
      resolveRoundSettings({
        config: { default: 2, limit: 2 },
        messageRound: 8,
      }),
    ).toMatchObject({ rounds: 8, roundsSource: 'message' });

    expect(resolveRoundSettings({ intent: 'review_fix' })).toMatchObject({
      roundsMode: 'exact',
      roundsModeSource: 'intent',
    });
    expect(
      resolveRoundSettings({
        intent: 'review_fix',
        messageRoundsMode: 'up-to',
      }),
    ).toMatchObject({ roundsMode: 'up-to', roundsModeSource: 'message' });
    expect(
      resolveRoundSettings({
        intent: 'review_fix',
        cliRoundsMode: 'up-to',
        messageRoundsMode: 'exact',
      }),
    ).toMatchObject({ roundsMode: 'up-to', roundsModeSource: 'cli' });
    expect(
      resolveRoundSettings({ intent: 'code', sessionRoundsMode: 'exact' }),
    ).toMatchObject({ roundsMode: 'exact', roundsModeSource: 'session' });
  });
});

describe('M4 rounds: orchestrator route contract and degradation', () => {
  it('retries once with the error list and degrades to ask when output stays invalid', async () => {
    const { dir, owner, runsRoot } = setupEnv();
    const model = new ScriptedChatModel([
      { content: '不是合法围栏' },
      { content: fence({ intent: 'invalid-intent', reply: 'x' }) },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: dir });
    const spec = parseWorkflowSpec(getBuiltinTemplate('chat-session'));
    const result = await runWorkflow({
      spec,
      input: { user_message: '你好' },
      owner,
      core,
      runsRoot,
      runId: 'r-20260405-0001',
      sessionId: 's-20260405-0001',
    });
    expect(result.status).toBe('completed');
    expect(model.callCount).toBe(2);
    const logs = result.workLogs.filter((log) => log.nodeId === 'orchestrator');
    expect(logs.map((log) => log.outcome)).toEqual(['abandoned', 'completed']);
    expect(logs[0]?.error?.category).toBe('contract');
    expect(logs[1]?.decisions.some((d) => d.kind === 'orchestrator.degraded')).toBe(true);
    // Second attempt receives the prior error list as contract feedback.
    const secondAttemptText = model.requests[1]!.map((message) => String(message.content)).join('\n');
    expect(secondAttemptText).toContain('<contract_errors>');
    expect(secondAttemptText).toContain('intent');
    const route = result.state.orchestrator_route as {
      intent: string;
      reply: string;
      degraded: boolean;
      degradation_reason: string;
      attempts: number;
    };
    expect(route.intent).toBe('ask');
    expect(route.degraded).toBe(true);
    expect(route.attempts).toBe(2);
    expect(route.reply).toContain('降级');
    expect(route.degradation_reason).toContain('orchestrator_route');
  });

  it('accepts rounds_mode, clamps message rounds in the session round context and records the decision', async () => {
    const { dir, owner, runsRoot } = setupEnv();
    const model = new ScriptedChatModel([
      { content: fence({ intent: 'ask', round: 1001, rounds_mode: 'exact', reply: '收到' }) },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: dir });
    const spec = parseWorkflowSpec(getBuiltinTemplate('chat-session'));
    const result = await runWorkflow({
      spec,
      input: {
        user_message: '请做',
        round_context: { config: { default: 3, limit: 10 } },
      },
      owner,
      core,
      runsRoot,
      runId: 'r-20260405-0002',
    });
    expect(result.status).toBe('completed');
    expect(result.state.maxIterations).toBe(10);
    expect(result.state.roundsMode).toBe('exact');
    const resolution = result.state.round_resolution as {
      roundsSource: string;
      clampedFrom?: number;
      roundsModeSource: string;
    };
    expect(resolution.roundsSource).toBe('message');
    expect(resolution.clampedFrom).toBe(1001);
    expect(resolution.roundsModeSource).toBe('message');
    const orchestratorLog = result.workLogs.find((log) => log.nodeId === 'orchestrator');
    expect(
      orchestratorLog?.decisions.some(
        (d) => d.kind === 'orchestrator.rounds' && d.outcome === 'resolved',
      ),
    ).toBe(true);
  });

  it('executes a whitelisted route.plan as an immutable child run and skips the routed subworkflow', async () => {
    const { dir, owner, runsRoot } = setupEnv();
    const model = new ScriptedChatModel([
      {
        content: fence({
          intent: 'code',
          reply: '使用受限计划',
          plan: {
            kind: 'run_template',
            template: 'single-review',
            params: { requirement: '内联需求：计划审查' },
            rationale: '计划审查',
          },
        }),
      },
      { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/a.ts' } }] },
      { content: fence({ findings: [], summary: '已检查内联需求，未发现问题' }) },
    ]);
    const requests: UserApprovalRequest[] = [];
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: dir });
    const spec = parseWorkflowSpec(getBuiltinTemplate('chat-session'));
    const result = await runWorkflow({
      spec,
      input: { user_message: '请执行计划' },
      owner,
      core,
      runsRoot,
      runId: 'r-20260405-0003',
      interactionMode: 'interactive',
      approvalProvider: (request) => {
        requests.push(request);
        return { decision: 'approve', reason: '同意', actor: 'user' };
      },
      toolOverrides: { read_file: async () => ({ ok: true, content: 'const a = 1;' }) },
    });
    expect(result.status).toBe('completed');
    expect(requests.some((request) => request.kind === 'plan')).toBe(true);
    const route = result.state.orchestrator_route as {
      plan_handled: boolean;
      plan_status: string;
      plan_kind: string;
      plan_result: { childRunId: string; specHash: string; planRecordId: string };
    };
    expect(route).toMatchObject({ plan_handled: true, plan_status: 'executed', plan_kind: 'run_template' });
    expect(route.plan_result.childRunId).toMatch(/^r-\d{8}-[a-f0-9]{4}$/);
    const records = listPlanRecords(owner, 'r-20260405-0003');
    expect(records[0]).toMatchObject({ status: 'executed', childRunId: route.plan_result.childRunId });
    const childRow = owner
      .prepare('SELECT id, parent_run_id, spec_hash FROM runs WHERE id = ?')
      .get(route.plan_result.childRunId) as { id: string; parent_run_id: string; spec_hash: string };
    expect(childRow.parent_run_id).toBe('r-20260405-0003');
    expect(childRow.spec_hash).toBe(route.plan_result.specHash);
    const childSpec = JSON.parse(
      fs.readFileSync(path.join(runsRoot, route.plan_result.childRunId, 'spec.json'), 'utf8'),
    ) as {
      id: string;
      metadata?: Record<string, unknown>;
    };
    expect(childSpec.id).toContain(route.plan_result.planRecordId);
    expect(childSpec.metadata).toMatchObject({
      parentRunId: 'r-20260405-0003',
      parentSpecHash: computeSpecHash(spec),
      planRecordId: route.plan_result.planRecordId,
      depth: 1,
    });
    const orchestratorLog = result.workLogs.find((log) => log.nodeId === 'orchestrator');
    expect(
      orchestratorLog?.decisions.some(
        (decision) => decision.kind === 'plan.mermaid' && decision.detail.includes('flowchart TD'),
      ),
    ).toBe(true);
    // Routed subworkflow nodes never ran in the parent.
    expect(result.workLogs.some((log) => log.nodeId === 'single_review' || log.nodeId === 'review_fix')).toBe(false);
    const events = owner
      .prepare('SELECT type FROM run_events WHERE run_id = ? ORDER BY seq')
      .all('r-20260405-0003') as Array<{ type: string }>;
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining(['plan.proposed', 'plan.recorded']),
    );
  });

  it('rejects a non-whitelisted route.plan, records it and falls back to ask', async () => {
    const { dir, owner, runsRoot } = setupEnv();
    const model = new ScriptedChatModel([
      {
        content: fence({
          intent: 'code',
          reply: '想用未授权模板',
          plan: { kind: 'run_template', template: 'custom', rationale: '越权' },
        }),
      },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: dir });
    const spec = parseWorkflowSpec(getBuiltinTemplate('chat-session'));
    const result = await runWorkflow({
      spec,
      input: { user_message: '越过白名单' },
      owner,
      core,
      runsRoot,
      runId: 'r-20260405-0004',
    });
    expect(result.status).toBe('completed');
    expect(model.callCount).toBe(1);
    const route = result.state.orchestrator_route as {
      intent: string;
      original_intent: string;
      plan_rejected: boolean;
      plan_reason: string;
      reply: string;
    };
    expect(route.intent).toBe('ask');
    expect(route.original_intent).toBe('code');
    expect(route.plan_rejected).toBe(true);
    expect(route.plan_reason).toContain('allowedTemplates');
    expect(route.reply).toContain('计划被拒绝');
    const records = listPlanRecords(owner, 'r-20260405-0004');
    expect(records[0]?.status).toBe('rejected');
    const events = owner
      .prepare('SELECT type FROM run_events WHERE run_id = ? ORDER BY seq')
      .all('r-20260405-0004') as Array<{ type: string }>;
    expect(events.map((e) => e.type)).toContain('plan.rejected');
    const approvals = owner.prepare('SELECT COUNT(*) AS count FROM approvals').get() as { count: number };
    expect(approvals.count).toBe(0);
  });

  it('never offers parallel-review in sessions (not whitelisted and plan rejected)', () => {
    const spec = parseWorkflowSpec(getBuiltinTemplate('chat-session'));
    expect(spec.orchestration?.allowedTemplates).toEqual(['review-fix-loop', 'single-review']);
    expect(spec.orchestration?.allowedNodes.some((node) => node.ref.startsWith('parallel-review'))).toBe(false);
    const rejected = validateOrchestratorPlan(
      { kind: 'run_template', template: 'parallel-review', rationale: '会话禁止并行审查' },
      spec,
    );
    expect(rejected.ok).toBe(false);
    expect(rejected.errors.join(' ')).toContain('allowedTemplates');
    // Plan template params obey the message-extraction clamp ceiling of 10.
    const tooMany = validateOrchestratorPlan(
      {
        kind: 'run_template',
        template: 'single-review',
        params: { maxIterations: 20 },
        rationale: '超过消息夹取上限',
      },
      spec,
    );
    expect(tooMany.ok).toBe(false);
    const atCeiling = validateOrchestratorPlan(
      {
        kind: 'run_template',
        template: 'single-review',
        params: { maxIterations: 10 },
        rationale: '达到消息夹取上限',
      },
      spec,
    );
    expect(atCeiling.ok).toBe(true);
  });

  it('rejects plan auto-execution in non-interactive mode (fail-closed) and falls back to ask', async () => {
    const { owner, dir, runsRoot } = setupEnv();
    const model = new ScriptedChatModel([
      {
        content: fence({
          intent: 'code',
          reply: '计划',
          plan: { kind: 'run_template', template: 'single-review', rationale: '需要审批' },
        }),
      },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec: parseWorkflowSpec(getBuiltinTemplate('chat-session')),
      input: { user_message: '非交互' },
      owner,
      core,
      runsRoot,
      runId: 'r-20260405-0005',
    });
    expect(result.status).toBe('completed');
    const route = result.state.orchestrator_route as { intent: string; plan_reason: string };
    expect(route.intent).toBe('ask');
    expect(route.plan_reason).toBe('non_interactive');
    const records = listPlanRecords(owner, 'r-20260405-0005');
    expect(records[0]).toMatchObject({ status: 'rejected', reason: 'non_interactive' });
  });
});
