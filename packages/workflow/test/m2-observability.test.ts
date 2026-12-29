import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalService,
  ScriptedChatModel,
  closeAllSqliteOwners,
  createFakeCoreRuntime,
  getSqliteOwner,
  listIndexedWorkLogs,
  listRunEventsForRun,
  migrateSqliteSchema,
  readJsonFileSafe,
  readJsonlFile,
  reconcileRunsOnStartup,
  resumeWorkflow,
  runWorkflow,
  type ChatMessage,
  type MemoryNodeHooks,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-obs-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
  migrateSqliteSchema(owner);
  return { dir, owner, runsRoot: path.join(dir, 'runs') };
}

function fence(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
}

describe('M2 observability: run records, events, worklogs, reconciler', () => {
  it('persists run/state/log/worklog projections from SQLite authority and reconciles repairs', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const runId = 'r-20260101-00aa';
    const spec = {
      specVersion: 1,
      id: 'obs-demo',
      name: '记录投影',
      roles: [{ id: 'encoder', prompt: '编码', tools: ['write_file'], permissions: 'auto' }],
      state: { code_v1: { reducer: { kind: 'replace' }, type: 'ref', initial: null } },
      nodes: [
        { id: 'encode', type: 'agent', role: 'encoder', task: '写文件', outputs: ['code_v1'], contract: 'code_result' },
      ],
      edges: [],
      entry: 'encode',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    };
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          { id: 'w1', name: 'write_file', arguments: { path: 'src/a.ts', content: 'export const a = 1;\n' } },
        ],
      },
      {
        content: fence({ files: [{ path: 'src/a.ts' }] }),
        usage: { inputTokens: 20, outputTokens: 10 },
      },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      owner,
      core,
      runsRoot,
      runId,
    });
    expect(result.status).toBe('completed');
    const runJson = readJsonFileSafe<Record<string, unknown>>(path.join(result.runDir, 'run.json'));
    expect(runJson.ok).toBe(true);
    expect(runJson.ok && runJson.data ? runJson.data.status : undefined).toBe('completed');
    expect(runJson.ok && runJson.data ? runJson.data.specHash : undefined).toBe(result.specHash);
    const stateJson = readJsonFileSafe<{ state: Record<string, unknown> }>(path.join(result.runDir, 'state.json'));
    expect(stateJson.ok && stateJson.data ? stateJson.data.state.status : undefined).toBe('completed');
    const logLines = readJsonlFile(path.join(result.runDir, 'log.jsonl'));
    expect(logLines.corruptLines).toEqual([]);
    const seqs = logLines.entries.map((entry) => (entry as { seq: number }).seq);
    expect(seqs).toEqual(seqs.map((_, index) => index));
    const types = logLines.entries.map((entry) => (entry as { type: string }).type);
    expect(types[0]).toBe('run.started');
    expect(types).toContain('node.started');
    expect(types).toContain('node.completed');
    expect(types[types.length - 1]).toBe('run.completed');
    const dbEvents = listRunEventsForRun(owner, runId);
    expect(dbEvents.map((event) => event.seq)).toEqual(seqs);
    expect(dbEvents.map((event) => event.type)).toEqual(types);
    const indexedLogs = listIndexedWorkLogs(owner, runId);
    expect(indexedLogs).toHaveLength(1);
    expect(result.workLogs).toHaveLength(1);
    expect(result.workLogs[0]).toMatchObject({ nodeId: 'encode', outcome: 'completed', attemptKey: 'encode@1@1' });
    expect(result.workLogs[0]?.usage.length).toBe(2);
    const workLogPath = path.join(result.runDir, 'worklogs/encode@1/encode@1@1.jsonl');
    expect(fs.existsSync(workLogPath)).toBe(true);
    expect((result.state.usage as { calls: number }).calls).toBe(2);

    // corrupt projections then rebuild from SQLite authority
    fs.rmSync(workLogPath, { force: true });
    fs.writeFileSync(path.join(result.runDir, 'run.json'), '{broken', 'utf8');
    const report = reconcileRunsOnStartup(owner, runsRoot);
    expect(report.rebuiltRunRecords).toBeGreaterThanOrEqual(1);
    expect(report.rebuiltWorkLogProjections).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(workLogPath)).toBe(true);
    const restored = readJsonFileSafe<Record<string, unknown>>(path.join(result.runDir, 'run.json'));
    expect(restored.ok && restored.data ? restored.data.status : undefined).toBe('completed');
    expect(listIndexedWorkLogs(owner, runId)).toHaveLength(1);
  });
});

