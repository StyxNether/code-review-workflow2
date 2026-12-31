import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApprovalService,
  BUILTIN_ROLE_TOOLS,
  BUILTIN_TEMPLATE_IDS,
  BUILTIN_TEMPLATE_META,
  CrashSignalError,
  RoleMemoryService,
  RunLockService,
  ScriptedChatModel,
  SessionService,
  SharedBudgetLedger,
  VersionStore,
  closeAllSqliteOwners,
  computeSpecHash,
  continueWorkflow,
  createFakeCoreRuntime,
  createInitialState,
  createNodeExecutors,
  createWorkflowHost,
  getBuiltinTemplate,
  getSqliteOwner,
  listPlanRecords,
  migrateSqliteSchema,
  parseWorkflowSpec,
  resumeWorkflow,
  runWorkflow,
  validateCodeResult,
  validateJsonSchemaValue,
  validateReviewResult,
  validateWorkflowSpec,
  type ChatMessage,
  type CoreRuntimePort,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-hardening-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
  migrateSqliteSchema(owner);
  return { dir, owner, runsRoot: path.join(dir, 'runs'), sessionsRoot: path.join(dir, 'sessions') };
}

function fence(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
}

function taskText(messages: readonly ChatMessage[]): string {
  return messages
    .filter((message) => message.role === 'user')
    .map((message) => message.content)
    .join('\n');
}

function insertDeadLock(
  owner: ReturnType<typeof setupEnv>['owner'],
  runId: string,
  freshIso: string,
): void {
  owner
    .prepare(
      'INSERT OR REPLACE INTO run_locks (run_id, owner_id, acquired_at, heartbeat_at, owner_pid, owner_host) VALUES (?,?,?,?,?,?)',
    )
    .run(runId, 'dead-owner', freshIso, freshIso, 999999, os.hostname());
}

