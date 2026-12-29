import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AttemptService,
  ScriptedChatModel,
  SessionService,
  closeAllSqliteOwners,
  createFakeCoreRuntime,
  getBuiltinTemplate,
  getSqliteOwner,
  migrateSqliteSchema,
  parseWorkflowSpec,
  runWorkflow,
  type ChatMessage,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-walkthrough-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
  migrateSqliteSchema(owner);
  return { dir, owner, runsRoot: path.join(dir, 'runs') };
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

describe('real-LLM walkthrough regressions: prompt authority and contract guidance', () => {
  it('announces the authoritative iteration/version and severity enum in review prompts', async () => {
    const env = setupEnv();
    const model = new ScriptedChatModel([
      { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'buggy.js' } }] },
      {
        content: fence({
          findings: [
            {
              severity: '严重',
              location: 'buggy.js:2',
              issue: 'add 返回减法结果',
              suggestion: 'return a + b',
            },
          ],
          summary: '发现实现错误',
          iteration: 0,
          code_version: 'code_input',
        }),
      },
      {
        toolCalls: [
          {
            id: 'f1',
            name: 'edit_file',
            arguments: {
              path: 'buggy.js',
              oldText: 'return a - b;',
              newText: 'return a + b;',
            },
          },
        ],
      },
      {
        content: fence({
          fixes: [{ finding_id: 'f-1', status: 'fixed', note: '改为加法' }],
        }),
      },
      { toolCalls: [{ id: 'r2', name: 'read_file', arguments: { path: 'buggy.js' } }] },
      {
        content: fence({
          findings: [],
          summary: '已检查修复后的加法实现',
          iteration: 1,
          code_version: 'code_v1',
        }),
      },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const result = await runWorkflow({
      spec: getBuiltinTemplate('review-fix-loop'),
      input: {
        input_kind: 'existing',
        requirement: '修复 add 的实现错误',
        maxIterations: 1,
        roundsMode: 'up-to',
      },
      seedFiles: [
        {
          targetName: 'code_base',
          files: [
            {
              path: 'buggy.js',
              content: 'export function add(a, b) {\n  return a - b;\n}\n',
            },
          ],
        },
      ],
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-a001',
    });
    expect(result.status, JSON.stringify(result.error)).toBe('completed');
    expect(result.state.fixRounds).toBe(1);
    expect(result.state.blockingCount).toBe(0);

    const reviewPrompts = model.requests
      .map((messages) => taskText(messages))
      .filter((text) => text.includes('任务：审查当前代码版本并评估是否干净'));
    expect(reviewPrompts.length).toBeGreaterThanOrEqual(2);
    const firstReviewIndex = reviewPrompts.findIndex(
      (text) => text.includes('iteration=0') && text.includes('code_version="code_input"'),
    );
    const secondReviewIndex = reviewPrompts.findIndex(
      (text, index) =>
        index > firstReviewIndex &&
        text.includes('iteration=1') &&
        text.includes('code_version="code_v1"'),
    );
    expect(firstReviewIndex).toBeGreaterThanOrEqual(0);
    expect(secondReviewIndex).toBeGreaterThan(firstReviewIndex);
    for (const prompt of reviewPrompts) {
      expect(prompt).toContain('severity 只能是 严重 / 一般 / 建议');
      expect(prompt).toContain('建议省略');
      expect(prompt).not.toMatch(/JSON 示例[^\n]*"code_version"/);
    }

    const fixPrompt = model.requests
      .map((messages) => taskText(messages))
      .find((text) => text.includes('任务：修复上一轮阻塞 findings'));
    expect(fixPrompt).toBeDefined();
    expect(fixPrompt).toContain('"deleted"');
    expect(fixPrompt).toContain('独立审批');
  });

  it('gives the orchestrator route contract explicit strict JSON examples', async () => {
    const env = setupEnv();
    const model = new ScriptedChatModel([
      { content: fence({ intent: 'ask', reply: '你好，请描述你想处理的代码或需求。' }) },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const result = await runWorkflow({
      spec: getBuiltinTemplate('chat-session'),
      input: { user_message: '你好' },
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-a002',
      sessionId: 's-20260101-a002',
    });
    expect(result.status, JSON.stringify(result.error)).toBe('completed');
    const prompt = taskText(model.requests[0]!);
    expect(prompt).toContain('reply 必填');
    expect(prompt).toContain('{"intent":"ask","reply":"');
    expect(prompt).toContain('不要添加未列出的字段');
    expect(prompt).toContain('{message: ...}');
    const route = result.state.orchestrator_route as { intent?: string; reply?: string };
    expect(route.intent).toBe('ask');
    expect(route.reply).toContain('你好');
  });

  it('gives the orchestrator plan contract strict examples with required node fields', async () => {
    const env = setupEnv();
    const model = new ScriptedChatModel([{ content: fence({ kind: 'ask', reply: '无需计划' }) }]);
    const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const base = getBuiltinTemplate('chat-session');
    const spec = parseWorkflowSpec({
      ...base,
      id: 'plan-prompt-demo',
      name: '计划提示词演示',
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
    const result = await runWorkflow({
      spec,
      input: { user_message: '帮我处理' },
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: 'r-20260101-a006',
      sessionId: 's-20260101-a006',
    });
    expect(result.status, JSON.stringify(result.error)).toBe('completed');
    const prompt = taskText(model.requests[0]!);
    expect(prompt).toContain('"kind":"run_nodes"');
    expect(prompt).toContain('"type":"agent"');
    expect(prompt).toContain('requirement / maxIterations / roundsMode / severeOnly');
    expect(prompt).toContain('nodes[].ref 与 nodes[].type 必填');
  });

  it('keeps session node context continuous across rounds without reusing the previous tail', async () => {
    const env = setupEnv();
    const model = new ScriptedChatModel([
      { content: fence({ intent: 'ask', reply: '第一轮回答' }) },
      { content: fence({ intent: 'ask', reply: '第二轮回答' }) },
      { content: fence({ intent: 'ask', reply: '第三轮回答' }) },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    let tick = Date.parse('2026-01-01T00:00:00.000Z');
    const service = new SessionService({
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      sessionsRoot: path.join(env.dir, 'sessions'),
      roundsConfig: { default: 2, limit: 5 },
      now: () => new Date((tick += 1000)),
    });
    const round1 = await service.runRound({
      message: '第一轮消息',
      runId: 'r-20260101-a003',
    });
    const round2 = await service.runRound({
      sessionId: round1.session.id,
      message: '第二轮消息',
      runId: 'r-20260101-a004',
    });
    const round3 = await service.runRound({
      sessionId: round1.session.id,
      message: '第三轮消息',
      runId: 'r-20260101-a005',
    });
    expect(round2.intent).toBe('ask');
    expect(round2.reply).toBe('第二轮回答');
    expect(round3.reply).toBe('第三轮回答');

    const secondPrompt = taskText(model.requests[1]!);
    expect(secondPrompt).toContain('第二轮消息');
    expect(secondPrompt).toContain('第一轮消息');
    expect(
      model.requests[1]!
        .map((message) => message.content)
        .join('\n'),
    ).toContain('第一轮回答');

    const attempts = env.owner
      .prepare(
        'SELECT attempt_key, execution_key FROM node_attempts WHERE context_key = ? ORDER BY execution_no ASC',
      )
      .all(`${round1.session.id}:orchestrator`) as Array<{
      attempt_key: string;
      execution_key: string;
    }>;
    expect(attempts.map((row) => row.attempt_key)).toEqual([
      'orchestrator@1@1',
      'orchestrator@2@1',
      'orchestrator@3@1',
    ]);

    // A later round must not change the offset used to replay an earlier round.
    const attemptLedger = new AttemptService(env.owner);
    const contextKey = `${round1.session.id}:orchestrator`;
    expect(
      attemptLedger.maxExecutionNoInEarlierRuns(contextKey, 'orchestrator', 'r-20260101-a004'),
    ).toBe(1);
    expect(
      attemptLedger.maxExecutionNoInEarlierRuns(contextKey, 'orchestrator', 'r-20260101-a005'),
    ).toBe(2);
  });
});
