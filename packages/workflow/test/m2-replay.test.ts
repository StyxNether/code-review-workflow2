import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CrashSignalError,
  NodeExecutionError,
  ScriptedChatModel,
  SqliteNodeContextStore,
  StepJournalService,
  closeAllSqliteOwners,
  computePromptState,
  computeSpecHash,
  createFakeCoreRuntime,
  createInitialState,
  createNodeExecutors,
  createWorkflowHost,
  getSqliteOwner,
  migrateSqliteSchema,
  parseWorkflowSpec,
  type CoreRuntimePort,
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

function editingSpec() {
  return parseWorkflowSpec({
    specVersion: 1,
    id: 'replay-edit-demo',
    name: '写工具重放',
    roles: [
      {
        id: 'encoder',
        prompt: '编码',
        tools: ['write_file', 'edit_file', 'apply_patch'],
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
        task: '修改文件',
        outputs: ['code_v1'],
        contract: 'code_result',
      },
    ],
    edges: [],
    entry: 'encode',
    limits: { maxNodeExecutions: 5, maxSteps: 20, maxToolRounds: 8, maxTotalTokens: 100_000 },
  });
}

function resetToolStepToIntent(
  owner: ReturnType<typeof setupEnv>['owner'],
  runId: string,
  attemptKey: string,
  ordinal: number,
): void {
  const rows = owner
    .prepare(
      "SELECT idempotency_key FROM step_journal WHERE run_id = ? AND attempt_key = ? AND step_kind = 'tool' ORDER BY step_seq ASC",
    )
    .all(runId, attemptKey) as Array<{ idempotency_key: string }>;
  const target = rows[ordinal];
  expect(target).toBeDefined();
  owner
    .prepare(
      "UPDATE step_journal SET status = 'intent', result_json = NULL, result_ref = NULL, committed_at = NULL WHERE idempotency_key = ?",
    )
    .run(target!.idempotency_key);
}

function toolEventStatuses(runDir: string, attemptKey: string): string[] {
  const raw = fs.readFileSync(path.join(runDir, 'worklogs', 'encode@1', `${attemptKey}.jsonl`), 'utf8');
  const record = JSON.parse(raw.trim().split('\n').pop()!) as {
    toolEvents?: Array<{ status: string }>;
  };
  return (record.toolEvents ?? []).map((event) => event.status);
}

