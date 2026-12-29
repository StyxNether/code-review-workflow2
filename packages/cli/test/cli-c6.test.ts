import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTemp, fakeCore, fence, invokeCli, makeWorkspace } from './helpers.js';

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

function readStateJson(runDir: string): Record<string, unknown> {
  const snapshot = JSON.parse(fs.readFileSync(path.join(runDir, 'state.json'), 'utf8')) as {
    state: Record<string, unknown>;
  };
  return snapshot.state;
}

function writeSpec(base: string, name: string, spec: unknown): string {
  const file = path.join(base, name);
  fs.writeFileSync(file, JSON.stringify(spec, null, 2), 'utf8');
  return file;
}

const CUSTOM_INPUT_SPEC = {
  specVersion: 1,
  id: 'custom-input-demo',
  name: '自定义输入演示',
  roles: [],
  state: {
    topic: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
    out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
  },
  nodes: [
    {
      id: 'work',
      type: 'agent',
      role: 'reviewer',
      task: '回应 topic',
      inputs: ['topic'],
      outputs: ['out'],
    },
  ],
  edges: [],
  entry: 'work',
  limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 50_000 },
};

const CUSTOM_REVIEW_SPEC = {
  specVersion: 1,
  id: 'custom-review-demo',
  name: '自定义审查演示',
  roles: [],
  state: {
    requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
    code_ref: { reducer: { kind: 'replace' }, type: 'ref' },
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
      task: '审查输入代码',
      inputs: ['code_ref', 'requirement'],
      outputs: ['review_result'],
      contract: 'review_result',
    },
  ],
  edges: [],
  entry: 'review',
  limits: { maxNodeExecutions: 5, maxToolRounds: 5, maxTotalTokens: 50_000 },
};

const CUSTOM_CHAT_SPEC = {
  specVersion: 1,
  id: 'custom-chat-demo',
  name: '自定义会话演示',
  roles: [],
  state: {
    user_message: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
    orchestrator_route: { reducer: { kind: 'replace' }, type: 'route', initial: {} },
  },
  nodes: [
    {
      id: 'orchestrator',
      type: 'orchestrator',
      role: 'orchestrator',
      task: '路由用户消息',
      inputs: ['user_message'],
      outputs: ['orchestrator_route'],
      config: { mode: 'route', planContract: 'OrchestratorPlan' },
    },
  ],
  edges: [],
  entry: 'orchestrator',
  limits: { maxNodeExecutions: 5, maxSteps: 10, maxTotalTokens: 50_000 },
  orchestration: {
    allowedTemplates: ['review-fix-loop', 'single-review'],
    allowedNodeTypes: ['agent'],
    allowedNodes: [{ ref: 'single-review:review', type: 'agent', role: 'reviewer' }],
    maxSteps: 4,
    maxDepth: 2,
    maxPlanBudget: { maxTokens: 20_000, maxToolRounds: 5, maxNodeExecutions: 5 },
  },
};

