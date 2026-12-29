import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_ROLE_TOOLS,
  BUILTIN_TEMPLATE_IDS,
  BUILTIN_TEMPLATE_META,
  CrashSignalError,
  RoleMemoryService,
  RunLockService,
  ScriptedChatModel,
  SessionService,
  closeAllSqliteOwners,
  continueWorkflow,
  createFakeCoreRuntime,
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