describe('B-1: default run noise and contract normalization', () => {
  it('keeps the built-in reviewer read-only without approval prompts and normalizes safe model variants', () => {
    const template = getBuiltinTemplate('review-fix-loop')!;
    const reviewer = template.roles.find((role) => role.id === 'reviewer')!;
    expect(reviewer.permissions).toBe('auto');
    expect(reviewer.tools ?? []).not.toContain('run_command');
    expect(BUILTIN_ROLE_TOOLS.reviewer).not.toContain('run_command');

    const code = validateCodeResult({ files: ['src/a.ts'], summary: 'ok' });
    expect(code.ok).toBe(true);
    expect(code.value?.files).toEqual([{ path: 'src/a.ts' }]);
    expect(code.warnings.join(' ')).toContain('归一化');

    const review = validateReviewResult({ summary: '检查过', clean: true });
    expect(review.ok).toBe(true);
    expect(review.value?.findings).toEqual([]);
    expect(review.warnings.join(' ')).toContain('归一化');

    const strict = validateReviewResult({ summary: '检查过' });
    expect(strict.ok).toBe(false);
  });

  it('prompt includes copyable JSON examples and records a single non-interactive denial decision', async () => {
    const env = setupEnv();
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'approval-prompt-demo',
      name: '审批与提示示例',
      roles: [
        { id: 'runner', prompt: '执行命令', tools: ['run_command'], permissions: 'ask' },
        { id: 'reviewer', prompt: '审查', tools: ['read_file'], permissions: 'auto' },
      ],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        review_result: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: { findings: [], summary: '' },
        },
      },
      nodes: [
        { id: 'run', type: 'agent', role: 'runner', task: '尝试执行命令', outputs: ['out'] },
        {
          id: 'review',
          type: 'agent',
          role: 'reviewer',
          task: '审查说明',
          inputs: ['requirement'],
          outputs: ['review_result'],
          contract: 'review_result',
        },
      ],
      edges: [{ from: 'run', to: 'review' }],
      entry: 'run',
      limits: { maxNodeExecutions: 10, maxSteps: 20, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
    const model = new ScriptedChatModel([
      { toolCalls: [{ id: 'c1', name: 'run_command', arguments: { command: 'echo no' } }] },
      { content: 'done' },
      { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/a.ts' } }] },
      { content: fence({ findings: [], summary: '已检查代码' }) },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const result = await runWorkflow({
      spec,
      input: { requirement: '检查代码' },
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-a001',
      interactionMode: 'non_interactive',
      toolOverrides: { read_file: async () => ({ ok: true, content: 'export const a = 1;' }) },
    });
    expect(result.status).toBe('completed');
    const runLog = result.workLogs.find((log) => log.nodeId === 'run')!;
    const approvalDecisions = runLog.decisions.filter(
      (decision) => decision.kind === 'approval' && decision.detail === 'tool:run_command',
    );
    expect(approvalDecisions).toHaveLength(1);
    expect(approvalDecisions[0]).toMatchObject({ outcome: 'deny', reason: 'non_interactive' });
    const reviewPrompt = taskText(model.requests[2]!);
    expect(reviewPrompt).toContain('JSON 示例');
    expect(reviewPrompt).toContain('"findings"');
    expect(reviewPrompt).toContain('"summary"');
  });
});

describe('B-8: evidence gate and untruncated prompt inputs', () => {
  function reviewSpec(): WorkflowSpec {
    return parseWorkflowSpec({
      specVersion: 1,
      id: 'evidence-demo',
      name: '证据门禁',
      roles: [{ id: 'reviewer', prompt: '审查', tools: ['read_file'], permissions: 'auto' }],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        review_result: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: { findings: [], summary: '' },
        },
      },
      nodes: [
        {
          id: 'review',
          type: 'agent',
          role: 'reviewer',
          task: '审查代码',
          inputs: ['requirement'],
          outputs: ['review_result'],
          contract: 'review_result',
        },
      ],
      edges: [],
      entry: 'review',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
  }

  it('rejects clean findings with only a plain requirement and no successful read tool', async () => {
    const env = setupEnv();
    const model = new ScriptedChatModel([
      { content: fence({ findings: [], summary: '看起来没问题' }) },
      { content: fence({ findings: [], summary: '再看一遍也没问题' }) },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const result = await runWorkflow({
      spec: reviewSpec(),
      input: { requirement: '实现 add 函数' },
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-a002',
    });
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('contract_violation');
    expect(result.error?.message).toContain('缺少执行证据');
  });

  it('accepts a clean review after a successful read_file or with inline fenced code', async () => {
    const env = setupEnv();
    const withTool = new ScriptedChatModel([
      { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/a.ts' } }] },
      { content: fence({ findings: [], summary: '检查过源码' }) },
    ]);
    const core = createFakeCoreRuntime({ llm: withTool, appHome: env.dir });
    const toolResult = await runWorkflow({
      spec: reviewSpec(),
      input: { requirement: '检查代码' },
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-a003',
      toolOverrides: { read_file: async () => ({ ok: true, content: 'export const a = 1;' }) },
    });
    expect(toolResult.status).toBe('completed');

    const inline = new ScriptedChatModel([{ content: fence({ findings: [], summary: '检查过内联代码' }) }]);
    const inlineCore = createFakeCoreRuntime({ llm: inline, appHome: env.dir });
    const inlineResult = await runWorkflow({
      spec: reviewSpec(),
      input: { requirement: '请审查：\n```ts\nexport const a = 1;\n```' },
      owner: env.owner,
      core: inlineCore,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-a004',
    });
    expect(inlineResult.status).toBe('completed');
  });

  it('delivers long requirements and large findings to the model without 4000-character truncation', async () => {
    const env = setupEnv();
    const longRequirement = `${'需'.repeat(4500)}REQ_TAIL_MARKER`;
    const agentSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'long-requirement-demo',
      name: '超长需求',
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
          task: '按需求输出',
          inputs: ['requirement'],
          outputs: ['out'],
        },
      ],
      edges: [],
      entry: 'work',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
    const reqModel = new ScriptedChatModel([{ content: 'done' }]);
    const reqCore = createFakeCoreRuntime({ llm: reqModel, appHome: env.dir });
    const reqResult = await runWorkflow({
      spec: agentSpec,
      input: { requirement: longRequirement },
      owner: env.owner,
      core: reqCore,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-a005',
    });
    expect(reqResult.status).toBe('completed');
    const reqPrompt = taskText(reqModel.requests[0]!);
    expect(reqPrompt).toContain('REQ_TAIL_MARKER');
    expect(reqPrompt.length).toBeGreaterThan(4500);

    const findings = [1, 2, 3].map((index) => ({
      id: `f-${index}`,
      severity: '一般' as const,
      location: `src/a.ts:${index}`,
      issue: `${'问题描述'.repeat(400)}TAIL_${index}`,
    }));
    const fixSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'long-findings-demo',
      name: '大 findings 修复',
      roles: [{ id: 'fixer', prompt: '修复', tools: [], permissions: 'auto' }],
      state: {
        review_result: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: { findings: [], summary: '' },
        },
        fixes: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
      },
      nodes: [
        {
          id: 'fix',
          type: 'agent',
          role: 'fixer',
          task: '逐条处理 findings',
          inputs: ['review_result'],
          outputs: ['fixes'],
          contract: 'fix_result',
        },
      ],
      edges: [],
      entry: 'fix',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
    const fixModel = new ScriptedChatModel([
      {
        content: fence({
          fixes: [
            { finding_id: 'f-1', status: 'skipped', note: '保持现状' },
            { finding_id: 'f-2', status: 'skipped', note: '保持现状' },
            { finding_id: 'f-3', status: 'skipped', note: '保持现状' },
          ],
        }),
      },
    ]);
    const fixCore = createFakeCoreRuntime({ llm: fixModel, appHome: env.dir });
    const fixResult = await runWorkflow({
      spec: fixSpec,
      input: { review_result: { findings, summary: '三个大 finding' } },
      owner: env.owner,
      core: fixCore,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-a006',
    });
    expect(fixResult.status).toBe('completed');
    const fixPrompt = taskText(fixModel.requests[0]!);
    expect(fixPrompt).toContain('TAIL_3');
    expect(fixPrompt).toContain('"f-3"');
    expect(fixPrompt.length).toBeGreaterThan(5000);
  });
});

describe('B-2: role memory tools require an available scope', () => {
  function memoryScopeSpec(): WorkflowSpec {
    return parseWorkflowSpec({
      specVersion: 1,
      id: 'memory-scope-demo',
      name: '记忆作用域',
      roles: [
        {
          id: 'auditor',
          prompt: '审查',
          tools: ['memory_search', 'remember', 'read_file'],
          permissions: 'auto',
          memory: { scope: 'project', enabled: true },
        },
      ],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        review_result: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: { findings: [], summary: '' },
        },
      },
      nodes: [
        {
          id: 'review',
          type: 'agent',
          role: 'auditor',
          task: '审查',
          inputs: ['requirement'],
          outputs: ['review_result'],
          contract: 'review_result',
          memory: { read: 'role', write: 'role', topK: 3 },
        },
      ],
      edges: [],
      entry: 'review',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
      memory: { enabled: true, read: 'role', write: 'role', topK: 3 },
    });
  }

  it('does not expose memory_search/remember when no project or session scope is bound', async () => {
    const env = setupEnv();
    const service = new RoleMemoryService({ rootDir: env.dir, owner: env.owner });
    const model = new ScriptedChatModel([
      { toolCalls: [{ id: 's1', name: 'memory_search', arguments: { query: '边界' } }] },
      { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/a.ts' } }] },
      { content: fence({ findings: [], summary: '检查过代码' }) },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const result = await runWorkflow({
      spec: memoryScopeSpec(),
      input: { requirement: '检查代码' },
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-a00b',
      roleMemory: service,
      toolOverrides: { read_file: async () => ({ ok: true, content: 'const a = 1;' }) },
    });
    expect(result.status).toBe('completed');
    const log = result.workLogs.find((entry) => entry.nodeId === 'review')!;
    expect(log.toolEvents[0]).toMatchObject({ name: 'memory_search', status: 'error' });
    const messages = model.requests[1]!.map((message) => message.content).join('\n');
    expect(messages).toContain('节点未注册工具 "memory_search"');
    expect(messages).not.toContain('缺少角色记忆作用域');
    expect(
      log.decisions.some(
        (decision) =>
          decision.kind === 'memory.tools' &&
          decision.outcome === 'filtered' &&
          decision.reason === 'scope_required',
      ),
    ).toBe(true);
    expect(log.decisions.some((decision) => decision.kind === 'memory.remember')).toBe(false);
  });

  it('exposes memory tools and accepts remember when a project scope is bound', async () => {
    const env = setupEnv();
    const service = new RoleMemoryService({ rootDir: env.dir, owner: env.owner });
    const model = new ScriptedChatModel([
      { toolCalls: [{ id: 's1', name: 'memory_search', arguments: { query: '边界' } }] },
      {
        toolCalls: [
          {
            id: 'r1',
            name: 'remember',
            arguments: {
              key: 'add-check',
              content: '实现加法后检查除零边界',
              kind: 'semantic',
              importance: 0.5,
              evidence: [{ type: 'run', ref: 'r-20260101-a00c' }],
            },
          },
        ],
      },
      { toolCalls: [{ id: 'r2', name: 'read_file', arguments: { path: 'src/a.ts' } }] },
      { content: fence({ findings: [], summary: '检查过代码' }) },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const result = await runWorkflow({
      spec: memoryScopeSpec(),
      input: { requirement: '检查代码' },
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-a00c',
      roleMemory: service,
      projectId: 'ws_test0001',
      toolOverrides: { read_file: async () => ({ ok: true, content: 'const a = 1;' }) },
    });
    expect(result.status).toBe('completed');
    const log = result.workLogs.find((entry) => entry.nodeId === 'review')!;
    expect(log.toolEvents.map((event) => `${event.name}:${event.status}`)).toEqual([
      'memory_search:ok',
      'remember:ok',
      'read_file:ok',
    ]);
    expect(
      log.decisions.some(
        (decision) => decision.kind === 'memory.remember' && decision.outcome === 'accepted',
      ),
    ).toBe(true);
  });
});

describe('B-7: session blockingCount prefers plan child result', () => {
  it('keeps plan child blockingCount when the child state has no review_result', async () => {
    const env = setupEnv();
    const model = new ScriptedChatModel([
      {
        content: fence({
          intent: 'code',
          reply: '按计划审查',
          plan: {
            kind: 'run_template',
            template: 'single-review',
            params: { requirement: '内联需求' },
            rationale: '计划审查',
          },
        }),
      },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const service = new SessionService({
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      sessionsRoot: env.sessionsRoot,
      interactionMode: 'interactive',
      approvalProvider: () => ({ decision: 'approve', reason: 'ok', actor: 'user' }),
      executeChildRun: async (request) => ({
        runId: request.runId ?? 'r-20260101-00ff',
        status: 'completed',
        state: { blockingCount: 2 },
        specHash: 'sha256:planchild',
      }),
    });
    const result = await service.runRound({
      message: '按计划审查',
      runId: 'r-20260101-a00d',
    });
    expect(result.run.status).toBe('completed');
    expect(result.round.planStatus).toBe('executed');
    expect(result.round.blockingCount).toBe(2);
  });
});

describe('B-5: stale hard-crash locks recover by PID liveness', () => {
  it('stores owner pid/host and lets continue/resume take over a fresh dead-process lock', async () => {
    const env = setupEnv();
    const runId = 'r-20260101-a007';
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'lock-approval',
      name: '锁恢复',
      roles: [],
      state: { result: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [
        {
          id: 'approve',
          type: 'human_approval',
          prompt: '继续？',
          onDeny: 'denied_path',
          config: { approvalKind: 'manual', autoPolicy: 'never' },
        },
        { id: 'approved_path', type: 'agent', role: 'reviewer', task: 'approved', outputs: ['result'] },
        { id: 'denied_path', type: 'agent', role: 'reviewer', task: 'denied', outputs: ['result'] },
      ],
      edges: [{ from: 'approve', to: 'approved_path', when: 'approved' }],
      entry: 'approve',
      limits: { maxNodeExecutions: 10, maxSteps: 20, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
    const idleCore: CoreRuntimePort = createFakeCoreRuntime({
      llm: new ScriptedChatModel([]),
      appHome: env.dir,
    });
    const interrupted = await runWorkflow({
      spec,
      owner: env.owner,
      core: idleCore,
      runsRoot: env.runsRoot,
      runId,
      interactionMode: 'interactive',
    });
    expect(interrupted.status).toBe('interrupted');

    const locks = new RunLockService(env.owner);
    locks.acquire('r-20260101-lock', 'probe-owner');
    expect(locks.get('r-20260101-lock')).toMatchObject({
      ownerId: 'probe-owner',
      ownerPid: process.pid,
      ownerHost: os.hostname(),
    });
    locks.release('r-20260101-lock', 'probe-owner');

    // A fresh lock row whose PID is gone must not block resume.
    insertDeadLock(env.owner, runId, new Date().toISOString());
    const resumeCore: CoreRuntimePort = createFakeCoreRuntime({
      llm: new ScriptedChatModel([{ content: 'approved-result' }]),
      appHome: env.dir,
    });
    const resumed = await resumeWorkflow({
      owner: env.owner,
      core: resumeCore,
      runsRoot: env.runsRoot,
      runId,
      resumeValue: 'approve',
      interactionMode: 'interactive',
    });
    expect(resumed.status).toBe('completed');
    expect(resumed.state.result).toBe('approved-result');
  });

  it('lets a session round proceed past a dead-process session lock', async () => {
    const env = setupEnv();
    const model = new ScriptedChatModel([{ content: fence({ intent: 'ask', reply: '你好' }) }]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const service = new SessionService({
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      sessionsRoot: env.sessionsRoot,
    });
    const session = service.createSession({});
    insertDeadLock(env.owner, `session:${session.id}`, new Date().toISOString());
    const round = await service.runRound({
      sessionId: session.id,
      message: '你好',
      runId: 'r-20260101-a008',
    });
    expect(round.run.status).toBe('completed');
    expect(round.round.reply).toBe('你好');
  });
});

describe('B-9: subworkflow and plan child run crash recovery', () => {
  function subParentSpec(): WorkflowSpec {
    return parseWorkflowSpec({
      specVersion: 1,
      id: 'sub-recovery-parent',
      name: '子流程恢复父级',
      roles: [],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        review_result: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: { findings: [], summary: '' },
        },
      },
      nodes: [
        {
          id: 'sub',
          type: 'subworkflow',
          specRef: 'single-review',
          inputs: ['requirement'],
          outputs: ['review_result'],
        },
      ],
      edges: [],
      entry: 'sub',
      limits: {
        maxNodeExecutions: 10,
        maxSteps: 20,
        maxToolRounds: 5,
        maxTotalTokens: 100_000,
        maxSubworkflowDepth: 2,
      },
    });
  }

  function planParentSpec(): WorkflowSpec {
    const base = structuredClone(getBuiltinTemplate('chat-session'));
    return parseWorkflowSpec({
      ...base,
      id: 'plan-recovery-parent',
      name: '计划恢复父级',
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

  it('continues an interrupted subworkflow child without creating a duplicate child run', async () => {
    const env = setupEnv();
    const parentRunId = 'r-20260101-a009';
    const model = new ScriptedChatModel([
      { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/a.ts' } }] },
      { content: fence({ findings: [], summary: '子审查完成' }) },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    let crash = true;
    const crashingOverrides = {
      read_file: async () => {
        if (crash) {
          crash = false;
          throw new CrashSignalError('crash inside child');
        }
        return { ok: true, content: 'export const a = 1;' };
      },
    };
    await expect(
      runWorkflow({
        spec: subParentSpec(),
        input: { requirement: '检查说明' },
        owner: env.owner,
        core,
        runsRoot: env.runsRoot,
        runId: parentRunId,
        toolOverrides: crashingOverrides,
      }),
    ).rejects.toBeInstanceOf(CrashSignalError);
    const children = env.owner
      .prepare('SELECT id, status FROM runs WHERE parent_run_id = ?')
      .all(parentRunId) as Array<{ id: string; status: string }>;
    expect(children).toHaveLength(1);
    expect(children[0]?.status).toBe('running');

    const continued = await continueWorkflow({
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: parentRunId,
      toolOverrides: crashingOverrides,
    });
    expect(continued.status).toBe('completed');
    expect(continued.state.review_result).toMatchObject({ findings: [], summary: '子审查完成' });
    const after = env.owner
      .prepare('SELECT id, status FROM runs WHERE parent_run_id = ?')
      .all(parentRunId) as Array<{ id: string; status: string }>;
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: children[0]!.id, status: 'completed' });
    expect(model.callCount).toBe(2);
  });

  it('continues an interrupted plan child and completes the approved plan on parent continue', async () => {
    const env = setupEnv();
    const parentRunId = 'r-20260101-a00a';
    const model = new ScriptedChatModel([
      {
        content: fence({
          kind: 'run_template',
          template: 'single-review',
          params: { requirement: '检查说明' },
          rationale: '用户要求单次审查',
        }),
      },
      { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/a.ts' } }] },
      { content: fence({ findings: [], summary: '计划子审查完成' }) },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    let crash = true;
    const toolOverrides = {
      read_file: async () => {
        if (crash) {
          crash = false;
          throw new CrashSignalError('crash inside plan child');
        }
        return { ok: true, content: 'export const a = 1;' };
      },
    };
    const approvalProvider = () => ({ decision: 'approve' as const, reason: '同意', actor: 'user' });
    await expect(
      runWorkflow({
        spec: planParentSpec(),
        input: { user_message: '帮我审查' },
        owner: env.owner,
        core,
        runsRoot: env.runsRoot,
        runId: parentRunId,
        interactionMode: 'interactive',
        approvalProvider,
        toolOverrides,
      }),
    ).rejects.toBeInstanceOf(CrashSignalError);
    const recordsBefore = listPlanRecords(env.owner, parentRunId);
    expect(recordsBefore).toHaveLength(1);
    expect(recordsBefore[0]?.status).toBe('approved');
    const childId = recordsBefore[0]?.childRunId;
    expect(childId).toBeTruthy();
    const childRowBefore = env.owner
      .prepare('SELECT status FROM runs WHERE id = ?')
      .get(childId!) as { status: string } | undefined;
    expect(childRowBefore?.status).toBe('running');

    const continued = await continueWorkflow({
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: parentRunId,
      interactionMode: 'interactive',
      approvalProvider,
      toolOverrides,
    });
    expect(continued.status).toBe('completed');
    const recordsAfter = listPlanRecords(env.owner, parentRunId);
    expect(recordsAfter).toHaveLength(1);
    expect(recordsAfter[0]).toMatchObject({ status: 'executed', childRunId: childId });
    const childRowAfter = env.owner
      .prepare('SELECT status FROM runs WHERE id = ?')
      .get(childId!) as { status: string } | undefined;
    expect(childRowAfter?.status).toBe('completed');
    const childCount = env.owner
      .prepare('SELECT COUNT(*) AS count FROM runs WHERE parent_run_id = ?')
      .get(parentRunId) as { count: number };
    expect(childCount.count).toBe(1);
    expect(model.callCount).toBe(3);
  });

  it('inherits parent requirement and round settings into plan child runs', async () => {
    const env = setupEnv();
    const model = new ScriptedChatModel([
      {
        content: fence({
          kind: 'run_template',
          template: 'single-review',
          rationale: '继承输入',
        }),
      },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const captured: Array<Record<string, unknown> | undefined> = [];
    const result = await runWorkflow({
      spec: planParentSpec(),
      input: {
        user_message: '按计划审查',
        requirement: '父级需求文本',
        maxIterations: 2,
        roundsMode: 'exact',
        severeOnly: true,
      },
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-a00e',
      interactionMode: 'interactive',
      approvalProvider: () => ({ decision: 'approve', reason: 'ok', actor: 'user' }),
      executeChildRun: async (request) => {
        captured.push(request.input);
        return {
          runId: request.runId ?? 'r-20260101-00ef',
          status: 'completed',
          state: {},
          specHash: 'sha256:planchild',
        };
      },
    });
    expect(result.status).toBe('completed');
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      requirement: '父级需求文本',
      maxIterations: 2,
      roundsMode: 'exact',
      severeOnly: true,
    });
  });

  it('copies subworkflow version outputs into the parent run workspace', async () => {
    const env = setupEnv();
    const parentSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'parent-sub-version',
      name: '父级子版本',
      roles: [],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        code_v1: { reducer: { kind: 'replace' }, type: 'ref' },
      },
      nodes: [
        {
          id: 'sub',
          type: 'subworkflow',
          specRef: 'review-fix-loop',
          inputs: ['requirement'],
          outputs: ['code_v1'],
        },
      ],
      edges: [],
      entry: 'sub',
      limits: {
        maxNodeExecutions: 10,
        maxSteps: 20,
        maxToolRounds: 5,
        maxTotalTokens: 100_000,
        maxSubworkflowDepth: 2,
      },
    });
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          {
            id: 'w1',
            name: 'write_file',
            arguments: { path: 'src/child.ts', content: 'export const child = 1;\n' },
          },
        ],
      },
      { content: fence({ files: [{ path: 'src/child.ts' }], summary: '子实现' }) },
      { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/child.ts' } }] },
      { content: fence({ findings: [], summary: '子审查通过' }) },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const result = await runWorkflow({
      spec: parentSpec,
      input: { requirement: '写子文件' },
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-a00f',
    });
    expect(result.status).toBe('completed');
    const ref = result.state.code_v1 as { kind: string; ref: string; sha256?: string };
    expect(ref.kind).toBe('version');
    expect(ref.ref).toBe('code_v1');
    expect(ref.sha256).toBeTruthy();
    const copied = path.join(env.runsRoot, 'r-20260101-a00f', 'workspace', ref.ref, 'src', 'child.ts');
    expect(fs.readFileSync(copied, 'utf8')).toContain('export const child = 1;');
  });
});

describe('C-1/C-2/C-4: custom workflows, contracts and metadata consistency', () => {
  const customChild: WorkflowSpec = parseWorkflowSpec({
    specVersion: 1,
    id: 'custom-child',
    name: '自定义子流程',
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
  });

  it('accepts registered custom templates for subworkflow and orchestration references', () => {
    const subParent = {
      specVersion: 1,
      id: 'custom-parent',
      name: '自定义父流程',
      roles: [],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        {
          id: 'sub',
          type: 'subworkflow',
          specRef: 'custom-child',
          inputs: ['requirement'],
          outputs: ['out'],
        },
      ],
      edges: [],
      entry: 'sub',
      limits: { maxNodeExecutions: 10, maxSteps: 20, maxSubworkflowDepth: 2 },
    };
    expect(validateWorkflowSpec(subParent).valid).toBe(false);
    expect(validateWorkflowSpec(subParent, { knownTemplates: { 'custom-child': customChild } }).valid).toBe(true);

    const orchParent = structuredClone(getBuiltinTemplate('chat-session')!) as WorkflowSpec & {
      orchestration?: NonNullable<WorkflowSpec['orchestration']>;
    };
    orchParent.roles = [...orchParent.roles, ...customChild.roles];
    orchParent.orchestration = {
      ...orchParent.orchestration!,
      allowedTemplates: ['custom-child'],
      allowedNodes: [{ ref: 'custom-child:work', type: 'agent', role: 'worker' }],
    };
    expect(validateWorkflowSpec(orchParent).valid).toBe(false);
    expect(validateWorkflowSpec(orchParent, { knownTemplates: { 'custom-child': customChild } }).valid).toBe(true);
  });

  it('validates and retries custom contracts declared with JSON-Schema-like objects', async () => {
    const env = setupEnv();
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'custom-contract',
      name: '自定义契约',
      roles: [{ id: 'worker', prompt: '输出结果', tools: [], permissions: 'auto' }],
      state: { result: { reducer: { kind: 'replace' }, type: 'json', initial: null } },
      nodes: [
        {
          id: 'work',
          type: 'agent',
          role: 'worker',
          task: '输出对象',
          outputs: ['result'],
          contract: 'special_result',
        },
      ],
      edges: [],
      entry: 'work',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
      contracts: {
        special_result: {
          type: 'object',
          required: ['ok', 'value'],
          properties: { ok: { type: 'boolean' }, value: { type: 'string' } },
          additionalProperties: false,
        },
      },
    });
    const model = new ScriptedChatModel([
      { content: fence({ ok: 'yes', value: 1 }) },
      { content: fence({ ok: true, value: 'done' }) },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const result = await runWorkflow({
      spec,
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-c001',
    });
    expect(result.status).toBe('completed');
    expect(result.state.result).toEqual({ ok: true, value: 'done' });
    const logs = result.workLogs.filter((log) => log.nodeId === 'work');
    expect(logs.map((log) => log.outcome)).toEqual(['abandoned', 'completed']);
    expect(logs[0]?.error?.category).toBe('contract');

    expect(validateJsonSchemaValue({ type: 'object', required: ['ok'] }, { value: 1 }).ok).toBe(false);
    expect(
      validateJsonSchemaValue(
        { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false },
        { ok: true, extra: 1 },
      ).errors.join(' '),
    ).toContain('未知字段');

    const missingOutput = {
      ...spec,
      nodes: [{ id: 'work', type: 'agent', role: 'worker', task: '输出对象', contract: 'special_result' }],
    };
    const missingResult = validateWorkflowSpec(missingOutput);
    expect(missingResult.valid).toBe(false);
    expect(missingResult.errors.join(' ')).toContain('自定义契约');
  });

  it('rejects tool nodes using non-deterministic tools and keeps template metadata in sync', () => {
    const invalidSpec = {
      specVersion: 1,
      id: 'bad-tool-node',
      name: '非法 tool 节点',
      roles: [],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [
        { id: 't', type: 'tool', tool: 'glob', outputs: ['out'], config: { params: { pattern: '*' } } },
      ],
      edges: [],
      entry: 't',
      limits: { maxNodeExecutions: 5 },
    };
    const result = validateWorkflowSpec(invalidSpec);
    expect(result.valid).toBe(false);
    expect(result.errors.join(' ')).toContain('确定性工具节点仅支持');

    for (const id of BUILTIN_TEMPLATE_IDS) {
      const spec = getBuiltinTemplate(id)!;
      const meta = BUILTIN_TEMPLATE_META[id];
      expect(
        meta.nodes.map((node) => ({
          id: node.id,
          type: node.type,
          ...(node.role !== undefined ? { role: node.role } : {}),
        })),
      ).toEqual(
        spec.nodes.map((node) => ({
          id: node.id,
          type: node.type,
          ...('role' in node && typeof node.role === 'string' ? { role: node.role } : {}),
        })),
      );
    }
  });
});

describe('review regressions: child budget, child approval interrupts and apply_patch deletion', () => {
  it('restores capped child budget on crash recovery and charges the shared parent ledger', async () => {
    const env = setupEnv();
    const childSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'three-step-child',
      name: '三步子流程',
      roles: [{ id: 'reviewer', prompt: '审查', tools: ['read_file'], permissions: 'auto' }],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        review_result: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: { findings: [], summary: '' },
        },
        review_result2: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: { findings: [], summary: '' },
        },
      },
      nodes: [
        { id: 'prepare', type: 'gate', condition: 'always' },
        {
          id: 'step1',
          type: 'agent',
          role: 'reviewer',
          task: '第一步审查',
          inputs: ['requirement'],
          outputs: ['review_result'],
          contract: 'review_result',
        },
        {
          id: 'step2',
          type: 'agent',
          role: 'reviewer',
          task: '第二步审查',
          inputs: ['review_result'],
          outputs: ['review_result2'],
          contract: 'review_result',
        },
      ],
      edges: [
        { from: 'prepare', to: 'step1' },
        { from: 'step1', to: 'step2' },
      ],
      entry: 'prepare',
      limits: { maxNodeExecutions: 10, maxSteps: 20, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
    const parentSpec = parseWorkflowSpec(
      {
      specVersion: 1,
      id: 'budget-parent',
      name: '预算恢复父级',
      roles: [{ id: 'reviewer', prompt: '审查', tools: ['read_file'], permissions: 'auto' }],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        review_result: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: { findings: [], summary: '' },
        },
      },
      nodes: [
        {
          id: 'sub',
          type: 'subworkflow',
          specRef: 'three-step-child',
          inputs: ['requirement'],
          outputs: ['review_result'],
          config: { budget: { maxNodeExecutions: 2 } },
        },
      ],
      edges: [],
      entry: 'sub',
      limits: {
        maxNodeExecutions: 10,
        maxSteps: 20,
        maxToolRounds: 5,
        maxTotalTokens: 100_000,
        maxSubworkflowDepth: 2,
        maxDepth: 2,
      },
      },
      { knownTemplates: { 'three-step-child': childSpec } },
    );
    const parentRunId = 'r-20260101-c001';
    const model = new ScriptedChatModel([
      { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/a.ts' } }] },
      { content: fence({ findings: [], summary: 'step1 完成' }) },
      { content: fence({ findings: [], summary: 'step2 完成' }) },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    let crash = true;
    const toolOverrides = {
      read_file: async () => {
        if (crash) {
          crash = false;
          throw new CrashSignalError('crash inside budgeted child');
        }
        return { ok: true, content: 'export const a = 1;' };
      },
    };
    const knownTemplates = { 'three-step-child': childSpec };
    const resolveTemplate = (id: string) =>
      id === 'three-step-child' ? childSpec : getBuiltinTemplate(id);
    await expect(
      runWorkflow({
        spec: parentSpec,
        input: { requirement: '检查说明' },
        owner: env.owner,
        core,
        runsRoot: env.runsRoot,
        runId: parentRunId,
        toolOverrides,
        knownTemplates,
        resolveTemplate,
      }),
    ).rejects.toBeInstanceOf(CrashSignalError);
    const ledgerBefore = env.owner
      .prepare(
        "SELECT node_executions FROM budget_ledger WHERE run_id = ? AND scope_kind = 'run' AND scope_id = 'root'",
      )
      .get(parentRunId) as { node_executions: number };
    expect(ledgerBefore.node_executions).toBe(1);

    const continued = await continueWorkflow({
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: parentRunId,
      toolOverrides,
      knownTemplates,
      resolveTemplate,
    });
    expect(continued.status).toBe('budget_exhausted');
    // step2 never reached the model: restored cap stopped it before execution.
    expect(model.callCount).toBe(2);
    const ledgerAfter = env.owner
      .prepare(
        "SELECT node_executions FROM budget_ledger WHERE run_id = ? AND scope_kind = 'run' AND scope_id = 'root'",
      )
      .get(parentRunId) as { node_executions: number };
    expect(ledgerAfter.node_executions).toBeGreaterThanOrEqual(ledgerBefore.node_executions + 2);
  });

  it('does not double-charge a restored capped child when a completed worklog re-runs the same attempt', async () => {
    const env = setupEnv();
    const childSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'crash-window-child',
      name: '崩溃窗口子流程',
      roles: [{ id: 'reviewer', prompt: '审查', tools: [], permissions: 'auto' }],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        out_a: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        out_b: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        {
          id: 'step-a',
          type: 'agent',
          role: 'reviewer',
          task: '第一步审查',
          inputs: ['requirement'],
          outputs: ['out_a'],
        },
        {
          id: 'step-b',
          type: 'agent',
          role: 'reviewer',
          task: '第二步审查',
          inputs: ['out_a'],
          outputs: ['out_b'],
        },
      ],
      edges: [{ from: 'step-a', to: 'step-b' }],
      entry: 'step-a',
      limits: { maxNodeExecutions: 4, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
    const parentSpec = parseWorkflowSpec(
      {
        specVersion: 1,
        id: 'crash-window-parent',
        name: '崩溃窗口父级',
        roles: [],
        state: {
          requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
          out_b: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        },
        nodes: [
          {
            id: 'sub',
            type: 'subworkflow',
            specRef: 'crash-window-child',
            inputs: ['requirement'],
            outputs: ['out_b'],
            config: { budget: { maxNodeExecutions: 2 } },
          },
        ],
        edges: [],
        entry: 'sub',
        limits: {
          maxNodeExecutions: 10,
          maxSteps: 20,
          maxToolRounds: 5,
          maxTotalTokens: 100_000,
          maxSubworkflowDepth: 2,
          maxDepth: 2,
        },
      },
      { knownTemplates: { 'crash-window-child': childSpec } },
    );
    const model = new ScriptedChatModel([
      { content: 'step-a 完成' },
      { content: 'step-b 完成' },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const knownTemplates = { 'crash-window-child': childSpec };
    const resolveTemplate = (id: string) =>
      id === 'crash-window-child' ? childSpec : getBuiltinTemplate(id);
    const parentRunId = 'r-20260101-c006';
    let crash = true;
    await expect(
      runWorkflow({
        spec: parentSpec,
        input: { requirement: '检查说明' },
        owner: env.owner,
        core,
        runsRoot: env.runsRoot,
        runId: parentRunId,
        testHooks: {
          afterAttemptWorkLog: ({ nodeId }) => {
            if (crash && nodeId === 'step-a') {
              crash = false;
              throw new CrashSignalError('crash between worklog and attempt completion');
            }
          },
        },
        knownTemplates,
        resolveTemplate,
      }),
    ).rejects.toBeInstanceOf(CrashSignalError);
    const childRows = env.owner
      .prepare('SELECT id, status FROM runs WHERE parent_run_id = ?')
      .all(parentRunId) as Array<{ id: string; status: string }>;
    expect(childRows).toHaveLength(1);
    const childRunId = childRows[0]!.id;
    const childAttempt = env.owner
      .prepare('SELECT status FROM node_attempts WHERE run_id = ? AND node_id = ?')
      .get(childRunId, 'step-a') as { status: string };
    expect(childAttempt.status).toBe('started');
    const childWorkLog = env.owner
      .prepare('SELECT outcome FROM work_logs WHERE run_id = ? AND attempt_key = ?')
      .get(childRunId, 'step-a@1@1') as { outcome: string } | undefined;
    expect(childWorkLog?.outcome).toBe('completed');

    const continued = await continueWorkflow({
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: parentRunId,
      knownTemplates,
      resolveTemplate,
    });
    expect(continued.status).toBe('completed');
    expect(model.callCount).toBe(2);
    const childAfter = env.owner
      .prepare('SELECT status FROM runs WHERE id = ?')
      .get(childRunId) as { status: string };
    expect(childAfter.status).toBe('completed');
    const ledger = env.owner
      .prepare(
        "SELECT node_executions FROM budget_ledger WHERE run_id = ? AND scope_kind = 'run' AND scope_id = 'root'",
      )
      .get(parentRunId) as { node_executions: number };
    expect(ledger.node_executions).toBe(3);
  });

  it('propagates a child subworkflow human_approval interrupt and resumes both runs', async () => {
    const env = setupEnv();
    const childSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'child-approval',
      name: '子审批',
      roles: [],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        note: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        {
          id: 'approve',
          type: 'human_approval',
          prompt: '子流程是否继续？',
          config: { approvalKind: 'manual', autoPolicy: 'never' },
        },
      ],
      edges: [],
      entry: 'approve',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
    const parentSpec = parseWorkflowSpec(
      {
      specVersion: 1,
      id: 'parent-approval-sub',
      name: '父引用子审批',
      roles: [],
      state: { requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [{ id: 'sub', type: 'subworkflow', specRef: 'child-approval', inputs: ['requirement'] }],
      edges: [],
      entry: 'sub',
      limits: {
        maxNodeExecutions: 5,
        maxSteps: 10,
        maxToolRounds: 5,
        maxTotalTokens: 100_000,
        maxSubworkflowDepth: 2,
        maxDepth: 2,
      },
      },
      { knownTemplates: { 'child-approval': childSpec } },
    );
    const core = createFakeCoreRuntime({ llm: new ScriptedChatModel([]), appHome: env.dir });
    const knownTemplates = { 'child-approval': childSpec };
    const resolveTemplate = (id: string) =>
      id === 'child-approval' ? childSpec : getBuiltinTemplate(id);
    const parentRunId = 'r-20260101-c002';
    const interrupted = await runWorkflow({
      spec: parentSpec,
      input: { requirement: '测试' },
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: parentRunId,
      interactionMode: 'interactive',
      knownTemplates,
      resolveTemplate,
    });
    expect(interrupted.status).toBe('interrupted');
    expect(interrupted.interrupt?.nodeId).toBe('sub');
    expect(interrupted.interrupt?.value).toMatchObject({
      kind: 'approval',
      prompt: '子流程是否继续？',
    });
    const approvals = new ApprovalService(env.owner);
    const parentApprovalRows = approvals
      .listByRun(parentRunId)
      .filter((row) => row.status === 'pending' && row.kind === 'human_approval');
    expect(parentApprovalRows).toHaveLength(1);
    expect(parentApprovalRows[0]).toBeDefined();
    const childRows = env.owner
      .prepare('SELECT id, status FROM runs WHERE parent_run_id = ?')
      .all(parentRunId) as Array<{ id: string; status: string }>;
    expect(childRows).toHaveLength(1);
    expect(childRows[0]?.status).toBe('interrupted');

    const resumed = await resumeWorkflow({
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: parentRunId,
      resumeValue: { decision: 'approve', reason: '同意' },
      interactionMode: 'interactive',
      knownTemplates,
      resolveTemplate,
    });
    expect(resumed.status).toBe('completed');
    const childAfter = env.owner
      .prepare('SELECT status FROM runs WHERE id = ?')
      .get(childRows[0]!.id) as { status: string };
    expect(childAfter.status).toBe('completed');
    expect(approvals.listByRun(parentRunId).every((row) => row.status === 'approved')).toBe(true);
    const childApprovals = approvals.listByRun(childRows[0]!.id);
    expect(childApprovals.length).toBeGreaterThan(0);
    expect(childApprovals.every((row) => row.status === 'approved')).toBe(true);
    const finalSubLog = resumed.workLogs.find(
      (log) => log.nodeId === 'sub' && log.outcome === 'completed',
    );
    expect(finalSubLog?.approvalIds).toContain(parentApprovalRows[0]!.id);
  });

  it('keeps replayed child approval ids in the parent final worklog across two approvals', async () => {
    const env = setupEnv();
    const childSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'child-two-approvals',
      name: '子双审批',
      roles: [],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        {
          id: 'approve-a',
          type: 'human_approval',
          prompt: '第一次审批？',
          config: { approvalKind: 'manual', autoPolicy: 'never' },
        },
        {
          id: 'approve-b',
          type: 'human_approval',
          prompt: '第二次审批？',
          config: { approvalKind: 'manual', autoPolicy: 'never' },
        },
      ],
      edges: [{ from: 'approve-a', to: 'approve-b' }],
      entry: 'approve-a',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
    const parentSpec = parseWorkflowSpec(
      {
        specVersion: 1,
        id: 'parent-two-approvals',
        name: '父引用子双审批',
        roles: [],
        state: { requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
        nodes: [
          {
            id: 'sub',
            type: 'subworkflow',
            specRef: 'child-two-approvals',
            inputs: ['requirement'],
          },
        ],
        edges: [],
        entry: 'sub',
        limits: {
          maxNodeExecutions: 5,
          maxSteps: 10,
          maxToolRounds: 5,
          maxTotalTokens: 100_000,
          maxSubworkflowDepth: 2,
          maxDepth: 2,
        },
      },
      { knownTemplates: { 'child-two-approvals': childSpec } },
    );
    const core = createFakeCoreRuntime({ llm: new ScriptedChatModel([]), appHome: env.dir });
    const knownTemplates = { 'child-two-approvals': childSpec };
    const resolveTemplate = (id: string) =>
      id === 'child-two-approvals' ? childSpec : getBuiltinTemplate(id);
    const parentRunId = 'r-20260101-c005';
    const approvals = new ApprovalService(env.owner);
    const first = await runWorkflow({
      spec: parentSpec,
      input: { requirement: '测试' },
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: parentRunId,
      interactionMode: 'interactive',
      knownTemplates,
      resolveTemplate,
    });
    expect(first.status).toBe('interrupted');
    expect(first.interrupt?.value).toMatchObject({ prompt: '第一次审批？' });
    const rowA = approvals
      .listByRun(parentRunId)
      .find((row) => row.kind === 'human_approval' && row.status === 'pending');
    expect(rowA).toBeDefined();

    const second = await resumeWorkflow({
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: parentRunId,
      resumeValue: { decision: 'approve', reason: '第一次同意' },
      interactionMode: 'interactive',
      knownTemplates,
      resolveTemplate,
    });
    expect(second.status).toBe('interrupted');
    expect(second.interrupt?.value).toMatchObject({ prompt: '第二次审批？' });
    const parentRows = approvals
      .listByRun(parentRunId)
      .filter((row) => row.kind === 'human_approval');
    expect(parentRows).toHaveLength(2);
    const rowB = parentRows.find((row) => row.id !== rowA!.id && row.status === 'pending');
    expect(rowB).toBeDefined();

    const done = await resumeWorkflow({
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: parentRunId,
      resumeValue: { decision: 'approve', reason: '第二次同意' },
      interactionMode: 'interactive',
      knownTemplates,
      resolveTemplate,
    });
    expect(done.status).toBe('completed');
    const finalSubLog = done.workLogs.find(
      (log) => log.nodeId === 'sub' && log.outcome === 'completed',
    );
    expect(finalSubLog?.approvalIds).toEqual(
      expect.arrayContaining([rowA!.id, rowB!.id]),
    );
  });

  it('propagates a plan child human_approval interrupt and resumes both runs', async () => {
    const env = setupEnv();
    const childSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'plan-approval-child',
      name: '计划子审批',
      roles: [],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        {
          id: 'approve',
          type: 'human_approval',
          prompt: '计划子流程是否继续？',
          config: { approvalKind: 'manual', autoPolicy: 'never' },
        },
      ],
      edges: [],
      entry: 'approve',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
    const base = structuredClone(getBuiltinTemplate('chat-session')!) as WorkflowSpec & {
      orchestration?: NonNullable<WorkflowSpec['orchestration']>;
    };
    const parentSpec = parseWorkflowSpec(
      {
        ...base,
        id: 'plan-approval-parent',
        name: '计划审批父流程',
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
        orchestration: {
          ...base.orchestration!,
          allowedTemplates: ['plan-approval-child'],
          allowedNodeTypes: [],
          allowedNodes: [],
        },
      },
      { knownTemplates: { 'plan-approval-child': childSpec } },
    );
    const model = new ScriptedChatModel([
      {
        content: fence({
          kind: 'run_template',
          template: 'plan-approval-child',
          params: { requirement: '子流程需求' },
          rationale: '用户要求受限计划',
        }),
      },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const knownTemplates = { 'plan-approval-child': childSpec };
    const resolveTemplate = (id: string) =>
      id === 'plan-approval-child' ? childSpec : getBuiltinTemplate(id);
    const parentRunId = 'r-20260101-c004';
    const approvalProvider = () => ({ decision: 'approve' as const, reason: '同意计划', actor: 'user' });
    const interrupted = await runWorkflow({
      spec: parentSpec,
      input: { user_message: '帮我处理' },
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: parentRunId,
      interactionMode: 'interactive',
      approvalProvider,
      knownTemplates,
      resolveTemplate,
    });
    expect(interrupted.status).toBe('interrupted');
    expect(interrupted.interrupt?.nodeId).toBe('orchestrator');
    expect(interrupted.interrupt?.value).toMatchObject({
      kind: 'approval',
      prompt: '计划子流程是否继续？',
    });
    const records = listPlanRecords(env.owner, parentRunId);
    expect(records).toHaveLength(1);
    const childRunId = records[0]!.childRunId!;
    const childBefore = env.owner
      .prepare('SELECT status FROM runs WHERE id = ?')
      .get(childRunId) as { status: string };
    expect(childBefore.status).toBe('interrupted');

    const resumed = await resumeWorkflow({
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: parentRunId,
      resumeValue: { decision: 'approve', reason: '同意子审批' },
      interactionMode: 'interactive',
      approvalProvider,
      knownTemplates,
      resolveTemplate,
    });
    expect(resumed.status).toBe('completed');
    expect(listPlanRecords(env.owner, parentRunId)[0]).toMatchObject({
      status: 'executed',
      childRunId,
    });
    const childAfter = env.owner
      .prepare('SELECT status FROM runs WHERE id = ?')
      .get(childRunId) as { status: string };
    expect(childAfter.status).toBe('completed');
    expect(model.callCount).toBe(1);
    const parentApprovalRow = new ApprovalService(env.owner)
      .listByRun(parentRunId)
      .find((row) => row.kind === 'human_approval');
    expect(parentApprovalRow).toBeDefined();
    const finalPlanLog = resumed.workLogs.find(
      (log) => log.nodeId === 'orchestrator' && log.outcome === 'completed',
    );
    expect(finalPlanLog?.approvalIds).toContain(parentApprovalRow!.id);
  });

  it('restores tokens settled before a child approval interrupt from the interrupted worklog', async () => {
    const env = setupEnv();
    const grandchildSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'budget-interrupt-grandchild',
      name: '预算中断孙流程',
      roles: [],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        {
          id: 'approve',
          type: 'human_approval',
          prompt: '预算孙流程是否继续？',
          config: { approvalKind: 'manual', autoPolicy: 'never' },
        },
      ],
      edges: [],
      entry: 'approve',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
    const base = structuredClone(getBuiltinTemplate('chat-session')!) as WorkflowSpec & {
      orchestration?: NonNullable<WorkflowSpec['orchestration']>;
    };
    const childSpec = parseWorkflowSpec(
      {
        ...base,
        id: 'budget-interrupt-child',
        name: '预算中断子流程',
        roles: [
          ...base.roles,
          { id: 'reviewer', prompt: '审查', tools: [], permissions: 'auto' as const },
        ],
        state: {
          ...base.state,
          note: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        },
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
          {
            id: 'after',
            type: 'agent',
            role: 'reviewer',
            task: '最终总结',
            inputs: ['requirement'],
            outputs: ['note'],
          },
        ],
        edges: [{ from: 'orchestrator', to: 'after' }],
        entry: 'orchestrator',
        orchestration: {
          ...base.orchestration!,
          allowedTemplates: ['budget-interrupt-grandchild'],
          allowedNodeTypes: [],
          allowedNodes: [],
          maxPlanBudget: { maxTokens: 500, maxToolRounds: 5, maxNodeExecutions: 5 },
        },
      },
      { knownTemplates: { 'budget-interrupt-grandchild': grandchildSpec } },
    );
    const parentSpec = parseWorkflowSpec(
      {
        specVersion: 1,
        id: 'budget-interrupt-parent',
        name: '预算中断父流程',
        roles: [],
        state: {
          requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
          user_message: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
          note: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        },
        nodes: [
          {
            id: 'sub',
            type: 'subworkflow',
            specRef: 'budget-interrupt-child',
            inputs: ['requirement', 'user_message'],
            outputs: ['note'],
            config: { budget: { maxTokens: 2_500 } },
          },
        ],
        edges: [],
        entry: 'sub',
        limits: {
          maxNodeExecutions: 10,
          maxSteps: 20,
          maxToolRounds: 10,
          maxTotalTokens: 100_000,
          maxSubworkflowDepth: 2,
          maxDepth: 2,
        },
      },
      {
        knownTemplates: {
          'budget-interrupt-child': childSpec,
          'budget-interrupt-grandchild': grandchildSpec,
        },
      },
    );
    const model = new ScriptedChatModel([
      {
        content: fence({
          kind: 'run_template',
          template: 'budget-interrupt-grandchild',
          params: { requirement: '子流程需求' },
          rationale: '需要审批',
        }),
        usage: { inputTokens: 1_000, outputTokens: 500 },
      },
      { content: '最终总结完成', usage: { inputTokens: 1_000, outputTokens: 500 } },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const knownTemplates = {
      'budget-interrupt-child': childSpec,
      'budget-interrupt-grandchild': grandchildSpec,
    };
    const resolveTemplate = (id: string) =>
      knownTemplates[id as keyof typeof knownTemplates] ?? getBuiltinTemplate(id);
    const parentRunId = 'r-20260101-c017';
    const approvalProvider = () => ({ decision: 'approve' as const, reason: '同意计划', actor: 'user' });
    const interrupted = await runWorkflow({
      spec: parentSpec,
      input: { requirement: '测试预算', user_message: '帮我处理' },
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: parentRunId,
      interactionMode: 'interactive',
      approvalProvider,
      knownTemplates,
      resolveTemplate,
    });
    expect(interrupted.status, JSON.stringify(interrupted.error)).toBe('interrupted');
    const childRows = env.owner
      .prepare('SELECT id, status FROM runs WHERE parent_run_id = ?')
      .all(parentRunId) as Array<{ id: string; status: string }>;
    expect(childRows).toHaveLength(1);
    const childRunId = childRows[0]!.id;
    expect(childRows[0]?.status).toBe('interrupted');
    const interruptedRows = env.owner
      .prepare("SELECT record_json FROM work_logs WHERE run_id = ? AND outcome = 'interrupted'")
      .all(childRunId) as Array<{ record_json: string }>;
    const interruptedRecord = interruptedRows
      .map((row) => JSON.parse(row.record_json) as { nodeId?: string; budgetDelta?: { spentTokens?: number } })
      .find((record) => record.nodeId === 'orchestrator');
    expect(interruptedRecord).toBeDefined();
    expect(interruptedRecord?.budgetDelta?.spentTokens).toBe(1_500);

    const resumed = await resumeWorkflow({
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: parentRunId,
      resumeValue: { decision: 'approve', reason: '同意子审批' },
      interactionMode: 'interactive',
      approvalProvider,
      knownTemplates,
      resolveTemplate,
    });
    // Without restoring the 1500 tokens settled before the interrupt, the
    // second LLM call would fit inside the 2500 child cap and complete.
    expect(resumed.status).toBe('budget_exhausted');
    expect(model.callCount).toBe(2);
  });

  it('bounds read_file even when startLine/endLine range is requested', async () => {
    const env = setupEnv();
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'read-range-bound',
      name: '有界范围读取',
      roles: [
        { id: 'coder', prompt: '编码', tools: ['write_file', 'read_file'], permissions: 'auto' },
      ],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        note: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        {
          id: 'code',
          type: 'agent',
          role: 'coder',
          task: '写入并读取大文件',
          inputs: ['requirement'],
          outputs: ['note'],
        },
      ],
      edges: [],
      entry: 'code',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 6, maxTotalTokens: 100_000 },
    });
    const bigContent = `${'A'.repeat(100_000)}\nMARKER\n`;
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          { id: 'w1', name: 'write_file', arguments: { path: 'big.txt', content: bigContent } },
        ],
      },
      {
        toolCalls: [
          { id: 'r1', name: 'read_file', arguments: { path: 'big.txt', startLine: 2, endLine: 2 } },
        ],
      },
      { content: '完成' },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const result = await runWorkflow({
      spec,
      input: { requirement: '读取大文件' },
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-c018',
    });
    expect(result.status).toBe('completed');
    const thirdRequest = model.requests[2] ?? [];
    const toolMessages = thirdRequest.filter((message) => message.role === 'tool');
    const readResult = toolMessages[toolMessages.length - 1];
    expect(readResult).toBeDefined();
    expect(readResult!.content).not.toContain('MARKER');
    expect(readResult!.content).toContain('文件过大');
  });

  it('blocks timestamped /dev/null deletion patches from the agent apply_patch tool', async () => {
    const env = setupEnv();
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'apply-patch-delete-guard',
      name: '补丁删除拦截',
      roles: [
        {
          id: 'coder',
          prompt: '编码',
          tools: ['read_file', 'write_file', 'apply_patch'],
          permissions: 'auto',
        },
      ],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        code_v1: { reducer: { kind: 'replace' }, type: 'ref', initial: null },
      },
      nodes: [
        {
          id: 'encode',
          type: 'agent',
          role: 'coder',
          task: '写文件',
          inputs: ['requirement'],
          outputs: ['code_v1'],
          contract: 'code_result',
        },
      ],
      edges: [],
      entry: 'encode',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          {
            id: 'w1',
            name: 'write_file',
            arguments: { path: 'src/a.ts', content: 'export const a = 1;\n' },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: 'p1',
            name: 'apply_patch',
            arguments: {
              patch: ['--- a/src/a.ts', '+++ /dev/null\t2026-01-01 00:00:00', ''].join('\n'),
            },
          },
        ],
      },
      { content: fence({ files: [{ path: 'src/a.ts' }], summary: '完成' }) },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const result = await runWorkflow({
      spec,
      input: { requirement: '写文件' },
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-c003',
    });
    expect(result.status).toBe('completed');
    const log = result.workLogs.find((item) => item.nodeId === 'encode')!;
    expect(log.toolEvents.find((event) => event.callId === 'p1')?.status).toBe('error');
    expect(result.versions.map((version) => version.versionName)).toEqual(['code_v1']);
    expect(fs.existsSync(path.join(result.runDir, 'workspace', 'code_v1', 'src', 'a.ts'))).toBe(
      true,
    );
  });
});

describe('Engine control hardening: locks, child provenance, redaction, base refs', () => {
  const lockApprovalSpec = () =>
    parseWorkflowSpec({
      specVersion: 1,
      id: 'lock-approval',
      name: '锁审批',
      roles: [],
      nodes: [
        {
          id: 'approve',
          type: 'human_approval',
          prompt: '是否继续？',
          config: { approvalKind: 'manual', autoPolicy: 'never' },
        },
      ],
      edges: [],
      entry: 'approve',
      limits: { maxNodeExecutions: 5, maxSteps: 10 },
    });

  it('re-validates run state under the exclusive lock for run/resume/continue', async () => {
    const env = setupEnv();
    const core = createFakeCoreRuntime({ llm: new ScriptedChatModel([]), appHome: env.dir });
    const runId = 'r-20260101-d001';
    const spec = lockApprovalSpec();

    // runWorkflow: another writer creates run.json between precheck and lock.
    const originalAcquire = RunLockService.prototype.acquire;
    let spy = vi
      .spyOn(RunLockService.prototype, 'acquire')
      .mockImplementation(function (
        this: RunLockService,
        id: string,
        ownerId: string,
        ttl?: number,
      ) {
        if (id === runId) {
          const runDir = path.join(env.runsRoot, id);
          fs.mkdirSync(runDir, { recursive: true });
          fs.writeFileSync(
            path.join(runDir, 'run.json'),
            JSON.stringify({
              recordVersion: 1,
              id,
              kind: 'run',
              status: 'completed',
              specId: 'lock-approval',
              specHash: 'sha256:other',
              startedAt: '2026-01-01T00:00:00.000Z',
            }),
          );
        }
        return originalAcquire.call(this, id, ownerId, ttl);
      });
    try {
      await expect(
        runWorkflow({
          spec,
          owner: env.owner,
          core,
          runsRoot: env.runsRoot,
          runId,
          interactionMode: 'interactive',
        }),
      ).rejects.toThrow(/已存在/);
    } finally {
      spy.mockRestore();
    }

    const interruptedId = 'r-20260101-d002';
    const interrupted = await runWorkflow({
      spec,
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: interruptedId,
      interactionMode: 'interactive',
    });
    expect(interrupted.status).toBe('interrupted');
    const markCompletedOnAcquire = () =>
      vi
        .spyOn(RunLockService.prototype, 'acquire')
        .mockImplementation(function (
          this: RunLockService,
          id: string,
          ownerId: string,
          ttl?: number,
        ) {
          if (id === interruptedId) {
            const runFile = path.join(env.runsRoot, id, 'run.json');
            const record = JSON.parse(fs.readFileSync(runFile, 'utf8')) as Record<string, unknown>;
            record.status = 'completed';
            fs.writeFileSync(runFile, JSON.stringify(record));
          }
          return originalAcquire.call(this, id, ownerId, ttl);
        });
    spy = markCompletedOnAcquire();
    try {
      await expect(
        resumeWorkflow({
          owner: env.owner,
          core,
          runsRoot: env.runsRoot,
          runId: interruptedId,
          resumeValue: 'approve',
          interactionMode: 'interactive',
        }),
      ).rejects.toThrow(/状态为 completed/);
    } finally {
      spy.mockRestore();
    }
    // Restore interrupted state to test continue's under-lock re-read.
    const runFile = path.join(env.runsRoot, interruptedId, 'run.json');
    const restored = JSON.parse(fs.readFileSync(runFile, 'utf8')) as Record<string, unknown>;
    restored.status = 'interrupted';
    fs.writeFileSync(runFile, JSON.stringify(restored));
    spy = markCompletedOnAcquire();
    try {
      await expect(
        continueWorkflow({
          owner: env.owner,
          core,
          runsRoot: env.runsRoot,
          runId: interruptedId,
          interactionMode: 'interactive',
        }),
      ).rejects.toMatchObject({ name: 'RunControlError', code: 'conflict' });
    } finally {
      spy.mockRestore();
    }
    const restored2 = JSON.parse(fs.readFileSync(runFile, 'utf8')) as Record<string, unknown>;
    restored2.status = 'interrupted';
    fs.writeFileSync(runFile, JSON.stringify(restored2));

    // Concurrent resumes: one holds the lock, the other conflicts instead of
    // double-resuming.
    const results = await Promise.allSettled([
      resumeWorkflow({
        owner: env.owner,
        core,
        runsRoot: env.runsRoot,
        runId: interruptedId,
        resumeValue: 'approve',
        interactionMode: 'interactive',
      }),
      resumeWorkflow({
        owner: env.owner,
        core,
        runsRoot: env.runsRoot,
        runId: interruptedId,
        resumeValue: 'approve',
        interactionMode: 'interactive',
      }),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      name: 'RunControlError',
      code: 'conflict',
    });
  });

  it('validates child run specHash, provenance and state snapshot before reuse', async () => {
    const env = setupEnv();
    const parentSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'child-parent',
      name: '父流程',
      roles: [],
      nodes: [{ id: 'g', type: 'gate', condition: 'always' }],
      edges: [],
      entry: 'g',
      limits: { maxNodeExecutions: 2 },
    });
    const childSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'child-spec',
      name: '子流程',
      roles: [],
      nodes: [{ id: 'g', type: 'gate', condition: 'always' }],
      edges: [],
      entry: 'g',
      limits: { maxNodeExecutions: 2 },
    });
    const parentRunId = 'r-20260101-e000';
    const childRunId = 'r-20260101-e001';
    const parentRunDir = path.join(env.runsRoot, parentRunId);
    fs.mkdirSync(parentRunDir, { recursive: true });
    const core = createFakeCoreRuntime({ llm: new ScriptedChatModel([]), appHome: env.dir });
    const bundle = createWorkflowHost({
      owner: env.owner,
      core,
      runId: parentRunId,
      runDir: parentRunDir,
      runsRoot: env.runsRoot,
      spec: parentSpec,
      specHash: computeSpecHash(parentSpec),
    });
    const budget = new SharedBudgetLedger(env.owner, parentRunId, { maxTokens: 100_000 });
    const request = {
      kind: 'plan' as const,
      runId: childRunId,
      spec: childSpec,
      parentRunId,
      depth: 1,
      budget,
      provenance: {
        parentRunId,
        parentSpecHash: computeSpecHash(parentSpec),
        planRecordId: 'pl_child01',
        depth: 1,
      },
    };
    const first = await bundle.host.executeChildRun(request);
    expect(first.status).toBe('completed');
    const reused = await bundle.host.executeChildRun(request);
    expect(reused.status).toBe('completed');

    const runFile = path.join(env.runsRoot, childRunId, 'run.json');
    const stateFile = path.join(env.runsRoot, childRunId, 'state.json');
    const originalRun = fs.readFileSync(runFile, 'utf8');
    const originalState = fs.readFileSync(stateFile, 'utf8');
    const mutateRun = (patch: Record<string, unknown>) => {
      const record = JSON.parse(originalRun) as Record<string, unknown>;
      fs.writeFileSync(runFile, JSON.stringify({ ...record, ...patch }));
    };
    mutateRun({ specHash: 'sha256:wrong-spec' });
    await expect(bundle.host.executeChildRun(request)).rejects.toMatchObject({
      code: 'child_run_spec_mismatch',
    });
    fs.writeFileSync(runFile, originalRun);
    mutateRun({ parentSpecHash: 'sha256:wrong-parent' });
    await expect(bundle.host.executeChildRun(request)).rejects.toMatchObject({
      code: 'child_run_provenance_mismatch',
    });
    fs.writeFileSync(runFile, originalRun);
    const state = JSON.parse(originalState) as Record<string, unknown>;
    fs.writeFileSync(stateFile, JSON.stringify({ ...state, specHash: 'sha256:wrong-state' }));
    await expect(bundle.host.executeChildRun(request)).rejects.toMatchObject({
      code: 'child_run_state_mismatch',
    });
    fs.rmSync(stateFile);
    await expect(bundle.host.executeChildRun(request)).rejects.toMatchObject({
      code: 'child_run_state_invalid',
    });
    fs.writeFileSync(stateFile, originalState);
    const final = await bundle.host.executeChildRun(request);
    expect(final.status).toBe('completed');
  });

  it('redacts and truncates engine errors written to run.json, state and events', async () => {
    const env = setupEnv();
    const secret = 'sk-fake1234567890';
    const longMessage = `provider leaked ${secret} ${'y'.repeat(4000)}`;
    const model = new ScriptedChatModel([
      { error: { code: 'provider_error', message: longMessage, retryable: false } },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'redact-errors',
      name: '错误脱敏',
      roles: [{ id: 'worker', prompt: '工作', tools: [], permissions: 'auto' }],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [
        { id: 'work', type: 'agent', role: 'worker', task: '工作', outputs: ['out'] },
      ],
      edges: [],
      entry: 'work',
      limits: { maxNodeExecutions: 3, maxTotalTokens: 100_000 },
    });
    const result = await runWorkflow({
      spec,
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-e010',
    });
    expect(result.status).toBe('failed');
    const runJson = fs.readFileSync(path.join(result.runDir, 'run.json'), 'utf8');
    const stateJson = fs.readFileSync(path.join(result.runDir, 'state.json'), 'utf8');
    const logLines = fs
      .readFileSync(path.join(result.runDir, 'log.jsonl'), 'utf8')
      .trim()
      .split('\n');
    for (const text of [runJson, stateJson, ...logLines]) {
      expect(text).not.toContain(secret);
    }
    const runRecord = JSON.parse(runJson) as { error?: { message?: string } };
    expect(runRecord.error?.message).toContain('sk-***');
    expect(runRecord.error?.message?.length ?? 0).toBeLessThan(2200);
    const stateRecord = JSON.parse(stateJson) as {
      state?: { error?: { message?: string } };
    };
    expect(stateRecord.state?.error?.message).toContain('sk-***');
    expect(stateRecord.state?.error?.message?.length ?? 0).toBeLessThan(2200);
    const failedEvent = logLines
      .map((line) => JSON.parse(line) as { type?: string; data?: { error?: { message?: string } } })
      .find((entry) => entry.type === 'node.failed');
    expect(failedEvent?.data?.error?.message).not.toContain(secret);
  });

  it('verifies version row/disk integrity even when the state ref omits sha256', async () => {
    const makeSpec = () =>
      parseWorkflowSpec({
        specVersion: 1,
        id: 'base-ref-check',
        name: '基线校验',
        roles: [{ id: 'reviewer', prompt: '审查', tools: ['read_file'], permissions: 'auto' }],
        state: {
          requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
          code_ref: { reducer: { kind: 'replace' }, type: 'ref', initial: null },
          review_result: {
            reducer: { kind: 'replace' },
            type: 'findings',
            initial: { findings: [], summary: '' },
          },
        },
        nodes: [
          {
            id: 'review',
            type: 'agent',
            role: 'reviewer',
            task: '审查',
            inputs: ['code_ref', 'requirement'],
            outputs: ['review_result'],
            contract: 'review_result',
          },
        ],
        edges: [],
        entry: 'review',
        limits: { maxNodeExecutions: 3, maxToolRounds: 5, maxTotalTokens: 50_000 },
      });
    const seedRun = (runId: string) => {
      const env = setupEnv();
      const runDir = path.join(env.runsRoot, runId);
      fs.mkdirSync(runDir, { recursive: true });
      const store = new VersionStore({ runDir, runId, owner: env.owner });
      store.seedVersionFromEntries({
        targetName: 'code_base',
        entries: [{ path: 'src/a.ts', content: Buffer.from('export const a = 1;\n') }],
        idempotencyKey: `seed:${runId}`,
      });
      const spec = makeSpec();
      const specHash = computeSpecHash(spec);
      const model = new ScriptedChatModel([
        { content: fence({ findings: [], summary: '已检查内联需求' }) },
      ]);
      const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
      const bundle = createWorkflowHost({
        owner: env.owner,
        core,
        runId,
        runDir,
        runsRoot: env.runsRoot,
        spec,
        specHash,
      });
      return { env, bundle, spec, state: createInitialState(spec, {
        requirement: '审查\n```ts\nexport const a = 1;\n```',
        code_ref: { kind: 'version', ref: 'code_base' },
      }), model };
    };

    const ok = seedRun('r-20260101-e020');
    const delta = await createNodeExecutors(ok.bundle.host)[ok.spec.nodes[0]!.id]!({
      node: ok.spec.nodes[0]!,
      spec: ok.spec,
      state: ok.state,
    });
    expect(delta.review_result).toBeDefined();
    expect(ok.model.callCount).toBe(1);

    const tampered = seedRun('r-20260101-e021');
    tampered.env.owner
      .prepare('UPDATE code_versions SET fingerprint = ? WHERE run_id = ? AND version_name = ?')
      .run('sha256:tampered', 'r-20260101-e021', 'code_base');
    await expect(
      createNodeExecutors(tampered.bundle.host)[tampered.spec.nodes[0]!.id]!({
        node: tampered.spec.nodes[0]!,
        spec: tampered.spec,
        state: tampered.state,
      }),
    ).rejects.toThrow(/fingerprint 与 manifest 不一致|索引指纹与磁盘 manifest 不一致|sha256 与磁盘 manifest 不一致/);
    expect(tampered.model.callCount).toBe(0);
  });
});