describe('C-6: CLI --input and review/chat --spec', () => {
  it('validates --input against the Spec state declarations and passes custom state keys', async () => {
    const ws = makeWorkspace();
    const specFile = writeSpec(ws.base, 'custom-input.json', CUSTOM_INPUT_SPEC);
    const ok = await invokeCli(
      ['run', '--spec', specFile, '--input', JSON.stringify({ topic: 'hello' }), '--no-stream'],
      {
        appHome: ws.appHome,
        homeDir: ws.homeDir,
        cwd: ws.cwd,
        core: fakeCore(ws.appHome, [{ content: 'TOPIC_RESULT' }]).core,
      },
    );
    expect(ok.code).toBe(0);
    const runDir = findRunDirs(ws.appHome)[0]!;
    expect(readRunJson(runDir).specId).toBe('custom-input-demo');
    const state = readStateJson(runDir);
    expect(state.topic).toBe('hello');
    expect(state.out).toBe('TOPIC_RESULT');

    // A built-in workflow can take its requirement via --input without a positional argument.
    const requirementInput = await invokeCli(
      [
        'run',
        '--workflow',
        'single-review',
        '--input',
        JSON.stringify({ requirement: '审查代码：\n```ts\nconst a = 1;\n```' }),
        '--no-stream',
      ],
      {
        appHome: ws.appHome,
        homeDir: ws.homeDir,
        cwd: ws.cwd,
        core: fakeCore(ws.appHome, [
          { content: fence({ findings: [], summary: '输入审查通过' }) },
        ]).core,
      },
    );
    expect(requirementInput.code, requirementInput.stderr).toBe(0);

    const badJson = await invokeCli(['run', '--spec', specFile, '--input', '{oops'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(badJson.code).toBe(2);
    expect(badJson.stderr).toContain('--input 必须是合法 JSON 对象');

    const notObject = await invokeCli(['run', '--spec', specFile, '--input', '["a"]'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(notObject.code).toBe(2);
    expect(notObject.stderr).toContain('--input 必须是 JSON 对象');

    const controlKey = await invokeCli(
      ['run', '--spec', specFile, '--input', JSON.stringify({ usage: { calls: 1 } })],
      { appHome: ws.appHome, homeDir: ws.homeDir, cwd: ws.cwd },
    );
    expect(controlKey.code).toBe(2);
    expect(controlKey.stderr).toContain('不能覆盖内置控制键');

    const badRange = await invokeCli(
      ['run', '--spec', specFile, '--input', JSON.stringify({ maxIterations: 11 })],
      { appHome: ws.appHome, homeDir: ws.homeDir, cwd: ws.cwd },
    );
    expect(badRange.code).toBe(2);
    expect(badRange.stderr).toContain('maxIterations 必须是 0–10');

    const unknownKey = await invokeCli(
      ['run', '--spec', specFile, '--input', JSON.stringify({ nope: 1, topic: 'x' })],
      { appHome: ws.appHome, homeDir: ws.homeDir, cwd: ws.cwd },
    );
    expect(unknownKey.code).toBe(2);
    expect(unknownKey.stderr).toContain('未声明的 state key "nope"');

    const badType = await invokeCli(
      ['run', '--spec', specFile, '--input', JSON.stringify({ topic: 123 })],
      { appHome: ws.appHome, homeDir: ws.homeDir, cwd: ws.cwd },
    );
    expect(badType.code).toBe(2);
    expect(badType.stderr).toContain('运行输入无效');

    // Explicit --input requirement is preserved when -f supplies existing code.
    const source = path.join(ws.cwd, 'calc.js');
    fs.writeFileSync(source, 'function add(a, b) {\n  return a - b;\n}\n', 'utf8');
    const withFile = await invokeCli(
      [
        'run',
        '-f',
        source,
        '--input',
        JSON.stringify({ requirement: '显式保留的需求文本' }),
        '--no-stream',
      ],
      {
        appHome: ws.appHome,
        homeDir: ws.homeDir,
        cwd: ws.cwd,
        core: fakeCore(ws.appHome, [
          { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'calc.js' } }] },
          { content: fence({ findings: [], summary: '既有代码审查通过' }) },
        ]).core,
      },
    );
    expect(withFile.code, withFile.stderr).toBe(0);
    const fileRun = findRunDirs(ws.appHome)
      .map((dir) => readStateJson(dir))
      .find((state) => state.requirement === '显式保留的需求文本');
    expect(fileRun).toBeDefined();
    expect(fileRun?.input_kind).toBe('existing');
  });

  it('supports review --spec with a custom single-review workflow and rejects incompatible specs', async () => {
    const ws = makeWorkspace();
    const source = path.join(ws.cwd, 'a.js');
    fs.writeFileSync(source, 'const a = 1;\n', 'utf8');
    const specFile = writeSpec(ws.base, 'custom-review.json', CUSTOM_REVIEW_SPEC);
    const result = await invokeCli(['review', 'a.js', '--spec', specFile, '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, [
        { content: fence({ findings: [], summary: '自定义审查通过' }) },
      ]).core,
    });
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout) as { status: string; mode: string; findings: unknown[] };
    expect(report).toMatchObject({ status: 'completed', mode: 'inline', findings: [] });
    const runDir = findRunDirs(ws.appHome)[0]!;
    expect(readRunJson(runDir).specId).toBe('custom-review-demo');

    const missingResult = {
      ...CUSTOM_REVIEW_SPEC,
      state: {
        requirement: CUSTOM_REVIEW_SPEC.state.requirement,
        code_ref: CUSTOM_REVIEW_SPEC.state.code_ref,
      },
      nodes: [
        {
          id: 'review',
          type: 'agent',
          role: 'reviewer',
          task: '审查',
          inputs: ['requirement'],
          outputs: ['requirement'],
        },
      ],
    };
    const badSpec = writeSpec(ws.base, 'bad-review.json', missingResult);
    const rejected = await invokeCli(['review', 'a.js', '--spec', badSpec], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(rejected.code).toBe(2);
    expect(rejected.stderr).toContain('state.review_result');

    const wrongType = {
      ...CUSTOM_REVIEW_SPEC,
      state: {
        ...CUSTOM_REVIEW_SPEC.state,
        review_result: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        {
          id: 'review',
          type: 'agent',
          role: 'reviewer',
          task: '审查',
          inputs: ['requirement'],
          outputs: ['review_result'],
        },
      ],
    };
    const wrongTypeFile = writeSpec(ws.base, 'wrong-review-type.json', wrongType);
    const wrongTypeResult = await invokeCli(['review', 'a.js', '--spec', wrongTypeFile], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(wrongTypeResult.code).toBe(2);
    expect(wrongTypeResult.stderr).toContain('review_result 类型应为 findings');
  });

  it('supports chat --spec with a custom orchestrator workflow and rejects incompatible specs', async () => {
    const ws = makeWorkspace();
    const specFile = writeSpec(ws.base, 'custom-chat.json', CUSTOM_CHAT_SPEC);
    const result = await invokeCli(['chat', 'hello', '--spec', specFile, '--no-stream'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, [
        { content: fence({ intent: 'ask', reply: '自定义会话回复' }) },
      ]).core,
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('自定义会话回复');
    const runDir = findRunDirs(ws.appHome)[0]!;
    expect(readRunJson(runDir).specId).toBe('custom-chat-demo');
    expect(readRunJson(runDir).kind).toBe('session_round');

    const missingRoute = {
      ...CUSTOM_CHAT_SPEC,
      state: { user_message: CUSTOM_CHAT_SPEC.state.user_message },
    };
    const badSpec = writeSpec(ws.base, 'bad-chat.json', missingRoute);
    const rejected = await invokeCli(['chat', 'hello', '--spec', badSpec], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(rejected.code).toBe(2);
    expect(rejected.stderr).toContain('orchestrator_route');

    const wrongTypeChat = {
      ...CUSTOM_CHAT_SPEC,
      state: {
        ...CUSTOM_CHAT_SPEC.state,
        user_message: { reducer: { kind: 'replace' }, type: 'number', initial: 0 },
      },
    };
    const wrongTypeFile = writeSpec(ws.base, 'wrong-chat-type.json', wrongTypeChat);
    const wrongTypeResult = await invokeCli(['chat', 'hello', '--spec', wrongTypeFile], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(wrongTypeResult.code).toBe(2);
    expect(wrongTypeResult.stderr).toContain('user_message 类型应为 string');
  });
});
