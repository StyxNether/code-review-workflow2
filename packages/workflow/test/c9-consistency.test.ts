import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ScriptedChatModel,
  closeAllSqliteOwners,
  conditionContextFromState,
  createFakeCoreRuntime,
  decideReviewRoute,
  evaluateNamedCondition,
  getBuiltinTemplate,
  getSqliteOwner,
  mergeFixesStates,
  mergeFindingsReducer,
  mergeFindingsStates,
  mergeUsageStates,
  migrateSqliteSchema,
  parseWorkflowSpec,
  resumeWorkflow,
  runWorkflow,
  sumUsageReducer,
  validateWorkflowSpec,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-c9-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
  migrateSqliteSchema(owner);
  return { dir, owner, runsRoot: path.join(dir, 'runs') };
}

function fence(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
}

function approvalSpec() {
  return parseWorkflowSpec({
    specVersion: 1,
    id: 'approval-worklog-demo',
    name: '人工审批记录演示',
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

describe('C-9: state and semantic consistency', () => {
  it('writes an interrupted WorkLog for human_approval interrupts and keeps the completed record after resume', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const model = new ScriptedChatModel([{ content: 'approved-result' }]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const runId = 'r-20260101-9a01';
    const interrupted = await runWorkflow({
      spec: approvalSpec(),
      owner,
      core,
      runsRoot,
      runId,
      interactionMode: 'interactive',
    });
    expect(interrupted.status).toBe('interrupted');
    const interruptedLogs = interrupted.workLogs.filter((log) => log.nodeId === 'approve');
    expect(interruptedLogs).toHaveLength(1);
    expect(interruptedLogs[0]?.outcome).toBe('interrupted');
    expect(interruptedLogs[0]?.attemptKey).toBe('approve@1@1');

    const resumed = await resumeWorkflow({
      owner,
      core,
      runsRoot,
      runId,
      resumeValue: { decision: 'approve', reason: '可以继续' },
      interactionMode: 'interactive',
    });
    expect(resumed.status).toBe('completed');
    const finalLogs = resumed.workLogs.filter((log) => log.nodeId === 'approve');
    expect(finalLogs.map((log) => log.outcome).sort()).toEqual(['completed', 'interrupted']);
    expect(new Set(finalLogs.map((log) => log.attemptKey))).toEqual(new Set(['approve@1@1']));
    expect(resumed.state.result).toBe('approved-result');
  });

  it('up-to fix contract requires only blocking findings; non-blocking suggestions are optional', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'up-to-fix-scope',
      name: 'up-to 修复范围',
      roles: [],
      state: {
        input_kind: { reducer: { kind: 'replace' }, type: 'string', initial: 'requirement' },
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        code_ref: { reducer: { kind: 'replace' }, type: 'ref' },
        review_result: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: { findings: [], summary: '' },
        },
        fixes: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
      },
      nodes: [
        {
          id: 'review',
          type: 'agent',
          role: 'reviewer',
          task: '审查代码',
          inputs: ['code_ref', 'requirement'],
          outputs: ['review_result'],
          contract: 'review_result',
        },
        { id: 'gate', type: 'gate', condition: 'needs_fix' },
        {
          id: 'fix',
          type: 'agent',
          role: 'fixer',
          task: '修复阻断 findings',
          inputs: ['review_result', 'code_ref'],
          outputs: ['fixes', 'code_ref'],
          contract: 'fix_result',
        },
      ],
      edges: [
        { from: 'review', to: 'gate' },
        { from: 'gate', to: 'fix', when: 'needs_fix' },
        { from: 'fix', to: 'review' },
      ],
      entry: 'review',
      limits: { maxNodeExecutions: 20, maxFixRounds: 2, maxToolRounds: 10, maxTotalTokens: 100_000 },
    });
    const model = new ScriptedChatModel([
      {
        content: fence({
          findings: [
            { severity: '严重', location: 'src/a.ts:2', issue: '逻辑错误', suggestion: '修复逻辑' },
            { severity: '建议', location: 'src/a.ts:1', issue: '命名可改进', suggestion: '重命名' },
          ],
          summary: '发现阻断与建议项',
        }),
      },
      {
        toolCalls: [
          {
            id: 'c1',
            name: 'edit_file',
            arguments: { path: 'src/a.ts', oldText: 'return a - b;', newText: 'return a + b;' },
          },
        ],
      },
      {
        content: fence({
          fixes: [
            { finding_id: 'f-1', status: 'fixed', note: '修复逻辑错误' },
            { finding_id: 'f-2', status: 'skipped', note: '建议项可选，保持现状' },
          ],
        }),
      },
      { content: fence({ findings: [], summary: '已检查修复后的代码' }) },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      input: {
        input_kind: 'requirement',
        requirement: '修复代码\n```ts\nreturn a - b;\n```',
        code_ref: { kind: 'version', ref: 'code_base' },
        maxIterations: 1,
        roundsMode: 'up-to',
      },
      seedFiles: [
        {
          targetName: 'code_base',
          files: [{ path: 'src/a.ts', content: 'export function add(a: number, b: number) {\n  return a - b;\n}\n' }],
        },
      ],
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-9a02',
    });
    expect(result.status).toBe('completed');
    expect(result.state.fixRounds).toBe(1);
    expect(result.state.blockingCount).toBe(0);
    const fixes = result.state.fixes as { fixes: Array<{ finding_id: string; status: string }> };
    // Non-blocking suggestion f-2 is allowed to be covered (skipped) but not required.
    expect(fixes.fixes.map((item) => item.finding_id)).toEqual(['f-1', 'f-2']);
    expect(result.workLogs.filter((log) => log.nodeId === 'fix')).toHaveLength(1);
  });

  it('exact fix contract still requires every finding including non-blocking suggestions', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'exact-fix-scope',
      name: 'exact 修复范围',
      roles: [],
      state: {
        input_kind: { reducer: { kind: 'replace' }, type: 'string', initial: 'requirement' },
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        code_ref: { reducer: { kind: 'replace' }, type: 'ref' },
        review_result: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: { findings: [], summary: '' },
        },
        fixes: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
      },
      nodes: [
        {
          id: 'review',
          type: 'agent',
          role: 'reviewer',
          task: '审查代码',
          inputs: ['code_ref', 'requirement'],
          outputs: ['review_result'],
          contract: 'review_result',
        },
        { id: 'gate', type: 'gate', condition: 'needs_fix' },
        {
          id: 'fix',
          type: 'agent',
          role: 'fixer',
          task: '打磨修复',
          inputs: ['review_result', 'code_ref'],
          outputs: ['fixes', 'code_ref'],
          contract: 'fix_result',
        },
      ],
      edges: [
        { from: 'review', to: 'gate' },
        { from: 'gate', to: 'fix', when: 'needs_fix' },
        { from: 'fix', to: 'review' },
      ],
      entry: 'review',
      limits: { maxNodeExecutions: 20, maxFixRounds: 2, maxToolRounds: 10, maxTotalTokens: 100_000 },
    });
    const findingPayload = {
      findings: [
        { severity: '严重', location: 'src/a.ts:2', issue: '逻辑错误', suggestion: '修复逻辑' },
        { severity: '建议', location: 'src/a.ts:1', issue: '命名可改进', suggestion: '重命名' },
      ],
      summary: '发现阻断与建议项',
    };
    const model = new ScriptedChatModel([
      { content: fence(findingPayload) },
      {
        toolCalls: [
          {
            id: 'c1',
            name: 'edit_file',
            arguments: { path: 'src/a.ts', oldText: 'return a - b;', newText: 'return a + b;' },
          },
        ],
      },
      { content: fence({ fixes: [{ finding_id: 'f-1', status: 'fixed', note: '仅修阻断项' }] }) },
      {
        toolCalls: [
          {
            id: 'c2',
            name: 'edit_file',
            arguments: { path: 'src/a.ts', oldText: 'return a - b;', newText: 'return a + b;' },
          },
        ],
      },
      {
        content: fence({
          fixes: [
            { finding_id: 'f-1', status: 'fixed', note: '修复逻辑' },
            { finding_id: 'f-2', status: 'skipped', note: '保留命名以避免破坏接口' },
          ],
        }),
      },
      { content: fence({ findings: [], summary: '已检查修复后的代码' }) },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      input: {
        input_kind: 'requirement',
        requirement: '修复代码\n```ts\nreturn a - b;\n```',
        code_ref: { kind: 'version', ref: 'code_base' },
        maxIterations: 1,
        roundsMode: 'exact',
      },
      seedFiles: [
        {
          targetName: 'code_base',
          files: [{ path: 'src/a.ts', content: 'export function add(a: number, b: number) {\n  return a - b;\n}\n' }],
        },
      ],
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-9a03',
    });
    expect(result.status).toBe('completed');
    const fixLogs = result.workLogs.filter((log) => log.nodeId === 'fix');
    expect(fixLogs.map((log) => log.outcome)).toEqual(['abandoned', 'completed']);
    expect(fixLogs[0]?.error?.message).toContain('f-2');
    expect(fixLogs[0]?.error?.message).toContain('必需 findings');
    const fixes = result.state.fixes as { fixes: Array<{ finding_id: string }> };
    expect(fixes.fixes.map((item) => item.finding_id)).toEqual(['f-1', 'f-2']);
  });

  it('honours explicit node config.baseVersion over input version inference', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'base-version-config',
      name: '显式基线版本',
      roles: [],
      state: {
        code_old: { reducer: { kind: 'replace' }, type: 'ref' },
        code_new: { reducer: { kind: 'replace' }, type: 'ref' },
        review_result: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: {
            findings: [{ id: 'f-1', severity: '严重', location: 'src/old.txt:1', issue: '旧文件问题' }],
            summary: '预置 finding',
          },
        },
        fixes: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
      },
      nodes: [
        {
          id: 'fix',
          type: 'agent',
          role: 'fixer',
          task: '修复旧基线版本',
          inputs: ['review_result', 'code_old', 'code_new'],
          outputs: ['fixes', 'code_old'],
          contract: 'fix_result',
          config: { baseVersion: 'code_old' },
        },
      ],
      edges: [],
      entry: 'fix',
      limits: { maxNodeExecutions: 5, maxTotalTokens: 50_000 },
    });
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          {
            id: 'c1',
            name: 'edit_file',
            arguments: { path: 'src/old.txt', oldText: 'old', newText: 'fixed' },
          },
        ],
      },
      { content: fence({ fixes: [{ finding_id: 'f-1', status: 'fixed', note: '基于显式基线修复' }] }) },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      input: {
        code_old: { kind: 'version', ref: 'code_old' },
        code_new: { kind: 'version', ref: 'code_new' },
      },
      seedFiles: [
        { targetName: 'code_old', files: [{ path: 'src/old.txt', content: 'old\n' }] },
        { targetName: 'code_new', files: [{ path: 'src/new.txt', content: 'new\n' }] },
      ],
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-9a04',
    });
    expect(result.status).toBe('completed');
    const versionName = result.versions[result.versions.length - 1]!.versionName;
    const files = fs.readdirSync(path.join(result.runDir, 'workspace', versionName, 'src'));
    expect(files).toEqual(['old.txt']);
    expect(
      fs.readFileSync(path.join(result.runDir, 'workspace', versionName, 'src/old.txt'), 'utf8'),
    ).toContain('fixed');

    const invalid = validateWorkflowSpec({
      ...spec,
      nodes: [{ ...spec.nodes[0]!, config: { baseVersion: 'missing_key' } }],
    });
    expect(invalid.valid).toBe(false);
    expect(invalid.errors.join(' ')).toContain('未声明的 state key "missing_key"');
    const wrongType = validateWorkflowSpec({
      ...spec,
      nodes: [{ ...spec.nodes[0]!, config: { baseVersion: 'fixes' } }],
    });
    expect(wrongType.valid).toBe(false);
    expect(wrongType.errors.join(' ')).toContain('必须是 ref 类型');

    // Explicit baseVersion with an unset ref state key fails loudly (no silent fallback).
    const modelMissing = new ScriptedChatModel([]);
    const coreMissing = createFakeCoreRuntime({ llm: modelMissing, appHome: dir });
    const missingResult = await runWorkflow({
      spec,
      input: {
        code_new: { kind: 'version', ref: 'code_new' },
      },
      owner,
      core: coreMissing,
      runsRoot,
      runId: 'r-20260101-9a0b',
    });
    expect(missingResult.status).toBe('failed');
    expect(missingResult.error?.code).toBe('contract_violation');
    expect(missingResult.error?.message).toContain('baseVersion state.code_old 未提供版本引用');
    expect(modelMissing.callCount).toBe(0);
  });

  it('rejects dynamic control-key conflicts across parallel branches and removed maxParallelBranches', () => {
    const base = {
      specVersion: 1,
      id: 'parallel-conflict',
      name: '并行控制键冲突',
      roles: [],
      state: {
        input_kind: { reducer: { kind: 'replace' }, type: 'string', initial: 'requirement' },
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        findings_a: { reducer: { kind: 'replace' }, type: 'findings', initial: { findings: [], summary: '' } },
        findings_b: { reducer: { kind: 'replace' }, type: 'findings', initial: { findings: [], summary: '' } },
        fixes_a: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
        fixes_b: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
      },
      nodes: [
        { id: 'prepare', type: 'gate', condition: 'always' },
        {
          id: 'review_a',
          type: 'agent',
          role: 'reviewer',
          task: '审查 A',
          inputs: ['requirement'],
          outputs: ['findings_a'],
          contract: 'review_result',
        },
        {
          id: 'review_b',
          type: 'agent',
          role: 'reviewer',
          task: '审查 B',
          inputs: ['requirement'],
          outputs: ['findings_b'],
          contract: 'review_result',
        },
        {
          id: 'fix_a',
          type: 'agent',
          role: 'fixer',
          task: '修复 A',
          outputs: ['fixes_a'],
          contract: 'fix_result',
        },
        {
          id: 'fix_b',
          type: 'agent',
          role: 'fixer',
          task: '修复 B',
          outputs: ['fixes_b'],
          contract: 'fix_result',
        },
      ],
      edges: [
        { from: 'prepare', to: 'review_a' },
        { from: 'prepare', to: 'review_b' },
        { from: 'review_a', to: 'fix_a' },
        { from: 'review_b', to: 'fix_b' },
      ],
      entry: 'prepare',
      limits: { maxNodeExecutions: 20, maxSteps: 40, maxToolRounds: 10, maxTotalTokens: 100_000 },
    };
    const reviewConflict = validateWorkflowSpec(base);
    expect(reviewConflict.valid).toBe(false);
    expect(reviewConflict.errors.join(' ')).toContain('blockingCount');
    expect(reviewConflict.errors.join(' ')).toContain('并行分支');

    const fixOnly = {
      ...base,
      nodes: [
        { id: 'prepare', type: 'gate', condition: 'always' },
        ...base.nodes.slice(3),
      ],
      edges: [
        { from: 'prepare', to: 'fix_a' },
        { from: 'prepare', to: 'fix_b' },
      ],
      entry: 'prepare',
      limits: { maxNodeExecutions: 10, maxSteps: 20, maxToolRounds: 10, maxTotalTokens: 100_000 },
      state: { fixes_a: base.state.fixes_a, fixes_b: base.state.fixes_b },
    };
    const fixConflict = validateWorkflowSpec(fixOnly);
    expect(fixConflict.valid).toBe(false);
    expect(fixConflict.errors.join(' ')).toContain('fixRounds');
    expect(fixConflict.errors.join(' ')).toContain('并行分支');

    // The built-in parallel-review template routes both reviewers into a
    // findings merge, so it must remain valid and the merge node owns blockingCount.
    const builtin = getBuiltinTemplate('parallel-review')!;
    expect(validateWorkflowSpec(builtin).valid).toBe(true);

    const removedLimit = validateWorkflowSpec({
      ...base,
      nodes: base.nodes.slice(0, 1),
      edges: [],
      entry: 'prepare',
      state: { input_kind: base.state.input_kind },
      limits: { maxNodeExecutions: 5, maxParallelBranches: 2 },
    });
    expect(removedLimit.valid).toBe(false);
    expect(removedLimit.errors.join(' ')).toContain('maxParallelBranches');

    const parallelOrchestrators = {
      specVersion: 1,
      id: 'parallel-orchestrator-conflict',
      name: '并行编排器冲突',
      roles: [],
      state: {
        user_message: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        route_a: { reducer: { kind: 'replace' }, type: 'route', initial: {} },
        route_b: { reducer: { kind: 'replace' }, type: 'route', initial: {} },
      },
      nodes: [
        { id: 'prepare', type: 'gate', condition: 'always' },
        { id: 'orch_a', type: 'orchestrator', role: 'orchestrator', task: '路由 A', outputs: ['route_a'] },
        { id: 'orch_b', type: 'orchestrator', role: 'orchestrator', task: '路由 B', outputs: ['route_b'] },
      ],
      edges: [
        { from: 'prepare', to: 'orch_a' },
        { from: 'prepare', to: 'orch_b' },
      ],
      entry: 'prepare',
      limits: { maxNodeExecutions: 10, maxSteps: 20, maxTotalTokens: 50_000 },
      orchestration: {
        allowedTemplates: ['single-review'],
        allowedNodeTypes: [],
        allowedNodes: [],
        maxSteps: 1,
        maxDepth: 1,
        maxPlanBudget: { maxTokens: 1000, maxToolRounds: 1, maxNodeExecutions: 1 },
      },
    };
    const orchConflict = validateWorkflowSpec(parallelOrchestrators);
    expect(orchConflict.valid).toBe(false);
    expect(orchConflict.errors.join(' ')).toContain('maxIterations');
    expect(orchConflict.errors.join(' ')).toContain('并行分支');
  });

  it('does not guess findings inputs by state key name when node inputs are explicit', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'no-key-guess',
      name: '不按 key 名猜测 findings',
      roles: [],
      state: {
        other: { reducer: { kind: 'replace' }, type: 'string', initial: 'x' },
        review_result: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: {
            findings: [{ id: 'f-9', severity: '严重', location: 'a.ts:1', issue: '不应被自动要求' }],
            summary: '预置但非本节点输入',
          },
        },
        fixes: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
      },
      nodes: [
        {
          id: 'fix',
          type: 'agent',
          role: 'fixer',
          task: '无 findings 输入',
          inputs: ['other'],
          outputs: ['fixes'],
          contract: 'fix_result',
        },
      ],
      edges: [],
      entry: 'fix',
      limits: { maxNodeExecutions: 5, maxTotalTokens: 50_000 },
    });
    const model = new ScriptedChatModel([{ content: fence({ fixes: [] }) }]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      input: {},
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-9a05',
    });
    expect(result.status).toBe('completed');
    expect(model.callCount).toBe(1);
    expect(result.state.fixes).toEqual({ fixes: [] });
  });

  it('keeps named conditions and decideReviewRoute semantically aligned', () => {
    for (const roundsMode of ['up-to', 'exact'] as const) {
      for (let blockingCount = 0; blockingCount <= 2; blockingCount += 1) {
        for (let fixRounds = 0; fixRounds <= 3; fixRounds += 1) {
          for (const maxIterations of [0, 1, 3]) {
            const route = decideReviewRoute({ blockingCount, fixRounds, maxIterations, roundsMode });
            const ctx = conditionContextFromState({ blockingCount, fixRounds, maxIterations, roundsMode });
            const limitReached = evaluateNamedCondition('limit_reached', ctx);
            const exactMode = evaluateNamedCondition('exact_mode', ctx);
            const clean = evaluateNamedCondition('clean', ctx);
            const needsFix = evaluateNamedCondition('needs_fix', ctx);
            const notClean = evaluateNamedCondition('not_clean', ctx);
            const expected = limitReached
              ? 'finish'
              : exactMode
                ? blockingCount > 0
                  ? 'fix'
                  : 'polish'
                : clean
                  ? 'finish'
                  : 'fix';
            expect(route).toBe(expected);
            expect(needsFix).toBe(route === 'fix');
            expect(notClean).toBe(blockingCount > 0);
            expect(clean).toBe(blockingCount === 0);
          }
        }
      }
    }
  });

  it('unifies usage across state, run.json usage/cache and descendant worklogs', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'usage-tree-demo',
      name: '用量口径统一',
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
    const model = new ScriptedChatModel([
      { content: fence({ findings: [], summary: '子审查干净' }), usage: { inputTokens: 7, outputTokens: 3, cachedTokens: 2 } },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec,
      input: { requirement: '子审查\n```ts\nconst ok = true;\n```' },
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-9a06',
    });
    expect(result.status).toBe('completed');
    const runJson = JSON.parse(fs.readFileSync(path.join(result.runDir, 'run.json'), 'utf8')) as {
      usage?: { calls: number; inputTokens: number; outputTokens: number; cachedTokens?: number };
      cache?: { calls: number; cachedCalls?: number; cachedTokens?: number };
    };
    const stateUsage = result.state.usage as {
      calls: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens?: number;
    };
    expect(stateUsage.calls).toBe(1);
    expect(runJson.usage).toMatchObject({ calls: 1, inputTokens: 7, outputTokens: 3, cachedTokens: 2 });
    expect(runJson.cache).toMatchObject({ calls: 1, cachedCalls: 1, cachedTokens: 2 });
    const child = owner
      .prepare("SELECT id FROM runs WHERE parent_run_id = ?")
      .get('r-20260101-9a06') as { id: string } | undefined;
    expect(child?.id).toBeDefined();
    const childRecord = JSON.parse(
      fs.readFileSync(path.join(runsRoot, child!.id, 'run.json'), 'utf8'),
    ) as { usage?: { calls: number } };
    expect(childRecord.usage?.calls).toBe(1);
    expect(stateUsage.calls).toBe(childRecord.usage?.calls);
  });

  it('exposes identical shared merge helpers for compiler and runtime', () => {
    const findingsA = {
      findings: [
        { severity: '严重', location: 'a.ts:2', issue: '重复问题', views: ['correctness'] },
        { severity: '一般', location: 'a.ts:1', issue: '唯一问题', views: ['correctness'] },
      ],
      summary: 'A',
    };
    const findingsB = {
      findings: [{ severity: '一般', location: 'a.ts:2', issue: '重复问题', views: ['security'] }],
      summary: 'B',
    };
    expect(mergeFindingsStates([findingsA, findingsB])).toEqual(
      mergeFindingsReducer(mergeFindingsReducer(null, findingsA), findingsB),
    );
    const fixesA = { fixes: [{ finding_id: 'f-1', status: 'fixed', note: 'a' }], deleted: ['b.txt'] };
    const fixesB = { fixes: [{ finding_id: 'f-1', status: 'skipped', note: 'b' }], deleted: ['a.txt'] };
    expect(mergeFixesStates([fixesA, fixesB])).toEqual({
      fixes: [{ finding_id: 'f-1', status: 'skipped', note: 'b' }],
      deleted: ['a.txt', 'b.txt'],
    });
    const usageA = { calls: 1, inputTokens: 10, outputTokens: 2, cachedTokens: 4 };
    const usageB = { calls: 2, inputTokens: 20, outputTokens: 5 };
    expect(mergeUsageStates([usageA, usageB])).toEqual(sumUsageReducer(usageA, usageB));
    expect(mergeUsageStates([usageA, usageB])).toMatchObject({
      calls: 3,
      inputTokens: 30,
      outputTokens: 7,
      cachedTokens: 4,
    });
  });
});
