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
  type CoreRuntimePort,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-m2-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

function setupEnv(dbName = 'crw2.sqlite') {
  const dir = makeTempDir();
  const owner = getSqliteOwner(path.join(dir, dbName));
  migrateSqliteSchema(owner);
  return { dir, owner, runsRoot: path.join(dir, 'runs') };
}

function fence(value: unknown): string {
  return `完成。\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;
}

describe('M2 end-to-end review-fix-loop (fake CoreRuntimePort)', () => {
  it('encodes, reviews with a blocking finding, fixes in staging, commits code_v2 and re-reviews clean', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          {
            id: 'c1',
            name: 'write_file',
            arguments: {
              path: 'src/app.ts',
              content: 'export function add(a: number, b: number) {\n  return a - b;\n}\n',
            },
          },
        ],
      },
      {
        content: fence({ files: [{ path: 'src/app.ts' }], summary: '实现加法' }),
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      {
        toolCalls: [{ id: 'c2', name: 'read_file', arguments: { path: 'src/app.ts' } }],
      },
      {
        content: fence({
          findings: [
            {
              severity: '严重',
              location: 'src/app.ts:2',
              issue: '减法替代了加法',
              suggestion: 'return a + b',
            },
          ],
          summary: '发现实现错误',
        }),
      },
      {
        toolCalls: [
          {
            id: 'c3',
            name: 'edit_file',
            arguments: {
              path: 'src/app.ts',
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
      {
        toolCalls: [{ id: 'c4', name: 'read_file', arguments: { path: 'src/app.ts' } }],
      },
      {
        content: fence({ findings: [], summary: '已检查加法实现，未发现问题' }),
      },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec: getBuiltinTemplate('review-fix-loop'),
      input: {
        input_kind: 'requirement',
        requirement: '实现 add 函数',
      },
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-0001',
      defaultModelRef: 'fake:scripted',
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(result.status).toBe('completed');
    expect(result.state.fixRounds).toBe(1);
    expect(result.state.blockingCount).toBe(0);
    expect((result.state.review_result as { findings: unknown[] }).findings).toEqual([]);
    expect(result.state.code_v1).toMatchObject({ kind: 'version', ref: 'code_v2' });
    expect(result.versions.map((v) => v.versionName)).toEqual(['code_v1', 'code_v2']);
    const v1 = fs.readFileSync(path.join(result.runDir, 'workspace/code_v1/src/app.ts'), 'utf8');
    const v2 = fs.readFileSync(path.join(result.runDir, 'workspace/code_v2/src/app.ts'), 'utf8');
    expect(v1).toContain('a - b');
    expect(v2).toContain('a + b');
    expect(model.callCount).toBe(8);
    expect(result.workLogs).toHaveLength(7);
    const encodeLog = result.workLogs.find((log) => log.nodeId === 'encode');
    expect(encodeLog?.outputRefs).toContainEqual(
      expect.objectContaining({ kind: 'version', ref: 'code_v1' }),
    );
    const workDir = specFixRoundsLogs(result.workLogs);
    expect(workDir).toBeDefined();
  });
});

function specFixRoundsLogs(workLogs: readonly { nodeId: string; outcome: string }[]): boolean {
  const fixLogs = workLogs.filter((log) => log.nodeId === 'fix');
  return fixLogs.length === 1 && fixLogs[0]!.outcome === 'completed';
}