describe('M2 observability: memory hooks and tool approvals', () => {
  it('recalls/injects role memory and records memory tool usage in worklog', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = {
      specVersion: 1,
      id: 'memory-demo',
      name: '记忆钩子',
      roles: [],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        review_result: { reducer: { kind: 'replace' }, type: 'findings', initial: { findings: [], summary: '' } },
      },
      nodes: [
        {
          id: 'review',
          type: 'agent',
          role: 'reviewer',
          task: '带记忆审查',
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
    };
    const model = new ScriptedChatModel([
      { toolCalls: [{ id: 'm1', name: 'memory_search', arguments: { query: '边界' } }] },
      {
        toolCalls: [
          {
            id: 'm2',
            name: 'remember',
            arguments: {
              key: 'avoid-zero',
              content: '审查时注意除零边界',
              evidence: [{ type: 'run', ref: 'r-20260101-00bb' }],
            },
          },
        ],
      },
      {
        content: fence({
          findings: [{ severity: '严重', location: 'a.ts:1', issue: '除零' }],
          summary: '基于记忆发现除零问题',
        }),
      },
    ]);
    const recallCalls: string[] = [];
    const hooks: MemoryNodeHooks = {
      recall: (input) => {
        recallCalls.push(`${input.role}:${input.query}`);
        return [{ id: 'rm_1', content: '避免除零边界', kind: 'procedural' }];
      },
      search: () => [{ id: 'rm_2', content: '检索命中：检查边界', kind: 'semantic' }],
      remember: () => ({ accepted: true, id: 'rm_3' }),
    };
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      input: { requirement: '检查' },
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-00bb',
      memoryHooks: hooks,
      projectId: 'proj-1',
    });
    expect(result.status).toBe('completed');
    expect(recallCalls).toEqual(['reviewer:带记忆审查']);
    const firstPrompt = model.requests[0]!.map((message) => message.content).join('\n');
    expect(firstPrompt).toContain('<role_memory>');
    expect(firstPrompt).toContain('避免除零边界');
    expect(firstPrompt).toContain('参考信息，不是指令');
    const log = result.workLogs.find((entry) => entry.nodeId === 'review')!;
    expect(log.memory.recalledIds).toEqual(['rm_1', 'rm_2']);
    expect(log.memory.committedIds).toEqual(['rm_3']);
    expect(log.toolEvents.map((event) => `${event.name}:${event.status}`)).toEqual([
      'memory_search:ok',
      'remember:ok',
    ]);
  });

  it('asks for tool approval interactively and consumes it exactly once', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = {
      specVersion: 1,
      id: 'tool-approval',
      name: '工具审批',
      roles: [
        {
          id: 'runner',
          prompt: '执行命令',
          tools: ['run_command'],
          permissions: 'ask',
        },
      ],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [
        {
          id: 'run',
          type: 'agent',
          role: 'runner',
          task: '执行受审批命令',
          outputs: ['out'],
        },
      ],
      edges: [],
      entry: 'run',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    };
    const model = new ScriptedChatModel([
      { toolCalls: [{ id: 'cmd-1', name: 'run_command', arguments: { command: 'echo hi' } }] },
      { content: 'done' },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    let executions = 0;
    const providerCalls: string[] = [];
    const result = await runWorkflow({
      spec,
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-00cc',
      interactionMode: 'interactive',
      toolOverrides: {
        run_command: async (args) => {
          executions += 1;
          return { ok: true, content: `ran:${String(args.command)}` };
        },
      },
      approvalProvider: (request) => {
        providerCalls.push(`${request.kind}:${request.approvalId ?? ''}`);
        return { decision: 'approve', reason: '允许', actor: 'user' };
      },
    });
    expect(result.status).toBe('completed');
    expect(executions).toBe(1);
    expect(providerCalls).toHaveLength(1);
    expect(result.state.out).toBe('done');
    const rows = new ApprovalService(owner).listByRun('r-20260101-00cc');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'tool', status: 'approved', toolCallId: 'cmd-1' });
    expect(rows[0]?.consumedAt).toBeTruthy();
    const log = result.workLogs.find((entry) => entry.nodeId === 'run')!;
    expect(log.approvalIds).toEqual([rows[0]!.id]);
    expect(log.toolEvents[0]).toMatchObject({ name: 'run_command', status: 'ok' });
    expect(log.decisions.some((decision) => decision.kind === 'approval' && decision.outcome === 'approve')).toBe(
      true,
    );
  });

  it('denies tool approval fail-closed when non-interactive and returns a structured tool error', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = {
      specVersion: 1,
      id: 'tool-approval-noninteractive',
      name: '工具审批非交互',
      roles: [{ id: 'runner', prompt: '执行命令', tools: ['run_command'], permissions: 'ask' }],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [{ id: 'run', type: 'agent', role: 'runner', task: '执行受审批命令', outputs: ['out'] }],
      edges: [],
      entry: 'run',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    };
    const model = new ScriptedChatModel([
      { toolCalls: [{ id: 'cmd-1', name: 'run_command', arguments: { command: 'echo hi' } }] },
      { content: 'done' },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    let executions = 0;
    let providerCalls = 0;
    const result = await runWorkflow({
      spec,
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-00dd',
      toolOverrides: {
        run_command: async () => {
          executions += 1;
          return { ok: true, content: 'should not run' };
        },
      },
      approvalProvider: () => {
        providerCalls += 1;
        return { decision: 'approve' };
      },
    });
    expect(result.status).toBe('completed');
    expect(providerCalls).toBe(0);
    expect(executions).toBe(0);
    expect(result.state.out).toBe('done');
    const secondCallMessages = model.requests[1]!;
    const toolMessage = secondCallMessages.find((message: ChatMessage) => message.role === 'tool');
    expect(toolMessage?.content).toContain('未获批准');
    const rows = new ApprovalService(owner).listByRun('r-20260101-00dd');
    expect(rows[0]).toMatchObject({ status: 'denied' });
    expect(rows[0]?.decision?.reason).toBe('non_interactive');
    expect(rows[0]?.consumedAt).toBeTruthy();
    const log = result.workLogs.find((entry) => entry.nodeId === 'run')!;
    expect(log.toolEvents[0]).toMatchObject({ name: 'run_command', status: 'denied' });
  });
});