describe('M2 crash replay of staging write tools', () => {
  it('replays edit_file idempotently even when newText still contains oldText', async () => {
    const { dir, owner, runId, runsRoot, runDir } = setupEnv();
    const spec = editingSpec();
    const specHash = computeSpecHash(spec);
    const node = spec.nodes[0]!;
    const state = createInitialState(spec, {});
    // Two sequential model rounds: first write, second edit.
    const perCallModel = new ScriptedChatModel((callIndex) => {
      if (callIndex === 0) {
        return {
          toolCalls: [{ id: 'w1', name: 'write_file', arguments: { path: 'src/a.ts', content: 'X' } }],
        };
      }
      if (callIndex === 1) {
        return {
          toolCalls: [
            { id: 'e1', name: 'edit_file', arguments: { path: 'src/a.ts', oldText: 'X', newText: 'XX' } },
          ],
        };
      }
      return { content: fence({ files: [{ path: 'src/a.ts' }], summary: 'done' }) };
    });
    const core = createFakeCoreRuntime({ llm: perCallModel, appHome: dir });
    let toolSteps = 0;
    const bundle1 = createWorkflowHost({
      owner,
      core,
      runId,
      runDir,
      runsRoot,
      spec,
      specHash,
      testHooks: {
        afterStep: (kind) => {
          if (kind === 'tool') {
            toolSteps += 1;
            if (toolSteps === 2) throw new CrashSignalError('crash after edit write');
          }
        },
      },
    });
    const exec1 = createNodeExecutors(bundle1.host)[node.id]!;
    await expect(exec1({ node, spec, state })).rejects.toBeInstanceOf(CrashSignalError);
    expect(perCallModel.callCount).toBe(2);
    expect(
      fs.readFileSync(path.join(runDir, '.staging/encode@1/encode@1@1/src/a.ts'), 'utf8'),
    ).toBe('XX');
    // Simulate a crash between the staging write and the step commit.
    resetToolStepToIntent(owner, runId, 'encode@1@1', 1);

    const bundle2 = createWorkflowHost({
      owner,
      core,
      runId,
      runDir,
      runsRoot,
      spec,
      specHash,
    });
    const delta = await createNodeExecutors(bundle2.host)[node.id]!({ node, spec, state });
    expect(delta.code_v1).toMatchObject({ kind: 'version', ref: 'code_v1' });
    expect(
      fs.readFileSync(path.join(runDir, 'workspace/code_v1/src/a.ts'), 'utf8'),
    ).toBe('XX');
    expect(toolEventStatuses(runDir, 'encode@1@1')).toEqual(['ok', 'ok']);
    expect(perCallModel.callCount).toBe(3);
  });

  it('replays multi-file apply_patch idempotently and keeps failed patches atomic', async () => {
    const { dir, owner, runId, runsRoot, runDir } = setupEnv();
    const spec = editingSpec();
    const specHash = computeSpecHash(spec);
    const node = spec.nodes[0]!;
    const state = createInitialState(spec, {});
    const patch = [
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,2 @@',
      '-alpha',
      '+ALPHA',
      ' beta',
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -1,2 +1,2 @@',
      '-one',
      '+ONE',
      ' two',
      '',
    ].join('\n');
    const perCallModel = new ScriptedChatModel((callIndex) => {
      if (callIndex === 0) {
        return {
          toolCalls: [{ id: 'w1', name: 'write_file', arguments: { path: 'src/a.ts', content: 'alpha\nbeta\n' } }],
        };
      }
      if (callIndex === 1) {
        return {
          toolCalls: [{ id: 'w2', name: 'write_file', arguments: { path: 'src/b.ts', content: 'one\ntwo\n' } }],
        };
      }
      if (callIndex === 2) {
        return { toolCalls: [{ id: 'p1', name: 'apply_patch', arguments: { patch } }] };
      }
      return {
        content: fence({
          files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }],
          summary: 'patched',
        }),
      };
    });
    const core = createFakeCoreRuntime({ llm: perCallModel, appHome: dir });
    let toolSteps = 0;
    const bundle1 = createWorkflowHost({
      owner,
      core,
      runId,
      runDir,
      runsRoot,
      spec,
      specHash,
      testHooks: {
        afterStep: (kind) => {
          if (kind === 'tool') {
            toolSteps += 1;
            if (toolSteps === 3) throw new CrashSignalError('crash after patch write');
          }
        },
      },
    });
    const exec1 = createNodeExecutors(bundle1.host)[node.id]!;
    await expect(exec1({ node, spec, state })).rejects.toBeInstanceOf(CrashSignalError);
    expect(perCallModel.callCount).toBe(3);
    resetToolStepToIntent(owner, runId, 'encode@1@1', 2);

    const bundle2 = createWorkflowHost({
      owner,
      core,
      runId,
      runDir,
      runsRoot,
      spec,
      specHash,
    });
    const delta = await createNodeExecutors(bundle2.host)[node.id]!({ node, spec, state });
    expect(delta.code_v1).toMatchObject({ kind: 'version', ref: 'code_v1' });
    expect(
      fs.readFileSync(path.join(runDir, 'workspace/code_v1/src/a.ts'), 'utf8'),
    ).toBe('ALPHA\nbeta\n');
    expect(
      fs.readFileSync(path.join(runDir, 'workspace/code_v1/src/b.ts'), 'utf8'),
    ).toBe('ONE\ntwo\n');
    expect(toolEventStatuses(runDir, 'encode@1@1')).toEqual(['ok', 'ok', 'ok']);
  });
});

