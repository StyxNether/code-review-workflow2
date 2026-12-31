import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerContext } from '@crw2/server';
import {
  appendRunEvent,
  getBuiltinTemplate,
  getSqliteOwner,
  migrateSqliteSchema,
  readStateSnapshotSafe,
  type CoreRuntimePort,
  type ScriptedModelEntry,
} from '@crw2/workflow';
import {
  CLEAN_ENCODE_SCRIPT,
  FIX_LOOP_SCRIPT,
  cleanupTemp,
  fakeCore,
  fence,
  invokeCli,
  makeWorkspace,
} from './helpers.js';

afterEach(() => {
  cleanupTemp();
});

function findRunDirs(appHome: string): string[] {
  const runsRoot = path.join(appHome, 'runs');
  if (!fs.existsSync(runsRoot)) return [];
  return fs
    .readdirSync(runsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(runsRoot, entry.name))
    .sort();
}

function readRunJson(runDir: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')) as Record<
    string,
    unknown
  >;
}

describe('CLI run command', () => {
  it('runs a workflow with streaming by default and --no-stream suppresses incremental events', async () => {
    const ws = makeWorkspace();
    const first = fakeCore(ws.appHome, CLEAN_ENCODE_SCRIPT);
    const run1 = await invokeCli(['run', '实现 add 函数'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: first.core,
    });
    expect(run1.code).toBe(0);
    expect(run1.stdout).toContain('阻塞 findings：0');
    expect(run1.stdout).toMatch(/run\.completed|node\.completed/);
    const dirs = findRunDirs(ws.appHome);
    expect(dirs).toHaveLength(1);
    expect(readRunJson(dirs[0]!).status).toBe('completed');

    const second = fakeCore(ws.appHome, CLEAN_ENCODE_SCRIPT);
    const run2 = await invokeCli(['run', '实现 add 函数', '--no-stream'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: second.core,
    });
    expect(run2.code).toBe(0);
    expect(run2.stdout).not.toMatch(/\[\d+\] (run|node|tool)\./);
    expect(run2.stdout).toContain('阻塞 findings：0');
  });

  it('streams only events belonging to the started run (no foreign/child run leakage)', async () => {
    const ws = makeWorkspace();
    const owner = getSqliteOwner(path.join(ws.base, 'external-events.db'));
    migrateSqliteSchema(owner);
    const externalRunDir = path.join(ws.base, 'external-run');
    fs.mkdirSync(externalRunDir, { recursive: true });
    let injected = false;
    const base = fakeCore(ws.appHome, CLEAN_ENCODE_SCRIPT);
    const core: CoreRuntimePort = {
      ...base.core,
      llm: {
        ...base.core.llm,
        createModel(input) {
          if (!injected) {
            injected = true;
            appendRunEvent(owner, {
              runDir: externalRunDir,
              runId: 'r-20260101-eeee',
              type: 'node.started',
              data: { nodeId: 'FOREIGN_RUN_MARKER' },
            });
          }
          return base.core.llm.createModel(input);
        },
      },
    };
    const run = await invokeCli(['run', '实现 add'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core,
    });
    expect(run.code).toBe(0);
    expect(injected).toBe(true);
    expect(run.stdout).toContain('[0] run.started');
    expect(run.stdout).not.toContain('FOREIGN_RUN_MARKER');
  });

  it('exits 1 when blocked findings remain at the round limit and honours --severe-only', async () => {
    const ws = makeWorkspace();
    const blockingScript: ScriptedModelEntry[] = [
      {
        toolCalls: [
          {
            id: 'w1',
            name: 'write_file',
            arguments: { path: 'src/app.ts', content: 'export const x = 1;\n' },
          },
        ],
      },
      { content: fence({ files: [{ path: 'src/app.ts' }], summary: '实现' }) },
      {
        content: fence({
          findings: [
            {
              severity: '严重',
              location: 'src/app.ts:1',
              issue: '问题',
              suggestion: '修复',
            },
          ],
          summary: '发现严重问题',
        }),
      },
    ];
    const r1 = await invokeCli(['run', '实现', '--max-iter', '0'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, blockingScript).core,
    });
    expect(r1.code).toBe(1);
    expect(r1.stdout).toContain('阻塞 findings：1');

    const minimalScript: ScriptedModelEntry[] = [
      {
        toolCalls: [
          {
            id: 'w1',
            name: 'write_file',
            arguments: { path: 'src/app.ts', content: 'export const x = 1;\n' },
          },
        ],
      },
      { content: fence({ files: [{ path: 'src/app.ts' }], summary: '实现' }) },
      {
        content: fence({
          findings: [
            {
              severity: '一般',
              location: 'src/app.ts:1',
              issue: '小问题',
              suggestion: '可选优化',
            },
          ],
          summary: '发现一般问题',
        }),
      },
    ];
    const r2 = await invokeCli(['run', '实现', '--max-iter', '0'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, minimalScript).core,
    });
    expect(r2.code).toBe(1);
    const r3 = await invokeCli(['run', '实现', '--max-iter', '0', '--severe-only'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, minimalScript).core,
    });
    expect(r3.code).toBe(0);
    expect(r3.stdout).toContain('阻塞 findings：0');
  });

  it('exports --out as paired code_final + report.md with _2/_3 numbering and failures never change the exit code', async () => {
    const ws = makeWorkspace();
    const outDir = path.join(ws.base, 'exports');
    const first = await invokeCli(['run', '实现 add', '--out', outDir], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, CLEAN_ENCODE_SCRIPT).core,
    });
    expect(first.code).toBe(0);
    expect(fs.existsSync(path.join(outDir, 'code_final', 'manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'code_final', 'src', 'app.ts'))).toBe(true);
    const report1 = fs.readFileSync(path.join(outDir, 'report.md'), 'utf8');
    expect(report1).toContain('# 运行报告');
    expect(report1).toContain('## 审查结论');

    const second = await invokeCli(['run', '实现 add', '--out', outDir], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, CLEAN_ENCODE_SCRIPT).core,
    });
    expect(second.code).toBe(0);
    expect(fs.existsSync(path.join(outDir, 'code_final_2', 'manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'report_2.md'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'report.md'))).toBe(true);

    // Failure to create the output directory only warns on stderr.
    const blocker = path.join(ws.base, 'not-a-directory');
    fs.writeFileSync(blocker, 'x', 'utf8');
    const failedOut = await invokeCli(['run', '实现 add', '--out', blocker], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, CLEAN_ENCODE_SCRIPT).core,
    });
    expect(failedOut.code).toBe(0);
    expect(failedOut.stderr).toContain('警告：--out 导出失败');
    expect(failedOut.stderr).toContain('不影响退出码');

    // No artifact versions: skip with a hint, exit code unchanged.
    const reviewOnly = fakeCore(ws.appHome, [
      { content: fence({ findings: [], summary: '无问题' }) },
    ]);
    const noVersion = await invokeCli(
      [
        'run',
        '审查这段需求：\n```\nexport const a = 1;\n```',
        '--workflow',
        'single-review',
        '--out',
        path.join(ws.base, 'out-empty'),
      ],
      {
        appHome: ws.appHome,
        homeDir: ws.homeDir,
        cwd: ws.cwd,
        core: reviewOnly.core,
      },
    );
    expect(noVersion.code).toBe(0);
    expect(noVersion.stderr).toContain('没有代码版本产物');
  });

  it('supports -f existing code ingestion and fixes from code_input into code_v1', async () => {
    const ws = makeWorkspace();
    const sourceFile = path.join(ws.cwd, 'calc.js');
    fs.writeFileSync(sourceFile, 'function add(a, b) {\n  return a - b;\n}\n', 'utf8');
    const script: ScriptedModelEntry[] = [
      { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'calc.js' } }] },
      {
        content: fence({
          findings: [
            {
              severity: '严重',
              location: 'calc.js:2',
              issue: 'add 返回减法结果',
              suggestion: 'return a + b',
            },
          ],
          summary: '发现实现错误',
        }),
      },
      {
        toolCalls: [
          {
            id: 'e1',
            name: 'edit_file',
            arguments: { path: 'calc.js', oldText: 'return a - b;', newText: 'return a + b;' },
          },
        ],
      },
      { content: fence({ fixes: [{ finding_id: 'f-1', status: 'fixed', note: '改为加法' }] }) },
      { toolCalls: [{ id: 'r2', name: 'read_file', arguments: { path: 'calc.js' } }] },
      { content: fence({ findings: [], summary: '复检通过' }) },
    ];
    const result = await invokeCli(['run', '-f', 'calc.js'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, script).core,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('阻塞 findings：0');
    const dirs = findRunDirs(ws.appHome);
    expect(dirs).toHaveLength(1);
    const workspaceDir = path.join(dirs[0]!, 'workspace');
    expect(fs.existsSync(path.join(workspaceDir, 'code_base', 'calc.js'))).toBe(true);
    expect(
      fs.readFileSync(path.join(workspaceDir, 'code_v1', 'calc.js'), 'utf8'),
    ).toContain('return a + b;');
  });

  it('validates CLI parameters and applies model/thinking/permission overrides to the Spec snapshot', async () => {
    const ws = makeWorkspace();
    const invalidRound = await invokeCli(['run', '实现', '--max-iter', '11'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(invalidRound.code).toBe(2);
    expect(invalidRound.stderr).toContain('0–10');
    const badThinking = await invokeCli(['run', '实现', '--thinking', 'ultra'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(badThinking.code).toBe(2);
    expect(badThinking.stderr).toContain('可用挡位');
    const missingRequirement = await invokeCli(['run'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(missingRequirement.code).toBe(2);

    const result = await invokeCli(
      [
        'run',
        '实现 add',
        '--max-iter',
        '0',
        '--rounds-mode',
        'exact',
        '--severe-only',
        '--no-exec',
        '--provider',
        'test-provider',
        '--model',
        'test-model',
        '--thinking',
        'high',
        '--permission-mode',
        'auto',
      ],
      {
        appHome: ws.appHome,
        homeDir: ws.homeDir,
        cwd: ws.cwd,
        core: fakeCore(ws.appHome, CLEAN_ENCODE_SCRIPT).core,
      },
    );
    expect(result.code).toBe(0);
    const dirs = findRunDirs(ws.appHome);
    expect(dirs).toHaveLength(1);
    const record = readRunJson(dirs[0]!);
    expect(record.disableExec).toBe(true);
    const state = readStateSnapshotSafe(dirs[0]!);
    expect(state.ok).toBe(true);
    expect(state.data?.state).toMatchObject({
      maxIterations: 0,
      roundsMode: 'exact',
      severeOnly: true,
    });
    const spec = JSON.parse(fs.readFileSync(path.join(dirs[0]!, 'spec.json'), 'utf8')) as {
      roles: Array<{ model?: string; thinking?: string; permissions?: unknown }>;
      nodes: Array<{ config?: { model?: string; thinking?: string } }>;
    };
    for (const role of spec.roles) {
      expect(role.model).toBe('test-provider/test-model');
      expect(role.thinking).toBe('high');
      expect(role.permissions).toBe('auto');
    }
    const agentConfig = spec.nodes.find((node) => node.config?.model !== undefined)?.config;
    expect(agentConfig?.model).toBe('test-provider/test-model');
    expect(agentConfig?.thinking).toBe('high');
  });

  it('supports --parallel-review, --spec file loading and non-interactive approval fail-closed', async () => {
    const ws = makeWorkspace();
    const parallel = await invokeCli(
      [
        'run',
        '实现 add：\n```ts\nexport function add(a: number, b: number) { return a + b; }\n```',
        '--parallel-review',
      ],
      {
        appHome: ws.appHome,
        homeDir: ws.homeDir,
        cwd: ws.cwd,
        core: fakeCore(ws.appHome, [
          { content: fence({ findings: [], summary: '正确性通过' }) },
          { content: fence({ findings: [], summary: '安全性通过' }) },
        ]).core,
      },
    );
    expect(parallel.code).toBe(0);
    const parallelDir = findRunDirs(ws.appHome)[0]!;
    expect(readRunJson(parallelDir).specId).toBe('parallel-review');

    const single = getBuiltinTemplate('single-review');
    expect(single).toBeDefined();
    const specFile = path.join(ws.base, 'single-review.json');
    fs.writeFileSync(specFile, JSON.stringify(single), 'utf8');
    const fromSpec = await invokeCli(
      ['run', '审查需求：\n```\nexport const a = 1;\n```', '--spec', specFile],
      {
        appHome: ws.appHome,
        homeDir: ws.homeDir,
        cwd: ws.cwd,
        core: fakeCore(ws.appHome, [
          { content: fence({ findings: [], summary: '审查通过' }) },
        ]).core,
      },
    );
    expect(fromSpec.code).toBe(0);
    const specRun = findRunDirs(ws.appHome).find(
      (dir) => readRunJson(dir).specId === 'single-review',
    );
    expect(specRun).toBeDefined();

    const approvalSpec = {
      specVersion: 1,
      id: 'approval-cli',
      name: 'approval cli',
      roles: [
        {
          id: 'reviewer',
          prompt: '审查',
          tools: [],
          permissions: 'ask',
        },
      ],
      state: {
        result: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        {
          id: 'approve',
          type: 'human_approval',
          prompt: '是否批准？',
          onDeny: 'denied_path',
          config: { approvalKind: 'manual', autoPolicy: 'never' },
        },
        {
          id: 'approved_path',
          type: 'agent',
          role: 'reviewer',
          task: 'approved branch',
          outputs: ['result'],
        },
        {
          id: 'denied_path',
          type: 'agent',
          role: 'reviewer',
          task: 'denied branch',
          outputs: ['result'],
        },
      ],
      edges: [{ from: 'approve', to: 'approved_path', when: 'approved' }],
      entry: 'approve',
      limits: { maxNodeExecutions: 10, maxSteps: 20, maxToolRounds: 5, maxTotalTokens: 100_000 },
    };
    const approvalFile = path.join(ws.base, 'approval.json');
    fs.writeFileSync(approvalFile, JSON.stringify(approvalSpec), 'utf8');
    const approvalRun = await invokeCli(['run', '--spec', approvalFile], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, [{ content: 'denied-result' }]).core,
    });
    expect(approvalRun.code).toBe(0);
    const approvalDir = findRunDirs(ws.appHome).find(
      (dir) => readRunJson(dir).specId === 'approval-cli',
    )!;
    const approvalState = readStateSnapshotSafe(approvalDir);
    expect(approvalState.data?.state.approvalDecision).toBe('deny');
    const logLines = fs
      .readFileSync(path.join(approvalDir, 'log.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type: string; data?: Record<string, unknown> });
    const resolved = logLines.find((entry) => entry.type === 'approval.resolved');
    expect(resolved?.data?.decision).toBe('deny');
    expect(resolved?.data?.reason).toBe('non_interactive');
  });

  it('runs a blocking review-fix loop to completion (exit 0) when fixes resolve findings', async () => {
    const ws = makeWorkspace();
    const result = await invokeCli(['run', '实现 add'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, FIX_LOOP_SCRIPT).core,
    });
    expect(result.code).toBe(0);
    const dir = findRunDirs(ws.appHome)[0]!;
    const codeV2 = fs.readFileSync(path.join(dir, 'workspace', 'code_v2', 'src', 'app.ts'), 'utf8');
    expect(codeV2).toContain('return a + b;');
  });

  it('binds --workspace as project scope so role memory tools work in standalone runs', async () => {
    const ws = makeWorkspace();
    const workspaceDir = path.join(ws.base, 'project-ws');
    fs.mkdirSync(workspaceDir, { recursive: true });
    const script: ScriptedModelEntry[] = [
      {
        toolCalls: [
          {
            id: 'w1',
            name: 'write_file',
            arguments: { path: 'src/app.ts', content: 'export const a = 1;\n' },
          },
        ],
      },
      { content: fence({ files: [{ path: 'src/app.ts' }], summary: '实现' }) },
      { toolCalls: [{ id: 's1', name: 'memory_search', arguments: { query: 'add' } }] },
      {
        toolCalls: [
          {
            id: 'm1',
            name: 'remember',
            arguments: {
              key: 'add-check',
              content: '实现加法后检查边界',
              kind: 'semantic',
              importance: 0.5,
              evidence: [{ type: 'run', ref: 'r-20260101-0001' }],
            },
          },
        ],
      },
      { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
      { content: fence({ findings: [], summary: '检查过代码' }) },
    ];
    const result = await invokeCli(['run', '实现 add', '--workspace', workspaceDir], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, script).core,
    });
    expect(result.code).toBe(0);
    const dir = findRunDirs(ws.appHome)[0]!;
    const worklogPath = path.join(dir, 'worklogs', 'review@1', 'review@1@1.jsonl');
    const log = JSON.parse(fs.readFileSync(worklogPath, 'utf8').trim().split(/\r?\n/)[0]!) as {
      toolEvents: Array<{ name: string; status: string }>;
      decisions: Array<{ kind: string; outcome?: string }>;
    };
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
    const workspaces = JSON.parse(
      fs.readFileSync(path.join(ws.appHome, 'workspaces.json'), 'utf8'),
    ) as Array<{ id: string; path: string }>;
    expect(workspaces.some((entry) => path.resolve(entry.path) === path.resolve(workspaceDir))).toBe(
      true,
    );
  });

  it('runs composed custom workflows with CLI overrides', async () => {
    const ws = makeWorkspace();
    const workflowsDir = path.join(ws.appHome, 'workflows');
    fs.mkdirSync(workflowsDir, { recursive: true });
    const child = {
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
    };
    const parent = {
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
    fs.writeFileSync(path.join(workflowsDir, 'child.json'), JSON.stringify(child), 'utf8');
    fs.writeFileSync(path.join(workflowsDir, 'parent.json'), JSON.stringify(parent), 'utf8');
    const core = fakeCore(ws.appHome, [{ content: 'ECHO_CLI' }]);
    const result = await invokeCli(
      ['run', '写一个回声', '--workflow', 'custom-parent', '--model', 'test/model'],
      {
        appHome: ws.appHome,
        homeDir: ws.homeDir,
        cwd: ws.cwd,
        core: core.core,
      },
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('运行');
    expect(result.stdout).toContain('结束：completed');
  });

  it('validates --spec against approved custom revisions and reports shared registry errors', async () => {
    const ws = makeWorkspace();
    const workflowsDir = path.join(ws.appHome, 'workflows');
    fs.mkdirSync(workflowsDir, { recursive: true });
    const templateSpec = {
      specVersion: 1,
      id: 'patch-template',
      name: '可补丁模板',
      roles: [],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [
        { id: 'review', type: 'agent', role: 'reviewer', task: '执行', outputs: ['out'] },
      ],
      edges: [],
      entry: 'review',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 10_000 },
    };
    fs.writeFileSync(
      path.join(workflowsDir, 'patch-template.json'),
      JSON.stringify(templateSpec, null, 2),
      'utf8',
    );
    const seed = await createServerContext({
      appHome: ws.appHome,
      logger: { info: () => undefined, error: () => undefined },
      interactionMode: 'interactive',
      core: fakeCore(ws.appHome, []).core,
    });
    try {
      seed.refreshWorkflows();
      const base = seed.specPatches.latestApproved('patch-template');
      expect(base).toBeDefined();
      const proposed = await seed.specPatches.propose({
        workflowId: 'patch-template',
        baseRevisionId: base!.id,
        patch: [
          { op: 'replace', path: '/nodes/0/id', value: 'patched' },
          { op: 'replace', path: '/entry', value: 'patched' },
        ],
        rationale: '改节点 id',
      });
      expect(proposed.status).toBe('proposed');
      const decided = seed.specPatches.decide(proposed.revisionId, {
        decision: 'approve',
        actor: 'user',
      });
      expect(decided.status).toBe('approved');
    } finally {
      await seed.close();
    }

    const parentSpec = {
      specVersion: 1,
      id: 'parent-orch',
      name: '父编排',
      roles: [],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [
        { id: 'work', type: 'agent', role: 'reviewer', task: '执行', outputs: ['out'] },
      ],
      edges: [],
      entry: 'work',
      limits: {
        maxNodeExecutions: 5,
        maxDepth: 2,
        maxSteps: 10,
        maxToolRounds: 5,
        maxTotalTokens: 10_000,
      },
      orchestration: {
        allowedTemplates: ['patch-template'],
        allowedNodeTypes: [],
        allowedNodes: [{ ref: 'patch-template:patched', type: 'agent', role: 'reviewer' }],
        maxSteps: 4,
        maxDepth: 1,
        maxPlanBudget: {},
      },
    };
    const parentFile = path.join(ws.cwd, 'parent.json');
    fs.writeFileSync(parentFile, JSON.stringify(parentSpec), 'utf8');
    const run = await invokeCli(['run', '--spec', parentFile], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, [{ content: 'OK_PARENT' }]).core,
    });
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('结束：completed');

    const simple = (id: string) => ({
      specVersion: 1,
      id,
      name: `工作流 ${id}`,
      roles: [{ id: 'worker', prompt: '执行任务', tools: [], permissions: 'auto' }],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [{ id: 'review', type: 'agent', role: 'worker', task: '执行', outputs: ['out'] }],
      edges: [],
      entry: 'review',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 10_000 },
    });
    fs.writeFileSync(path.join(workflowsDir, 'a-dup.json'), JSON.stringify(simple('dup')), 'utf8');
    fs.writeFileSync(path.join(workflowsDir, 'b-dup.json'), JSON.stringify(simple('dup')), 'utf8');
    fs.writeFileSync(
      path.join(workflowsDir, 'bad-child.json'),
      JSON.stringify({ ...simple('bad-child'), edges: [{ from: 'review', to: 'ghost' }] }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(workflowsDir, 'parent-dep.json'),
      JSON.stringify({
        specVersion: 1,
        id: 'parent-dep',
        name: '依赖坏模板',
        roles: [],
        state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
        nodes: [{ id: 'sub', type: 'subworkflow', specRef: 'bad-child', outputs: ['out'] }],
        edges: [],
        entry: 'sub',
        limits: { maxNodeExecutions: 5, maxSubworkflowDepth: 2 },
      }),
      'utf8',
    );
    const dupRun = await invokeCli(['run', '--spec', path.join(workflowsDir, 'b-dup.json')], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(dupRun.code).toBe(2);
    expect(dupRun.stderr).toContain('工作流 id "dup" 与已注册工作流冲突');
    const depRun = await invokeCli(['run', '--spec', path.join(workflowsDir, 'parent-dep.json')], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(depRun.code).toBe(2);
    expect(depRun.stderr).toContain('bad-child');
  });
});
