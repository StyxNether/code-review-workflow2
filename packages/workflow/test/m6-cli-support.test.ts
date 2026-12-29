import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ScriptedChatModel,
  VersionStore,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-m6-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
  }
});

function fence(value: unknown): string {
  return `完成。\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;
}

describe('M6 CLI support primitives in workflow', () => {
  it('seeds versions from in-memory files idempotently and rejects conflicting content', () => {
    const dir = makeTempDir();
    const runDir = path.join(dir, 'runs', 'r-20260101-0001');
    const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
    migrateSqliteSchema(owner);
    const store = new VersionStore({ runDir, runId: 'r-20260101-0001', owner });
    const first = store.seedVersionFromEntries({
      targetName: 'code_base',
      entries: [
        { path: 'src/a.ts', content: Buffer.from('export const a = 1;\n') },
        { path: 'src/b.ts', content: Buffer.from('export const b = 2;\n') },
      ],
    });
    expect(first.versionName).toBe('code_base');
    expect(store.readVersion('code_base')?.files.get('src/a.ts')?.toString()).toContain('a = 1');
    const again = store.seedVersionFromEntries({
      targetName: 'code_base',
      entries: [
        { path: 'src/a.ts', content: Buffer.from('export const a = 1;\n') },
        { path: 'src/b.ts', content: Buffer.from('export const b = 2;\n') },
      ],
    });
    expect(again.fingerprint).toBe(first.fingerprint);
    expect(() =>
      store.seedVersionFromEntries({
        targetName: 'code_base',
        entries: [{ path: 'src/a.ts', content: Buffer.from('different') }],
      }),
    ).toThrow(/version_conflict|内容不同/);
  });

  it('seeds code_base files into a run and honors defaultThinking when roles do not specify one', async () => {
    const dir = makeTempDir();
    const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
    migrateSqliteSchema(owner);
    const model = new ScriptedChatModel([
      { content: fence({ findings: [], summary: '未发现问题' }) },
    ]);
    const fake = createFakeCoreRuntime({ llm: model, appHome: dir });
    const captured: Array<Record<string, unknown>> = [];
    const core: CoreRuntimePort = {
      ...fake,
      llm: {
        ...fake.llm,
        createModel(input) {
          captured.push({ ...input });
          return fake.llm.createModel(input);
        },
      },
    };
    const result = await runWorkflow({
      owner,
      core,
      runsRoot: path.join(dir, 'runs'),
      spec: getBuiltinTemplate('single-review'),
      input: {
        requirement: '审查 src/a.ts：\n```ts\nexport const a = 1;\n```',
        code_ref: { kind: 'version', ref: 'code_base' },
      },
      seedFiles: [
        {
          targetName: 'code_base',
          files: [{ path: 'src/a.ts', content: 'export const a = 1;\n' }],
        },
      ],
      defaultModelRef: 'fake:scripted',
      defaultThinking: 'high',
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(result.status).toBe('completed');
    expect(result.versions.map((version) => version.versionName)).toEqual(['code_base']);
    expect(
      fs.existsSync(path.join(result.runDir, 'workspace', 'code_base', 'src', 'a.ts')),
    ).toBe(true);
    expect(captured[0]?.thinking).toBe('high');
  });
});