describe('M3/M4 replay safety after compaction and external side effects', () => {
  function longTaskSpec(roleTools: string[], contract?: string) {
    return parseWorkflowSpec({
      specVersion: 1,
      id: 'compaction-replay',
      name: '压缩重放',
      roles: [
        {
          id: 'worker',
          prompt: '工作',
          tools: roleTools,
          permissions: 'auto',
        },
      ],
      state: {
        out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        code_v1: { reducer: { kind: 'replace' }, type: 'ref', initial: null },
      },
      nodes: [
        {
          id: 'encode',
          type: 'agent',
          role: 'worker',
          task: `任务：${'请检查并修改这个很长的文件内容。'.repeat(12)}`,
          inputs: [],
          outputs: contract === 'code_result' ? ['code_v1'] : ['out'],
          ...(contract !== undefined ? { contract } : {}),
        },
      ],
      edges: [],
      entry: 'encode',
      limits: { maxNodeExecutions: 5, maxSteps: 20, maxToolRounds: 8, maxTotalTokens: 200_000 },
    });
  }

  it('keeps the persisted task/status tail in the current epoch after compaction crash replay', async () => {
    const { dir, owner, runId, runsRoot, runDir } = setupEnv();
    const spec = longTaskSpec(['write_file']);
    const specHash = computeSpecHash(spec);
    const node = spec.nodes[0]!;
    const state = createInitialState(spec, {});
    const model1 = new ScriptedChatModel([
      {
        toolCalls: [
          { id: 'w1', name: 'write_file', arguments: { path: 'src/a.ts', content: 'x' } },
        ],
      },
      { content: 'never' },
    ]);
    const core1 = createFakeCoreRuntime({ llm: model1, appHome: dir });
    const bundle1 = createWorkflowHost({
      owner,
      core: core1,
      runId,
      runDir,
      runsRoot,
      spec,
      specHash,
      contextTokenBudget: 60,
      testHooks: {
        afterStep: (kind) => {
          if (kind === 'tool') throw new CrashSignalError('crash after compaction tool');
        },
      },
    });
    await expect(
      createNodeExecutors(bundle1.host)[node.id]!({ node, spec, state }),
    ).rejects.toBeInstanceOf(CrashSignalError);
    const store = new SqliteNodeContextStore(owner);
    const contextKey = `${runId}:encode`;
    const epochs = store.listEpochs(contextKey);
    expect(epochs.length).toBeGreaterThanOrEqual(2);
    const currentEpoch = epochs[epochs.length - 1]!.epochNo;

    const model2 = new ScriptedChatModel([{ content: '恢复完成' }]);
    const core2 = createFakeCoreRuntime({ llm: model2, appHome: dir });
    const bundle2 = createWorkflowHost({
      owner,
      core: core2,
      runId,
      runDir,
      runsRoot,
      spec,
      specHash,
      contextTokenBudget: 60,
    });
    const delta = await createNodeExecutors(bundle2.host)[node.id]!({ node, spec, state });
    expect(delta.out).toBe('恢复完成');
    const resumedRequest = model2.requests[0]!.map((message) => message.content).join('\n');
    expect(resumedRequest).toContain('<agent_status>');
    expect(resumedRequest).toContain('任务：');
    const currentUserRows = store
      .listMessages(contextKey, currentEpoch, { attemptKey: 'encode@1@1' })
      .filter((row) => row.status === 'committed' && row.role === 'user');
    expect(currentUserRows.some((row) => row.contentRef.includes('agent_status'))).toBe(true);
  });

  it('detects journal request drift when the prompt summary changes on replay', async () => {
    const { dir, owner, runId, runsRoot, runDir } = setupEnv();
    const spec = longTaskSpec(['write_file']);
    const specHash = computeSpecHash(spec);
    const node = spec.nodes[0]!;
    const state = createInitialState(spec, {});
    const model1 = new ScriptedChatModel([
      {
        toolCalls: [
          { id: 'w1', name: 'write_file', arguments: { path: 'src/a.ts', content: 'x' } },
        ],
      },
      { content: 'never' },
    ]);
    const core1 = createFakeCoreRuntime({ llm: model1, appHome: dir });
    const bundle1 = createWorkflowHost({
      owner,
      core: core1,
      runId,
      runDir,
      runsRoot,
      spec,
      specHash,
      contextTokenBudget: 60,
      testHooks: {
        afterStep: (kind) => {
          if (kind === 'tool') throw new CrashSignalError('crash after compaction tool');
        },
      },
    });
    await expect(
      createNodeExecutors(bundle1.host)[node.id]!({ node, spec, state }),
    ).rejects.toBeInstanceOf(CrashSignalError);
    const store = new SqliteNodeContextStore(owner);
    const contextKey = `${runId}:encode`;
    const epochs = store.listEpochs(contextKey);
    const current = epochs[epochs.length - 1]!;
    const summaryRow = store
      .listMessages(contextKey, current.epochNo)
      .find((row) => row.role === 'system');
    expect(summaryRow).toBeDefined();
    // Mutate the summary content and refresh the epoch fingerprint so only the
    // journal request fingerprint can catch the drift on replay.
    owner
      .prepare('UPDATE node_messages SET content_ref = ? WHERE id = ?')
      .run('summary:篡改后的摘要内容', summaryRow!.id);
    const updated = computePromptState(store, {
      contextKey,
      epochNo: current.epochNo,
      rolePrefixFingerprint: current.newRolePrefixFp ?? 'sha256:role',
      estimateTokens: (text) => core1.context.estimateTokens(text),
    });
    owner
      .prepare('UPDATE node_context_epochs SET new_request_prefix_fp = ? WHERE context_key = ? AND epoch_no = ?')
      .run(updated.requestPrefixFingerprint, contextKey, current.epochNo);

    const model2 = new ScriptedChatModel([{ content: '不应到达' }]);
    const core2 = createFakeCoreRuntime({ llm: model2, appHome: dir });
    const bundle2 = createWorkflowHost({
      owner,
      core: core2,
      runId,
      runDir,
      runsRoot,
      spec,
      specHash,
      contextTokenBudget: 60,
    });
    await expect(
      createNodeExecutors(bundle2.host)[node.id]!({ node, spec, state }),
    ).rejects.toMatchObject({ code: 'replay_prefix_drift' });
    expect(model2.callCount).toBe(0);
  });

  it('does not auto-retry a node after an external side-effect tool executed', async () => {
    const { dir, owner, runId, runsRoot, runDir } = setupEnv();
    const spec = longTaskSpec(['run_command'], 'code_result');
    const specHash = computeSpecHash(spec);
    const node = spec.nodes[0]!;
    const state = createInitialState(spec, {});
    let commandRuns = 0;
    const model = new ScriptedChatModel([
      { toolCalls: [{ id: 'c1', name: 'run_command', arguments: { command: 'node -e "process.exit(0)"' } }] },
      { content: 'invalid-contract' },
      { toolCalls: [{ id: 'c2', name: 'run_command', arguments: { command: 'node -e "process.exit(0)"' } }] },
      { content: fence({ files: [{ path: 'src/a.ts' }], summary: 'should not run' }) },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: dir });
    const bundle = createWorkflowHost({
      owner,
      core,
      runId,
      runDir,
      runsRoot,
      spec,
      specHash,
      toolOverrides: {
        run_command: async () => {
          commandRuns += 1;
          return { ok: true, content: 'ran' };
        },
      },
    });
    await expect(
      createNodeExecutors(bundle.host)[node.id]!({ node, spec, state }),
    ).rejects.toMatchObject({ category: 'contract' });
    expect(commandRuns).toBe(1);
    expect(model.callCount).toBe(2);
    expect(bundle.attempts.listAttempts(runId, 'encode')).toHaveLength(1);
    const log = fs.readFileSync(
      path.join(runDir, 'worklogs/encode@1/encode@1@1.jsonl'),
      'utf8',
    );
    expect(log).toContain('retry.blocked');
  });
});
