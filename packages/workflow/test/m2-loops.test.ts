import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ScriptedChatModel,
  closeAllSqliteOwners,
  createFakeCoreRuntime,
  getBuiltinTemplate,
  getSqliteOwner,
  migrateSqliteSchema,
  runWorkflow,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-loops-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
  migrateSqliteSchema(owner);
  return { dir, owner, runsRoot: path.join(dir, 'runs') };
}

function fence(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
}

function encodeSteps(): object[] {
  return [
    {
      toolCalls: [
        {
          id: 'enc-write',
          name: 'write_file',
          arguments: { path: 'src/app.ts', content: 'export const value = 1;\n' },
        },
      ],
    },
    { content: fence({ files: [{ path: 'src/app.ts' }] }) },
  ];
}

function reviewReadStep(id: string): object {
  return { toolCalls: [{ id, name: 'read_file', arguments: { path: 'src/app.ts' } }] };
}

describe('M2 loops: up-to / exact / severe_only / limit residue', () => {
  it('up-to mode stops early when the first review is clean', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const model = new ScriptedChatModel([
      ...encodeSteps(),
      reviewReadStep('r1'),
      { content: fence({ findings: [], summary: '审查通过' }) },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec: getBuiltinTemplate('review-fix-loop'),
      input: { input_kind: 'requirement', requirement: '写一个常量' },
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-0010',
    });
    expect(result.status).toBe('completed');
    expect(result.state.fixRounds).toBe(0);
    expect(result.state.blockingCount).toBe(0);
    expect(result.versions.map((v) => v.versionName)).toEqual(['code_v1']);
    expect(model.callCount).toBe(4);
  });

  it('exact mode runs the configured number of polish fix rounds and ends with a review', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const model = new ScriptedChatModel([
      ...encodeSteps(),
      reviewReadStep('r1'),
      { content: fence({ findings: [], summary: '第一轮通过' }) },
      { content: fence({ fixes: [] }) },
      reviewReadStep('r2'),
      { content: fence({ findings: [], summary: '第二轮通过' }) },
      { content: fence({ fixes: [] }) },
      reviewReadStep('r3'),
      { content: fence({ findings: [], summary: '第三轮通过' }) },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec: getBuiltinTemplate('review-fix-loop'),
      input: {
        input_kind: 'requirement',
        requirement: '写一个常量',
        roundsMode: 'exact',
        maxIterations: 2,
      },
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-0011',
    });
    expect(result.status).toBe('completed');
    expect(result.state.fixRounds).toBe(2);
    expect(result.state.blockingCount).toBe(0);
    expect(result.versions.map((v) => v.versionName)).toEqual(['code_v1']);
    const reviewLogs = result.workLogs.filter((log) => log.nodeId === 'review');
    expect(reviewLogs.map((log) => log.executionKey).sort()).toEqual(['review@1', 'review@2', 'review@3']);
    const fixLogs = result.workLogs.filter((log) => log.nodeId === 'fix');
    expect(fixLogs.map((log) => log.executionKey).sort()).toEqual(['fix@1', 'fix@2']);
    expect(model.callCount).toBe(10);
  });

  it('uses severe_only to ignore non-severe findings when deciding clean', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const model = new ScriptedChatModel([
      ...encodeSteps(),
      reviewReadStep('r1'),
      {
        content: fence({
          findings: [{ severity: '一般', location: 'src/app.ts:1', issue: '风格问题' }],
          summary: '只有一般问题',
        }),
      },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec: getBuiltinTemplate('review-fix-loop'),
      input: {
        input_kind: 'requirement',
        requirement: '写一个常量',
        severeOnly: true,
      },
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-0012',
    });
    expect(result.status).toBe('completed');
    expect(result.state.fixRounds).toBe(0);
    expect(result.state.blockingCount).toBe(0);
    expect((result.state.review_result as { findings: unknown[] }).findings).toHaveLength(1);
    expect(model.callCount).toBe(4);
  });

  it('stops at maxIterations with unresolved blocking findings in state', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const blockingFinding = {
      content: fence({
        findings: [{ severity: '严重', location: 'src/app.ts:1', issue: '常量值错误' }],
        summary: '存在阻塞问题',
      }),
    };
    const model = new ScriptedChatModel([
      ...encodeSteps(),
      reviewReadStep('r1'),
      blockingFinding,
      {
        toolCalls: [
          {
            id: 'fix-edit',
            name: 'edit_file',
            arguments: {
              path: 'src/app.ts',
              oldText: 'value = 1',
              newText: 'value = 2',
            },
          },
        ],
      },
      { content: fence({ fixes: [{ finding_id: 'f-1', status: 'fixed', note: '尝试修复' }] }) },
      reviewReadStep('r2'),
      blockingFinding,
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec: getBuiltinTemplate('review-fix-loop'),
      input: {
        input_kind: 'requirement',
        requirement: '写一个常量',
        maxIterations: 1,
      },
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-0013',
    });
    expect(result.status).toBe('completed');
    expect(result.state.fixRounds).toBe(1);
    expect(result.state.blockingCount).toBe(1);
    expect((result.state.review_result as { findings: Array<{ id: string }> }).findings).toMatchObject([
      { id: 'f-1', severity: '严重' },
    ]);
    expect(result.versions.map((v) => v.versionName)).toEqual(['code_v1', 'code_v2']);
    expect(model.callCount).toBe(8);
  });

  it('supports maxIterations=0 (review once, no fix)', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const model = new ScriptedChatModel([
      ...encodeSteps(),
      reviewReadStep('r1'),
      {
        content: fence({
          findings: [{ severity: '严重', location: 'src/app.ts:1', issue: '问题' }],
          summary: '有问题',
        }),
      },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec: getBuiltinTemplate('review-fix-loop'),
      input: { input_kind: 'requirement', requirement: '写一个常量', maxIterations: 0 },
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-0014',
    });
    expect(result.status).toBe('completed');
    expect(result.state.fixRounds).toBe(0);
    expect(result.state.blockingCount).toBe(1);
    expect(result.workLogs.some((log) => log.nodeId === 'fix')).toBe(false);
  });
});
