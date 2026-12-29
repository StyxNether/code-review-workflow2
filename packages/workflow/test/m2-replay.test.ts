import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CrashSignalError,
  NodeExecutionError,
  ScriptedChatModel,
  StepJournalService,
  closeAllSqliteOwners,
  computeSpecHash,
  createFakeCoreRuntime,
  createInitialState,
  createNodeExecutors,
  createWorkflowHost,
  getSqliteOwner,
  migrateSqliteSchema,
  parseWorkflowSpec,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-replay-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
  migrateSqliteSchema(owner);
  const runId = 'r-20260303-0001';
  const runsRoot = path.join(dir, 'runs');
  const runDir = path.join(runsRoot, runId);
  fs.mkdirSync(runDir, { recursive: true });
  return { dir, owner, runId, runsRoot, runDir };
}

function fence(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
}

function encodeSpec() {
  return parseWorkflowSpec({
    specVersion: 1,
    id: 'replay-demo',
    name: '重放演示',
    roles: [
      {
        id: 'encoder',
        prompt: '编码',
        tools: ['write_file', 'read_file'],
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
        task: '写文件',
        outputs: ['code_v1'],
        contract: 'code_result',
      },
    ],
    edges: [],
    entry: 'encode',
    limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
  });
}

describe('M2 persistent execution replay', () => {
  it('replays completed LLM/tool steps after a crash without repeating model or tool side effects', async () => {
    const { dir, owner, runId, runsRoot, runDir } = setupEnv();
    const spec = encodeSpec();
    const specHash = computeSpecHash(spec);
    const node = spec.nodes[0]!;
    const state = createInitialState(spec, {});
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          {
            id: 'write-1',
            name: 'write_file',
            arguments: { path: 'src/a.ts', content: 'export const a = 1;\n' },
          },
        ],
      },
      { content: fence({ files: [{ path: 'src/a.ts' }] }) },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    let writeCount = 0;
    let crash = true;
    const toolOverrides = {
      write_file: async (args: Record<string, unknown>) => {
        writeCount += 1;
        const stagingDir = path.join(runDir, '.staging', 'encode@1', 'encode@1@1');
        fs.mkdirSync(path.join(stagingDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(stagingDir, String(args.path)), String(args.content), 'utf8');
        return { ok: true, content: 'written' };
      },
    };
    const bundle1 = createWorkflowHost({
      owner,
      core,
      runId,
      runDir,
      runsRoot,
      spec,
      specHash,
      toolOverrides,
      testHooks: {
        afterStep: (kind) => {
          if (kind === 'tool' && crash) {
            crash = false;
            throw new CrashSignalError('simulated crash after tool step');
          }
        },
      },
    });
    const exec1 = createNodeExecutors(bundle1.host)[node.id]!;
    await expect(exec1({ node, spec, state })).rejects.toBeInstanceOf(CrashSignalError);
    expect(model.callCount).toBe(1);
    expect(writeCount).toBe(1);
    expect(bundle1.versions.listVersions()).toEqual([]);
    const attempts1 = bundle1.attempts.listAttempts(runId, 'encode');
    expect(attempts1).toHaveLength(1);
    expect(attempts1[0]).toMatchObject({ attemptKey: 'encode@1@1', status: 'started' });
    const journal = new StepJournalService(owner);
    expect(journal.listForAttempt(runId, 'encode@1@1').map((step) => `${step.stepKind}:${step.status}`)).toEqual([
      'llm:completed',
      'tool:completed',
    ]);
    expect(fs.readFileSync(path.join(runDir, '.staging/encode@1/encode@1@1/src/a.ts'), 'utf8')).toContain(
      'a = 1',
    );

    // Simulated process restart: fresh host, same DB/run/staging, no crash hook.
    const bundle2 = createWorkflowHost({
      owner,
      core,
      runId,
      runDir,
      runsRoot,
      spec,
      specHash,
      toolOverrides,
    });
    const exec2 = createNodeExecutors(bundle2.host)[node.id]!;
    const delta = await exec2({ node, spec, state });
    expect(delta.code_v1).toMatchObject({ kind: 'version', ref: 'code_v1' });
    expect(model.callCount).toBe(2);
    expect(writeCount).toBe(1);
    expect(bundle2.versions.listVersions().map((version) => version.versionName)).toEqual(['code_v1']);
    expect(fs.readFileSync(path.join(runDir, 'workspace/code_v1/src/a.ts'), 'utf8')).toContain('a = 1');
    expect(fs.existsSync(path.join(runDir, '.staging/encode@1/encode@1@1'))).toBe(false);
    const attempts2 = bundle2.attempts.listAttempts(runId, 'encode');
    expect(attempts2[0]).toMatchObject({ attemptKey: 'encode@1@1', status: 'completed' });
    const stepsAfter = journal.listForAttempt(runId, 'encode@1@1');
    expect(stepsAfter.map((step) => `${step.stepKind}:${step.status}`)).toEqual([
      'llm:completed',
      'tool:completed',
      'llm:completed',
    ]);
    const workLog = fs.readFileSync(
      path.join(runDir, 'worklogs/encode@1/encode@1@1.jsonl'),
      'utf8',
    );
    const entries = workLog.trim().split('\n').map((line) => JSON.parse(line) as { outcome: string; attemptKey: string });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ outcome: 'completed', attemptKey: 'encode@1@1' });
  });

  it('does not auto-replay an unfinished external command intent', async () => {
    const { dir, owner, runId, runsRoot, runDir } = setupEnv();
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'external-intent-demo',
      name: '外部命令意图',
      roles: [
        {
          id: 'runner',
          prompt: '执行命令',
          tools: ['run_command'],
          permissions: 'auto',
        },
      ],
      state: {
        out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        {
          id: 'run',
          type: 'agent',
          role: 'runner',
          task: 'Run the external command',
          outputs: ['out'],
        },
      ],
      edges: [],
      entry: 'run',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    });
    const specHash = computeSpecHash(spec);
    const node = spec.nodes[0]!;
    const state = createInitialState(spec, {});
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          { id: 'cmd-1', name: 'run_command', arguments: { command: 'node -e "process.exit(0)"' } },
        ],
      },
      { content: 'should not be reached on replay' },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    let commandExecutions = 0;
    const toolOverrides = {
      run_command: async (): Promise<never> => {
        commandExecutions += 1;
        throw new CrashSignalError('process killed while command was running');
      },
    };
    const bundle1 = createWorkflowHost({
      owner,
      core,
      runId,
      runDir,
      runsRoot,
      spec,
      specHash,
      toolOverrides,
    });
    await expect(
      createNodeExecutors(bundle1.host)[node.id]!({ node, spec, state }),
    ).rejects.toBeInstanceOf(CrashSignalError);
    expect(commandExecutions).toBe(1);
    expect(model.callCount).toBe(1);
    const journal = new StepJournalService(owner);
    const steps = journal.listForAttempt(runId, 'run@1@1');
    expect(steps.find((step) => step.stepKind === 'tool')?.status).toBe('intent');

    const bundle2 = createWorkflowHost({
      owner,
      core,
      runId,
      runDir,
      runsRoot,
      spec,
      specHash,
      toolOverrides,
    });
    await expect(
      createNodeExecutors(bundle2.host)[node.id]!({ node, spec, state }),
    ).rejects.toMatchObject({ name: 'NodeExecutionError', code: 'tool_interrupted' });
    expect(commandExecutions).toBe(1);
    expect(model.callCount).toBe(1);
    const stepsAfter = journal.listForAttempt(runId, 'run@1@1');
    expect(stepsAfter.find((step) => step.stepKind === 'tool')?.status).toBe('interrupted');
    expect(bundle2.attempts.listAttempts(runId, 'run')[0]?.status).toBe('failed');
    const projection = fs.readFileSync(path.join(runDir, 'worklogs/run@1/run@1@1.jsonl'), 'utf8');
    const workLog = JSON.parse(projection.trim()) as { outcome: string; error?: { code: string } };
    expect(workLog.outcome).toBe('failed');
    expect(workLog.error?.code).toBe('tool_interrupted');
    expect(NodeExecutionError).toBeDefined();
  });
});