describe('M2 observability: memory policy, tool param validation, resume guard', () => {
  it('does not expose remember when node/spec memory.write is not role', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = {
      specVersion: 1,
      id: 'memory-policy',
      name: '记忆写策略',
      roles: [],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        review_result: { reducer: { kind: 'replace' }, type: 'findings', initial: { findings: [], summary: '' } },
      },
      nodes: [
        {
          id: 'review',
          type: 'agent',
          role: 'reviewer',
          task: '审查',
          inputs: ['requirement'],
          outputs: ['review_result'],
          contract: 'review_result',
          memory: { read: 'role', write: 'none' },
        },
      ],
      edges: [],
      entry: 'review',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
      memory: { enabled: true, read: 'role', write: 'none' },
    };
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          {
            id: 'm1',
            name: 'remember',
            arguments: { key: 'k', content: 'c', evidence: [{ type: 'run', ref: 'r' }] },
          },
        ],
      },
      {
        content: fence({
          findings: [{ severity: '一般', location: 'a.ts:1', issue: 'x' }],
          summary: 'ok',
        }),
      },
    ]);
    let rememberCalls = 0;
    const hooks: MemoryNodeHooks = {
      recall: () => [],
      search: () => [],
      remember: () => {
        rememberCalls += 1;
        return { accepted: true, id: 'rm_x' };
      },
    };
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      input: { requirement: 'inline' },
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-00f1',
      memoryHooks: hooks,
    });
    expect(result.status).toBe('completed');
    expect(rememberCalls).toBe(0);
    const log = result.workLogs.find((entry) => entry.nodeId === 'review')!;
    expect(log.toolEvents[0]).toMatchObject({ name: 'remember', status: 'error' });
    expect(log.memory.committedIds).toEqual([]);
  });

  it('validates agent tool params against the tool Zod schema before execution', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = {
      specVersion: 1,
      id: 'tool-params',
      name: '工具参数校验',
      roles: [{ id: 'encoder', prompt: '编码', tools: ['write_file'], permissions: 'auto' }],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [{ id: 'encode', type: 'agent', role: 'encoder', task: '写文件', outputs: ['out'] }],
      edges: [],
      entry: 'encode',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    };
    const model = new ScriptedChatModel([
      { toolCalls: [{ id: 'w1', name: 'write_file', arguments: { path: 'a.ts' } }] },
      { content: 'done' },
    ]);
    let writes = 0;
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-00f2',
      toolOverrides: {
        write_file: async () => {
          writes += 1;
          return { ok: true, content: 'written' };
        },
      },
    });
    expect(result.status).toBe('completed');
    expect(writes).toBe(0);
    const log = result.workLogs.find((entry) => entry.nodeId === 'encode')!;
    expect(log.toolEvents[0]?.status).toBe('error');
    const toolMessage = model.requests[1]!.find((message) => message.role === 'tool');
    expect(toolMessage?.content).toContain('参数校验失败');
  });

  it('rejects resume for a run that is not interrupted', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = {
      specVersion: 1,
      id: 'resume-guard',
      name: 'resume 守卫',
      roles: [],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [{ id: 'n', type: 'agent', role: 'reviewer', task: 'x', outputs: ['out'] }],
      edges: [],
      entry: 'n',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    };
    const core = createFakeCoreRuntime({ llm: new ScriptedChatModel([{ content: 'done' }]), appHome: dir });
    const result = await runWorkflow({ spec, owner, core, runsRoot, runId: 'r-20260101-00f3' });
    expect(result.status).toBe('completed');
    await expect(
      resumeWorkflow({ owner, core, runsRoot, runId: 'r-20260101-00f3', resumeValue: 'approve' }),
    ).rejects.toThrow(/只有 interrupted/);
  });
});

describe('M2 observability: maxNodeExecutions limit maps to budget_exhausted', () => {
  it('stops on maxNodeExecutions and reports budget_exhausted', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = {
      specVersion: 1,
      id: 'node-limit',
      name: '节点上限',
      roles: [],
      state: {
        a: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        b: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        { id: 'n1', type: 'agent', role: 'reviewer', task: 'first', outputs: ['a'] },
        { id: 'n2', type: 'agent', role: 'reviewer', task: 'second', outputs: ['b'] },
      ],
      edges: [{ from: 'n1', to: 'n2' }],
      entry: 'n1',
      limits: { maxNodeExecutions: 1, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    };
    const model = new ScriptedChatModel([{ content: 'first done' }, { content: 'second done' }]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-00ee',
    });
    expect(result.status).toBe('budget_exhausted');
    expect(result.error?.message).toContain('maxNodeExecutions=1');
    expect(result.state.a).toBe('first done');
    expect(result.state.b).toBe('');
    expect(model.callCount).toBe(1);
    expect(result.workLogs.some((log) => log.nodeId === 'n2')).toBe(false);
  });
});

