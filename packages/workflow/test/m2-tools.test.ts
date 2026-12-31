import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AttemptWorkspace,
  MAX_COMMAND_TIMEOUT_MS,
  ScriptedChatModel,
  VersionStore,
  closeAllSqliteOwners,
  createFakeCoreRuntime,
  getSqliteOwner,
  getToolParamsSchema,
  migrateSqliteSchema,
  parseVersionManifest,
  parseWorkflowSpec,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-tools-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
  migrateSqliteSchema(owner);
  return { dir, owner, runsRoot: path.join(dir, 'runs') };
}

describe('M2 deterministic tool nodes', () => {
  it('executes compute_manifest, fingerprint, validate_contract, merge_findings and copy_version', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const runId = 'r-20260202-0001';
    const runDir = path.join(runsRoot, runId);
    fs.mkdirSync(path.join(runDir, 'reviews'), { recursive: true });
    const store = new VersionStore({ runDir, runId, owner });
    const seed = new AttemptWorkspace(store, 'seed@1', 'seed@1@1');
    seed.write('src/a.ts', 'export const a = 1;\n');
    seed.write('README.md', 'readme\n');
    const committed = seed.commit({ commitKey: 'seed:1' });
    fs.writeFileSync(
      path.join(runDir, 'reviews/review_1.json'),
      JSON.stringify({ findings: [], summary: 'ok' }),
    );
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'tool-demo',
      name: '工具节点',
      roles: [],
      state: {
        manifest_ref: { reducer: { kind: 'replace' }, type: 'ref', initial: null },
        fp: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        valid: { reducer: { kind: 'replace' }, type: 'boolean', initial: false },
        findings_a: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: {
            findings: [
              { id: 'f-1', severity: '一般', location: 'b.ts:1', issue: '同问题', views: ['a'] },
            ],
            summary: 'a',
          },
        },
        findings_b: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: {
            findings: [
              { id: 'f-1', severity: '严重', location: 'b.ts:1', issue: '同问题', views: ['b'] },
              { id: 'f-2', severity: '建议', location: 'a.ts:1', issue: '另一问题' },
            ],
            summary: 'b',
          },
        },
        merged: { reducer: { kind: 'mergeFindings' }, type: 'findings', initial: { findings: [], summary: '' } },
        copied: { reducer: { kind: 'replace' }, type: 'ref', initial: null },
      },
      nodes: [
        {
          id: 't_manifest',
          type: 'tool',
          tool: 'compute_manifest',
          outputs: ['manifest_ref'],
          config: { params: { directory: 'workspace/code_v1', version: 'code_v1' } },
        },
        {
          id: 't_fingerprint',
          type: 'tool',
          tool: 'fingerprint',
          outputs: ['fp'],
          config: { params: { manifestRef: 'workspace/code_v1/manifest.json' } },
        },
        {
          id: 't_validate',
          type: 'tool',
          tool: 'validate_contract',
          outputs: ['valid'],
          config: { params: { contract: 'review_result', artifactRef: 'reviews/review_1.json' } },
        },
        {
          id: 't_merge',
          type: 'tool',
          tool: 'merge_findings',
          inputs: ['findings_a', 'findings_b'],
          outputs: ['merged'],
          config: { params: { inputs: ['findings_a', 'findings_b'] } },
        },
        {
          id: 't_copy',
          type: 'tool',
          tool: 'copy_version',
          outputs: ['copied'],
          config: { params: { sourceVersion: 'code_v1', targetVersion: 'code_input' } },
        },
      ],
      edges: [
        { from: 't_manifest', to: 't_fingerprint' },
        { from: 't_fingerprint', to: 't_validate' },
        { from: 't_validate', to: 't_merge' },
        { from: 't_merge', to: 't_copy' },
      ],
      entry: 't_manifest',
      limits: { maxNodeExecutions: 10, maxSteps: 20 },
    });
    const core = createFakeCoreRuntime({ llm: new ScriptedChatModel([]), appHome: dir });
    const result = await runWorkflow({
      spec,
      owner,
      core,
      runsRoot,
      runId,
    });
    expect(result.status).toBe('completed');
    expect(result.state.manifest_ref).toMatchObject({
      kind: 'manifest',
      ref: 'workspace/code_v1/manifest.json',
      sha256: committed.fingerprint,
    });
    expect(result.state.fp).toBe(committed.fingerprint);
    expect(result.state.valid).toBe(true);
    expect(result.state.merged).toEqual({
      findings: [
        { id: 'f-1', severity: '建议', location: 'a.ts:1', issue: '另一问题' },
        { id: 'f-2', severity: '严重', location: 'b.ts:1', issue: '同问题', views: ['a', 'b'] },
      ],
      summary: expect.stringContaining('a'),
    });
    expect(result.state.copied).toMatchObject({ kind: 'version', ref: 'code_input', sha256: committed.fingerprint });
    const copiedManifest = parseVersionManifest(
      JSON.parse(fs.readFileSync(path.join(result.runDir, 'workspace/code_input/manifest.json'), 'utf8')),
    );
    expect(copiedManifest.fingerprint).toBe(committed.fingerprint);
    expect(result.workLogs).toHaveLength(5);
    expect(result.workLogs.every((log) => log.outcome === 'completed' && log.nodeType === 'tool')).toBe(true);
  });

  it('fails a tool node with contract category and retries once when artifact validation fails', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const runId = 'r-20260202-0002';
    const runDir = path.join(runsRoot, runId);
    fs.mkdirSync(path.join(runDir, 'reviews'), { recursive: true });
    fs.writeFileSync(
      path.join(runDir, 'reviews/bad.json'),
      JSON.stringify({ findings: [], summary: '' }),
    );
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'tool-validation-fail',
      name: '工具校验失败',
      roles: [],
      state: { valid: { reducer: { kind: 'replace' }, type: 'boolean', initial: false } },
      nodes: [
        {
          id: 't_validate',
          type: 'tool',
          tool: 'validate_contract',
          outputs: ['valid'],
          config: { params: { contract: 'review_result', artifactRef: 'reviews/bad.json' } },
        },
      ],
      edges: [],
      entry: 't_validate',
      limits: { maxNodeExecutions: 5, maxSteps: 10 },
    });
    const core = createFakeCoreRuntime({ llm: new ScriptedChatModel([]), appHome: dir });
    const result = await runWorkflow({ spec, owner, core, runsRoot, runId });
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('contract_violation');
    const logs = result.workLogs.filter((log) => log.nodeId === 't_validate');
    expect(logs.map((log) => log.outcome).sort()).toEqual(['abandoned', 'failed']);
  });
});

