import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalService,
  AttemptWorkspace,
  DeletionApprovalService,
  ScriptedChatModel,
  ScriptedModelError,
  VersionStore,
  closeAllSqliteOwners,
  createFakeCoreRuntime,
  getBuiltinTemplate,
  getSqliteOwner,
  migrateSqliteSchema,
  parseWorkflowSpec,
  resumeWorkflow,
  runWorkflow,
  type ChatMessage,
  type ChatModelInvokeOptions,
  type ChatModelPort,
  type ChatModelResponse,
  type CoreRuntimePort,
  type ScriptedModelStep,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-runtime-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
  migrateSqliteSchema(owner);
  return { dir, owner, runsRoot: path.join(dir, 'runs') };
}

function fence(value: unknown): string {
  return `完成。\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;
}

function taskText(messages: readonly ChatMessage[]): string {
  return messages
    .filter((message) => message.role === 'user')
    .map((message) => message.content)
    .join('\n');
}

function deletionSpec() {
  return parseWorkflowSpec({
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
          findings: [{ id: 'f-1', severity: '严重', location: 'old.txt:1', issue: '应删除旧文件' }],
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
  });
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

describe('M2 runtime: contract retry & evidence gate', () => {
  it('retries contract violations once, marks failed attempt abandoned and excludes it from context', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'retry-demo',
      name: '重试演示',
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
          task: '检查需求',
          inputs: ['requirement'],
          outputs: ['review_result'],
          contract: 'review_result',
        },
      ],
      edges: [],
      entry: 'review',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
    const model = new ScriptedChatModel([
      { content: '没有 JSON 围栏' },
      {
        content: fence({
          findings: [{ severity: '一般', location: 'a.ts:1', issue: '边界问题' }],
          summary: '检查完成',
        }),
      },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      input: { requirement: '检查所有文件' },
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-0001',
    });
    expect(result.status).toBe('completed');
    expect(model.callCount).toBe(2);
    const retryPrompt = model.requests[1]!.map((message) => message.content).join('\n');
    expect(retryPrompt).not.toContain('没有 JSON 围栏');
    expect(retryPrompt).toContain('<contract_errors>');
    expect(retryPrompt).toContain('contract_violation');
    expect(result.state.blockingCount).toBe(1);
    const reviewLogs = result.workLogs.filter((log) => log.nodeId === 'review');
    expect(reviewLogs.map((log) => log.attemptKey).sort()).toEqual(['review@1@1', 'review@1@2']);
    expect(reviewLogs.find((log) => log.attemptKey === 'review@1@1')?.outcome).toBe('abandoned');
    expect(reviewLogs.find((log) => log.attemptKey === 'review@1@1')?.error?.category).toBe('contract');
    expect(reviewLogs.find((log) => log.attemptKey === 'review@1@2')?.outcome).toBe('completed');

    const messageRows = owner
      .prepare('SELECT attempt_key, status FROM node_messages WHERE context_key = ? ORDER BY id')
      .all('r-20260101-0001:review') as Array<{ attempt_key: string; status: string }>;
    const firstAttemptRows = messageRows.filter((row) => row.attempt_key === 'review@1@1');
    const secondAttemptRows = messageRows.filter((row) => row.attempt_key === 'review@1@2');
    expect(firstAttemptRows.length).toBeGreaterThan(0);
    expect(firstAttemptRows.every((row) => row.status === 'abandoned')).toBe(true);
    expect(secondAttemptRows.every((row) => row.status === 'committed')).toBe(true);
    const context = new VersionStore({ runDir: result.runDir, runId: 'r-20260101-0001', owner });
    void context;
  });

  it('rejects empty findings without evidence and fails after retry exhaustion', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'evidence-demo',
      name: '证据门禁',
      roles: [],
      state: {
        code_ref: { reducer: { kind: 'replace' }, type: 'ref', initial: null },
        review_result: { reducer: { kind: 'replace' }, type: 'findings', initial: { findings: [], summary: '' } },
      },
      nodes: [
        {
          id: 'review',
          type: 'agent',
          role: 'reviewer',
          task: '审查代码引用',
          inputs: ['code_ref'],
          outputs: ['review_result'],
          contract: 'review_result',
        },
      ],
      edges: [],
      entry: 'review',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
    const model = new ScriptedChatModel([
      { content: fence({ findings: [], summary: '看起来没问题' }) },
      { content: fence({ findings: [], summary: '还是没有读文件' }) },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      input: { code_ref: { kind: 'version', ref: 'code_v1' } },
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-0002',
    });
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('contract_violation');
    expect(result.error?.message).toContain('缺少执行证据');
    expect(result.state.error).toMatchObject({ code: 'contract_violation' });
    expect(model.callCount).toBe(2);
    const logs = result.workLogs.filter((log) => log.nodeId === 'review');
    expect(logs.map((log) => log.outcome).sort()).toEqual(['abandoned', 'failed']);
  });
});

describe('M2 runtime: deletion approvals', () => {
  it('applies an approved deletion exactly once in a new version', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const model = deletionModel();
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: dir });
    const requests: UserApprovalRequest[] = [];
    const result = await runWorkflow({
      spec: deletionSpec(),
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-0003',
      interactionMode: 'interactive',
      approvalProvider: (request) => {
        requests.push(request);
        return { decision: 'approve', reason: '确认删除', actor: 'user' };
      },
    });
    expect(result.status).toBe('completed');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ kind: 'deletion', path: 'old.txt', reason: '冗余旧文件' });
    expect(requests[0]?.sha256).toMatch(/^sha256:/);
    expect(requests[0]?.size).toBe('legacy file\n'.length);
    expect(result.versions.map((v) => v.versionName)).toEqual(['code_v1', 'code_v2']);
    expect(fs.existsSync(path.join(result.runDir, 'workspace/code_v1/old.txt'))).toBe(true);
    expect(fs.existsSync(path.join(result.runDir, 'workspace/code_v2/old.txt'))).toBe(false);
    expect(fs.existsSync(path.join(result.runDir, 'workspace/code_v2/main.ts'))).toBe(true);
    expect(result.state.code_v1).toMatchObject({ kind: 'version', ref: 'code_v2' });
    expect((result.state.fixes as { fixes: unknown[] }).fixes).toEqual([
      { finding_id: 'f-1', status: 'fixed', note: '删除旧文件' },
    ]);
    expect((result.state.fixes as { deleted?: string[] }).deleted).toEqual(['old.txt']);
    expect(result.state.fixRounds).toBe(1);

    const deletions = new DeletionApprovalService(owner);
    const rows = deletions.listByRun('r-20260101-0003');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'approved', appliedVersion: 'code_v2', nodeId: 'fix', path: 'old.txt' });
    expect(rows[0]?.appliedAt).toBeTruthy();
    expect(rows[0]?.decision?.reason).toBe('确认删除');
    // repeated decision/application is idempotent (exactly once)
    expect(deletions.decide(rows[0]!.id, { decision: 'deny' }).alreadyDecided).toBe(true);
    expect(deletions.markApplied(rows[0]!.id, 'code_v3')).toBe(false);
    expect(result.versions).toHaveLength(2);
    void ApprovalService;
  });

  it('denies a deletion, marks the fix item skipped with a note and leaves findings/versions intact', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const model = deletionModel();
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec: deletionSpec(),
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-0004',
      interactionMode: 'interactive',
      approvalProvider: () => ({ decision: 'deny', reason: '不能删除', actor: 'user' }),
    });
    expect(result.status).toBe('completed');
    expect(result.versions.map((v) => v.versionName)).toEqual(['code_v1']);
    expect(fs.existsSync(path.join(result.runDir, 'workspace/code_v1/old.txt'))).toBe(true);
    expect(fs.existsSync(path.join(result.runDir, 'workspace/code_v2'))).toBe(false);
    const fixes = (result.state.fixes as { fixes: Array<{ status: string; note: string }> }).fixes;
    expect(fixes[0]?.status).toBe('skipped');
    expect(fixes[0]?.note).toContain('删除未获批准');
    expect(fixes[0]?.note).toContain('不能删除');
    expect((result.state.review_result as { findings: unknown[] }).findings).toHaveLength(1);
    const rows = new DeletionApprovalService(owner).listByRun('r-20260101-0004');
    expect(rows[0]).toMatchObject({ status: 'denied' });
    expect(rows[0]?.decision?.reason).toBe('不能删除');
  });

  it('fails closed on deletion approvals in non-interactive mode with no pending rows', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const core = createFakeCoreRuntime({ llm: deletionModel(), appHome: dir });
    let providerCalled = 0;
    const result = await runWorkflow({
      spec: deletionSpec(),
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-0005',
      approvalProvider: () => {
        providerCalled += 1;
        return { decision: 'approve' };
      },
    });
    expect(result.status).toBe('completed');
    expect(providerCalled).toBe(0);
    const rows = new DeletionApprovalService(owner).listByRun('r-20260101-0005');
    expect(rows[0]).toMatchObject({ status: 'denied' });
    expect(rows[0]?.decision?.reason).toBe('non_interactive');
    expect(rows.every((row) => row.status !== 'pending')).toBe(true);
    const fixes = (result.state.fixes as { fixes: Array<{ status: string; note: string }> }).fixes;
    expect(fixes[0]?.status).toBe('skipped');
    expect(fixes[0]?.note).toContain('non_interactive');
  });
});

function approvalSpec() {
  return parseWorkflowSpec({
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
  });
}

describe('M2 runtime: human_approval', () => {
  it('fails closed on human_approval in non-interactive mode and routes via onDeny', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const model = new ScriptedChatModel([{ content: 'denied-result' }]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec: approvalSpec(),
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-0006',
    });
    expect(result.status).toBe('completed');
    expect(result.state.approvalDecision).toBe('deny');
    expect(result.state.result).toBe('denied-result');
    const rows = new ApprovalService(owner).listByRun('r-20260101-0006');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'human_approval', status: 'denied' });
    expect(rows[0]?.decision?.reason).toBe('non_interactive');
    expect(rows[0]?.consumedAt).toBeTruthy();
  });

  it('interrupts interactively, persists the approval resource and resumes on approve/deny', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const approvedModel = new ScriptedChatModel([{ content: 'approved-result' }]);
    const core = createFakeCoreRuntime({ llm: approvedModel, appHome: dir });
    const runId = 'r-20260101-0007';
    const interrupted = await runWorkflow({
      spec: approvalSpec(),
      owner,
      core,
      runsRoot,
      runId,
      interactionMode: 'interactive',
    });
    expect(interrupted.status).toBe('interrupted');
    expect(interrupted.interrupt?.nodeId).toBe('approve');
    expect(interrupted.interrupt?.value).toMatchObject({ kind: 'approval', nodeId: 'approve', prompt: '是否继续？' });
    expect(approvedModel.callCount).toBe(0);
    const pending = new ApprovalService(owner).listByRun(runId);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.status).toBe('pending');

    const resumed = await resumeWorkflow({
      owner,
      core,
      runsRoot,
      runId,
      resumeValue: { decision: 'approve', reason: '可以继续' },
      interactionMode: 'interactive',
    });
    expect(resumed.status).toBe('completed');
    expect(resumed.state.approvalDecision).toBe('approve');
    expect(resumed.state.result).toBe('approved-result');
    const decided = new ApprovalService(owner).listByRun(runId);
    expect(decided[0]).toMatchObject({ status: 'approved' });
    expect(decided[0]?.decision?.reason).toBe('可以继续');
    expect(decided[0]?.consumedAt).toBeTruthy();

    // deny path
    const deniedModel = new ScriptedChatModel([{ content: 'denied-result' }]);
    const denyCore = createFakeCoreRuntime({ llm: deniedModel, appHome: dir });
    const denyRunId = 'r-20260101-0008';
    const denyInterrupted = await runWorkflow({
      spec: approvalSpec(),
      owner,
      core: denyCore,
      runsRoot,
      runId: denyRunId,
      interactionMode: 'interactive',
    });
    expect(denyInterrupted.status).toBe('interrupted');
    const denyResumed = await resumeWorkflow({
      owner,
      core: denyCore,
      runsRoot,
      runId: denyRunId,
      resumeValue: 'deny',
      interactionMode: 'interactive',
    });
    expect(denyResumed.status).toBe('completed');
    expect(denyResumed.state.approvalDecision).toBe('deny');
    expect(denyResumed.state.result).toBe('denied-result');
  });
});

describe('M2 runtime: subworkflow and parallel review', () => {
  it('runs a subworkflow as a child run sharing budget and maps outputs', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'sub-demo',
      name: '子工作流',
      roles: [],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        review_result: { reducer: { kind: 'replace' }, type: 'findings', initial: { findings: [], summary: '' } },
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
      limits: { maxNodeExecutions: 10, maxSteps: 20, maxToolRounds: 5, maxTotalTokens: 100_000, maxSubworkflowDepth: 2 },
    });
    const model = new ScriptedChatModel([
      {
        content: fence({
          findings: [{ severity: '建议', location: 'x.ts:1', issue: '命名可以更清晰' }],
          summary: '子审查完成',
        }),
      },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      input: { requirement: '内联需求已送达' },
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-0009',
    });
    expect(result.status).toBe('completed');
    expect(result.state.review_result).toMatchObject({
      findings: [{ id: 'f-1', severity: '建议', location: 'x.ts:1', issue: '命名可以更清晰' }],
    });
    const childRow = owner
      .prepare("SELECT id, parent_run_id FROM runs WHERE parent_run_id = ?")
      .get('r-20260101-0009') as { id: string; parent_run_id: string } | undefined;
    expect(childRow?.id).toMatch(/^r-\d{8}-[a-f0-9]{4}$/);
    const subLog = result.workLogs.find((log) => log.nodeId === 'sub');
    expect(subLog?.decisions.some((d) => d.kind === 'subworkflow' && d.detail.includes(childRow!.id))).toBe(true);
    expect((result.state.usage as { calls: number }).calls).toBeGreaterThanOrEqual(1);
  });

  function seedParallelRun() {
    const env = setupEnv();
    const runId = 'r-20260101-000a';
    const runDir = path.join(env.runsRoot, runId);
    fs.mkdirSync(runDir, { recursive: true });
    const store = new VersionStore({ runDir, runId, owner: env.owner });
    const seedWs = new AttemptWorkspace(store, 'seed@1', 'seed@1@1');
    seedWs.write('src/a.ts', 'export function f(x: number) {\n  return x / 0;\n}\n');
    const seeded = seedWs.commit({ commitKey: 'seed:1' });
    expect(seeded.version).toBe('code_v1');
    const counts = new Map<string, number>();
    const handler = (_callIndex: number, messages: readonly ChatMessage[]): ScriptedModelStep => {
      const text = taskText(messages);
      const key = text.includes('正确性视角')
        ? 'correctness'
        : text.includes('安全性视角')
          ? 'security'
          : text.includes('修复合并后的阻塞')
            ? 'fix'
            : 'other';
      const n = counts.get(key) ?? 0;
      counts.set(key, n + 1);
      if (key === 'correctness') {
        if (n % 2 === 0) {
          return { toolCalls: [{ id: `rc${n}`, name: 'read_file', arguments: { path: 'src/a.ts' } }] };
        }
        if (n === 1) {
          return {
            content: fence({
              findings: [
                {
                  severity: '严重',
                  location: 'src/a.ts:2',
                  issue: '除零边界',
                  views: ['correctness'],
                },
              ],
              summary: '正确性审查发现问题',
            }),
          };
        }
        return { content: fence({ findings: [], summary: '正确性复审通过' }) };
      }
      if (key === 'security') {
        if (n % 2 === 0) {
          return { toolCalls: [{ id: `rs${n}`, name: 'read_file', arguments: { path: 'src/a.ts' } }] };
        }
        if (n === 1) {
          return {
            content: fence({
              findings: [
                { severity: '一般', location: 'src/a.ts:2', issue: '除零边界', views: ['security'] },
                { severity: '一般', location: 'src/a.ts:1', issue: '缺少输入校验', views: ['security'] },
              ],
              summary: '安全审查发现问题',
            }),
          };
        }
        return { content: fence({ findings: [], summary: '安全复审通过' }) };
      }
      if (key === 'fix') {
        if (n === 0) {
          return {
            toolCalls: [
              {
                id: 'fix-edit',
                name: 'edit_file',
                arguments: {
                  path: 'src/a.ts',
                  oldText: 'return x / 0;',
                  newText: 'return x / 1;',
                },
              },
            ],
          };
        }
        return {
          content: fence({
            fixes: [
              { finding_id: 'f-1', status: 'fixed', note: '避免除零' },
              { finding_id: 'f-2', status: 'fixed', note: '增加校验' },
            ],
          }),
        };
      }
      return { content: 'unexpected' };
    };
    const model = new ScriptedChatModel(handler);
    const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    return { ...env, runId, seeded, counts, model, core };
  }

  it('merges parallel reviews deterministically with dedupe and combined views (maxIterations=0)', async () => {
    const env = seedParallelRun();
    const result = await runWorkflow({
      spec: getBuiltinTemplate('parallel-review'),
      input: {
        requirement: '实现安全除法',
        maxIterations: 0,
        code_ref: { kind: 'version', ref: 'code_v1', sha256: env.seeded.fingerprint },
      },
      owner: env.owner,
      core: env.core,
      runsRoot: env.runsRoot,
      runId: env.runId,
    });
    expect(result.status).toBe('completed');
    expect(result.state.fixRounds).toBe(0);
    expect(result.state.blockingCount).toBe(2);
    expect(result.versions.map((v) => v.versionName)).toEqual(['code_v1']);
    const reviewed = result.state.review as {
      findings: Array<{ id: string; severity: string; location: string; issue: string; views?: string[] }>;
    };
    expect(reviewed.findings).toHaveLength(2);
    const deduped = reviewed.findings.find((finding) => finding.issue === '除零边界');
    expect(deduped).toMatchObject({
      id: 'f-1',
      severity: '严重',
      location: 'src/a.ts:2',
      views: ['correctness', 'security'],
    });
    expect(reviewed.findings.find((finding) => finding.issue === '缺少输入校验')).toMatchObject({
      id: 'f-2',
      severity: '一般',
    });
    expect(env.counts.get('fix')).toBeUndefined();
  });

  it('runs the parallel review fix loop, propagates code versions and re-reviews clean', async () => {
    const env = seedParallelRun();
    const result = await runWorkflow({
      spec: getBuiltinTemplate('parallel-review'),
      input: {
        requirement: '实现安全除法',
        maxIterations: 1,
        code_ref: { kind: 'version', ref: 'code_v1', sha256: env.seeded.fingerprint },
      },
      owner: env.owner,
      core: env.core,
      runsRoot: env.runsRoot,
      runId: env.runId,
    });
    expect(result.status).toBe('completed');
    expect(result.state.fixRounds).toBe(1);
    expect(result.state.blockingCount).toBe(0);
    expect(result.state.code_ref).toMatchObject({ kind: 'version', ref: 'code_v2' });
    expect(result.versions.map((v) => v.versionName)).toEqual(['code_v1', 'code_v2']);
    expect((result.state.review as { findings: unknown[] }).findings).toEqual([]);
    expect(env.counts.get('correctness')).toBe(4);
    expect(env.counts.get('security')).toBe(4);
    expect(env.counts.get('fix')).toBe(2);
    expect(fs.readFileSync(path.join(result.runDir, 'workspace/code_v2/src/a.ts'), 'utf8')).toContain(
      'x / 1',
    );
  });

  it('propagates a failed child run to the parent run', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'sub-fail-demo',
      name: '子工作流失败传播',
      roles: [],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        review_result: { reducer: { kind: 'replace' }, type: 'findings', initial: { findings: [], summary: '' } },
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
      limits: { maxNodeExecutions: 10, maxSteps: 20, maxToolRounds: 5, maxTotalTokens: 100_000, maxSubworkflowDepth: 2 },
    });
    const model = new ScriptedChatModel([{ content: 'invalid-1' }, { content: 'invalid-2' }]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      input: { requirement: 'inline' },
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-00f0',
    });
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('contract_violation');
    const childRow = owner
      .prepare("SELECT id, status FROM runs WHERE parent_run_id = ?")
      .get('r-20260101-00f0') as { id: string; status: string } | undefined;
    expect(childRow?.status).toBe('failed');
    expect(model.callCount).toBe(2);
  });

});

describe('M2 runtime: budget exhaustion', () => {
  it('aborts non-retryably when settled tokens exceed the shared budget', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'budget-demo',
      name: '预算耗尽',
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
          task: '预算审查',
          inputs: ['requirement'],
          outputs: ['review_result'],
          contract: 'review_result',
          config: { maxToolRounds: 4 },
        },
      ],
      edges: [],
      entry: 'review',
      limits: { maxTotalTokens: 400, maxToolRounds: 10, maxNodeExecutions: 5, maxSteps: 10 },
    });
    const model = new ScriptedChatModel([
      {
        content: fence({
          findings: [{ severity: '一般', location: 'a.ts:1', issue: '问题' }],
          summary: '检查完成',
        }),
        usage: { inputTokens: 350, outputTokens: 200 },
      },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      input: { requirement: '检查' },
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-000b',
    });
    expect(result.status).toBe('budget_exhausted');
    expect(result.error?.code).toBe('budget_exhausted');
    expect(result.error?.retryable).toBe(false);
    expect(model.callCount).toBe(1);
    const logs = result.workLogs.filter((log) => log.nodeId === 'review');
    expect(logs).toHaveLength(1);
    expect(logs[0]?.outcome).toBe('budget_exhausted');
    expect(result.state.status).toBe('budget_exhausted');
    const recordRow = owner
      .prepare('SELECT status, record_json FROM runs WHERE id = ?')
      .get('r-20260101-000b') as { status: string; record_json: string };
    expect(recordRow.status).toBe('budget_exhausted');
    expect(JSON.parse(recordRow.record_json).error.code).toBe('budget_exhausted');
  });

  it('aborts sibling parallel branches when one branch exhausts the shared budget', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'parallel-budget',
      name: '并行预算中止',
      roles: [],
      state: {
        a_out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        b_out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        { id: 'start', type: 'gate', condition: 'always' },
        { id: 'branch_a', type: 'agent', role: 'reviewer', task: 'A branch', outputs: ['a_out'] },
        { id: 'branch_b', type: 'agent', role: 'reviewer', task: 'B branch', outputs: ['b_out'] },
      ],
      edges: [
        { from: 'start', to: 'branch_a' },
        { from: 'start', to: 'branch_b' },
      ],
      entry: 'start',
      limits: { maxTotalTokens: 200, maxNodeExecutions: 10, maxSteps: 20 },
    });
    let bEnteredResolve!: () => void;
    const bEntered = new Promise<void>((resolve) => {
      bEnteredResolve = resolve;
    });
    const inner = new ScriptedChatModel(async (_callIndex, messages) => {
      if (taskText(messages).includes('A branch')) {
        // Ensure the sibling invocation is actually in flight before budget abort.
        await Promise.race([
          bEntered,
          new Promise<void>((resolve) => {
            setTimeout(resolve, 1000);
          }),
        ]);
        return { content: 'A done', usage: { inputTokens: 150, outputTokens: 100 } };
      }
      return { content: 'B done', usage: { inputTokens: 5, outputTokens: 1 } };
    });
    const model: ChatModelPort = {
      modelRef: inner.modelRef,
      model: inner.model,
      invoke(messages: readonly ChatMessage[], options: ChatModelInvokeOptions = {}) {
        if (!taskText(messages).includes('B branch')) return inner.invoke(messages, options);
        bEnteredResolve();
        return new Promise<ChatModelResponse>((resolve, reject) => {
          const signal = options.signal;
          if (signal?.aborted === true) {
            reject(new ScriptedModelError('cancelled', '模型调用已取消', false));
            return;
          }
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            void inner.invoke(messages, options).then(resolve, reject);
          }, 5000);
          function cleanup(): void {
            signal?.removeEventListener('abort', onAbort);
            clearTimeout(timer);
          }
          function onAbort(): void {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new ScriptedModelError('cancelled', '模型调用已取消', false));
          }
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      },
      stream(messages, options) {
        return inner.stream(messages, options);
      },
    };
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-000c',
    });
    expect(result.status).toBe('budget_exhausted');
    expect(result.error?.code).toBe('budget_exhausted');
    expect(result.state.a_out).toBe('');
    expect(result.state.b_out).toBe('');
    const branchLogs = result.workLogs.filter(
      (log) => log.nodeId === 'branch_a' || log.nodeId === 'branch_b',
    );
    expect(branchLogs.length).toBeGreaterThanOrEqual(1);
    expect(branchLogs.every((log) => log.outcome !== 'completed')).toBe(true);
  });
});


describe('M2 runtime: residual hardening fixes', () => {
  it('redacts secrets and truncates errors across run record, events and attempts', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const runId = 'r-20260101-000c';
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'secret-error',
      name: '错误脱敏',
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
          id: 'review',
          type: 'agent',
          role: 'reviewer',
          task: '审查',
          inputs: ['requirement'],
          outputs: ['review_result'],
          contract: 'review_result',
        },
      ],
      edges: [],
      entry: 'review',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
    const model = new ScriptedChatModel([
      {
        error: {
          code: 'auth_failed',
          message: `bad key sk-1234567890 ${'z'.repeat(3000)}`,
          retryable: false,
        },
      },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      input: { requirement: '检查' },
      owner,
      core,
      runsRoot,
      runId,
    });
    expect(result.status).toBe('failed');
    expect(result.error?.message).not.toContain('sk-1234567890');
    expect(result.error?.message).toContain('sk-***');
    expect(result.error?.message.length).toBeLessThan(2100);
    const runJson = fs.readFileSync(path.join(runsRoot, runId, 'run.json'), 'utf8');
    expect(runJson).not.toContain('sk-1234567890');
    expect(runJson).toContain('sk-***');
    const logJson = fs.readFileSync(path.join(runsRoot, runId, 'log.jsonl'), 'utf8');
    expect(logJson).not.toContain('sk-1234567890');
    expect(logJson).toContain('sk-***');
    const attempt = owner
      .prepare('SELECT error_json FROM node_attempts WHERE run_id = ?')
      .get(runId) as { error_json: string };
    expect(attempt.error_json).not.toContain('sk-1234567890');
    expect(attempt.error_json).toContain('sk-***');
  });

  it('rejects over-limit write_file before journaling and bounds read_file reads', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const runId = 'r-20260101-000d';
    const stagingDir = path.join(runsRoot, runId, '.staging', 'encode@1', 'encode@1@1');
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, 'big-read.txt'), 'y'.repeat(100_000));
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'staging-limits',
      name: '暂存限额',
      roles: [
        {
          id: 'encoder',
          prompt: '编码',
          tools: ['read_file', 'write_file'],
          permissions: 'auto',
        },
      ],
      state: {
        code_v1: { reducer: { kind: 'replace' }, type: 'ref', initial: null },
      },
      nodes: [
        {
          id: 'encode',
          type: 'agent',
          role: 'encoder',
          task: '读文件并写入',
          outputs: ['code_v1'],
          contract: 'code_result',
        },
      ],
      edges: [],
      entry: 'encode',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 10, maxTotalTokens: 100_000 },
    });
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          { id: 'r1', name: 'read_file', arguments: { path: 'big-read.txt' } },
          { id: 'w1', name: 'write_file', arguments: { path: 'big.txt', content: 'x'.repeat(300_000) } },
          { id: 'w2', name: 'write_file', arguments: { path: 'small.txt', content: 'ok' } },
        ],
      },
      { content: fence({ files: [{ path: 'small.txt' }] }) },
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
    expect(fs.existsSync(path.join(stagingDir, 'big.txt'))).toBe(false);
    expect(fs.existsSync(path.join(stagingDir, 'small.txt'))).toBe(false);
    const rows = owner
      .prepare('SELECT intent_json, result_json FROM step_journal WHERE run_id = ? AND step_kind = ?')
      .all(runId, 'tool') as Array<{ intent_json: string; result_json: string | null }>;
    expect(rows).toHaveLength(2);
    const intents = rows.map((row) => row.intent_json).join('\n');
    expect(intents).toContain('read_file');
    expect(intents).toContain('small.txt');
    expect(intents).not.toContain('big.txt');
    expect(intents).not.toContain('xxxxxxxxxx');
    const readResult = rows
      .map((row) => (row.result_json === null ? undefined : (JSON.parse(row.result_json) as { content?: string })))
      .find((value) => value?.content?.startsWith('y'));
    expect(readResult?.content).toBeDefined();
    expect(readResult!.content).toContain('已截断');
    expect(readResult!.content!.length).toBeLessThan(20_100);
  });
});