describe('M2 run_command limits and atomic agent patches', () => {
  it('bounds timeoutMs in the schema and enforces cwd inside staging asynchronously', async () => {
    const paramsSchema = getToolParamsSchema('run_command')!;
    expect(paramsSchema.safeParse({ command: 'echo ok', timeoutMs: MAX_COMMAND_TIMEOUT_MS }).success).toBe(true);
    expect(
      paramsSchema.safeParse({ command: 'echo ok', timeoutMs: MAX_COMMAND_TIMEOUT_MS + 1 }).success,
    ).toBe(false);

    const { dir, owner, runsRoot } = setupEnv();
    const baseSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'run-command-demo',
      name: '命令限制',
      roles: [
        {
          id: 'runner',
          prompt: '运行命令',
          tools: ['run_command', 'write_file'],
          permissions: 'auto',
        },
      ],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [
        { id: 'run', type: 'agent', role: 'runner', task: '执行命令', outputs: ['out'] },
      ],
      edges: [],
      entry: 'run',
      limits: { maxNodeExecutions: 3, maxToolRounds: 8, maxTotalTokens: 100_000 },
    });
    const model = new ScriptedChatModel((callIndex) => {
      if (callIndex === 0) {
        return {
          toolCalls: [
            { id: 'c0', name: 'run_command', arguments: { command: 'node -e "console.log(\'run-ok\')"' } },
          ],
        };
      }
      if (callIndex === 1) {
        return {
          toolCalls: [
            { id: 'c1', name: 'write_file', arguments: { path: 'sub/a.txt', content: 'x' } },
          ],
        };
      }
      if (callIndex === 2) {
        return {
          toolCalls: [
            {
              id: 'c2',
              name: 'run_command',
              arguments: { command: 'node -e "console.log(process.cwd())"', cwd: 'sub' },
            },
          ],
        };
      }
      if (callIndex === 3) {
        return {
          toolCalls: [
            { id: 'c3', name: 'run_command', arguments: { command: 'node -e "1"', cwd: '../' } },
          ],
        };
      }
      if (callIndex === 4) {
        return {
          toolCalls: [
            {
              id: 'c4',
              name: 'run_command',
              arguments: { command: 'node -e "1"', timeoutMs: MAX_COMMAND_TIMEOUT_MS + 1 },
            },
          ],
        };
      }
      return { content: 'done' };
    });
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const result = await runWorkflow({
      spec: baseSpec,
      owner,
      core,
      runsRoot,
      runId: 'r-20260101-c001',
    });
    expect(result.status).toBe('completed');
    const workLog = result.workLogs.find((log) => log.nodeId === 'run')!;
    expect(workLog.toolEvents.map((event) => `${event.name}:${event.status}`)).toEqual([
      'run_command:ok',
      'write_file:ok',
      'run_command:ok',
      'run_command:error',
      'run_command:error',
    ]);
    const lastRequest = model.requests[model.requests.length - 1]!
      .filter((message) => message.role === 'tool')
      .map((message) => message.content)
      .join('\n');
    expect(lastRequest).toContain('run-ok');
    expect(lastRequest).toContain('sub');
    expect(lastRequest).toContain('cwd 越出 staging 工作根');
    expect(lastRequest).toContain('参数校验失败');

    // Async spawn keeps the event loop responsive while a child process runs.
    const { dir: dir2, owner: owner2, runsRoot: runsRoot2 } = setupEnv();
    let ticks = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    const slowModel = new ScriptedChatModel((callIndex) => {
      if (callIndex === 0) {
        timer = setInterval(() => {
          ticks += 1;
        }, 2);
        return {
          toolCalls: [
            {
              id: 'slow',
              name: 'run_command',
              arguments: {
                command: 'node -e "const end=Date.now()+200; while(Date.now()<end){}; console.log(\'slow-done\')"',
              },
            },
          ],
        };
      }
      return { content: 'slow-finished' };
    });
    const slowCore = createFakeCoreRuntime({ llm: slowModel, appHome: dir2 });
    const slowResult = await runWorkflow({
      spec: baseSpec,
      owner: owner2,
      core: slowCore,
      runsRoot: runsRoot2,
      runId: 'r-20260101-c002',
    });
    if (timer !== undefined) clearInterval(timer);
    expect(slowResult.status).toBe('completed');
    expect(ticks).toBeGreaterThan(2);
  });

  it('rejects the whole multi-section patch without writing earlier sections on failure', () => {
    const { owner } = setupEnv();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-patch-atomic-'));
    tempDirs.push(dir);
    const store = new VersionStore({ runDir: dir, runId: 'r-20260101-c003', owner });
    const ws = new AttemptWorkspace(store, 'patch@1', 'patch@1@1');
    ws.write('a.txt', 'a\nb\n');
    const badPatch = [
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,2 +1,2 @@',
      '-a',
      '+A',
      ' b',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,2 +1,2 @@',
      '-nomatch',
      '+X',
      ' b',
      '',
    ].join('\n');
    expect(() => ws.applyPatch(badPatch)).toThrow();
    expect(ws.read('a.txt')).toBe('a\nb\n');
  });
});
