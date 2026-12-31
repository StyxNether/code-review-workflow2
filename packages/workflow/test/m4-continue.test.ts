import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalService,
  CrashSignalError,
  RunLockService,
  StepJournalService,
  ScriptedChatModel,
  closeAllSqliteOwners,
  computeSpecHash,
  continueWorkflow,
  createFakeCoreRuntime,
  createRunRecord,
  getBuiltinTemplate,
  getSqliteOwner,
  indexRunRecord,
  migrateSqliteSchema,
  parseWorkflowSpec,
  proposeSpecPatch,
  registerSpecRevision,
  resolveChatExitCode,
  resolveReviewExitCode,
  resolveRunExitCode,
  restartFromVersion,
  RunRecordSchema,
  resumeWorkflow,
  runWorkflow,
  sha256Buffer,
  writeJsonAtomic,
  writeRunRecord,
  type CoreRuntimePort,
  type WorkflowSpec,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-m4-continue-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
  migrateSqliteSchema(owner);
  return { dir, owner, runsRoot: path.join(dir, 'runs') };
}

function fence(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
}

function approvalSpec(): WorkflowSpec {
  return parseWorkflowSpec({
    specVersion: 1,
    id: 'approval-demo',
    name: '人工审批演示',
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

function encodeSpec(): WorkflowSpec {
  return parseWorkflowSpec({
    specVersion: 1,
    id: 'replay-demo',
    name: '重放演示',
    roles: [
      {
        id: 'encoder',
        prompt: '编码',
        tools: ['write_file', 'edit_file', 'read_file'],
        permissions: 'auto',
      },
    ],
    state: {
      requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      code_v1: { reducer: { kind: 'replace' }, type: 'ref', initial: null },
      code_ref: { reducer: { kind: 'replace' }, type: 'ref', initial: null },
    },
    nodes: [
      {
        id: 'encode',
        type: 'agent',
        role: 'encoder',
        task: '写文件',
        inputs: ['requirement'],
        outputs: ['code_v1'],
        contract: 'code_result',
      },
    ],
    edges: [],
    entry: 'encode',
    limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
  });
}

describe('M4 continue: pending approvals, lock and conflict semantics', () => {
  it('continues an interrupted run without consuming pending approvals, then resumes explicitly', async () => {
    const { dir, owner, runsRoot } = setupEnv();
    const runId = 'r-20260408-0001';
    const idleModel = new ScriptedChatModel([]);
    const idleCore: CoreRuntimePort = createFakeCoreRuntime({ llm: idleModel, appHome: dir });
    const interrupted = await runWorkflow({
      spec: approvalSpec(),
      owner,
      core: idleCore,
      runsRoot,
      runId,
      interactionMode: 'interactive',
    });
    expect(interrupted.status).toBe('interrupted');
    expect(interrupted.interrupt?.nodeId).toBe('approve');
    const approvals = new ApprovalService(owner);
    const pending = approvals.listByRun(runId);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.status).toBe('pending');
    expect(pending[0]?.consumedAt).toBeUndefined();

    // continue keeps the pending approval pending and does not run the model.
    const continued = await continueWorkflow({
      owner,
      core: idleCore,
      runsRoot,
      runId,
      interactionMode: 'interactive',
    });
    expect(continued).toMatchObject({ status: 'interrupted', resumed: false, interrupted: true });
    expect(continued.interrupt?.nodeId).toBe('approve');
    expect(idleModel.callCount).toBe(0);
    const stillPending = approvals.listByRun(runId);
    expect(stillPending).toHaveLength(1);
    expect(stillPending[0]).toMatchObject({ status: 'pending' });
    expect(stillPending[0]?.consumedAt).toBeUndefined();
    const eventRows = owner
      .prepare('SELECT type, data_json FROM run_events WHERE run_id = ? ORDER BY seq')
      .all(runId) as Array<{ type: string; data_json: string }>;
    const continuedEvent = eventRows.find((row) => row.type === 'run.continued');
    expect(continuedEvent).toBeDefined();
    expect(JSON.parse(continuedEvent!.data_json)).toMatchObject({
      resumed: false,
      pendingApproval: true,
      nodeId: 'approve',
    });

    // Lock conflict is reported as a typed conflict error.
    const locks = new RunLockService(owner);
    locks.acquire(runId, 'other-owner');
    await expect(
      continueWorkflow({ owner, core: idleCore, runsRoot, runId, interactionMode: 'interactive' }),
    ).rejects.toMatchObject({ name: 'RunControlError', code: 'conflict' });
    locks.release(runId, 'other-owner');

    // Explicit approval still resumes and consumes exactly once.
    const resumeModel = new ScriptedChatModel([{ content: 'approved-result' }]);
    const resumeCore: CoreRuntimePort = createFakeCoreRuntime({
      llm: resumeModel,
      appHome: dir,
    });
    const resumed = await resumeWorkflow({
      owner,
      core: resumeCore,
      runsRoot,
      runId,
      resumeValue: { decision: 'approve', reason: '可以继续' },
      interactionMode: 'interactive',
    });
    expect(resumed.status).toBe('completed');
    expect(resumed.state.result).toBe('approved-result');
    const decided = approvals.listByRun(runId);
    expect(decided[0]).toMatchObject({ status: 'approved' });
    expect(decided[0]?.consumedAt).toBeTruthy();

    // Terminal runs are a conflict; missing runs are not found.
    await expect(
      continueWorkflow({ owner, core: resumeCore, runsRoot, runId }),
    ).rejects.toMatchObject({ name: 'RunControlError', code: 'conflict' });
    await expect(
      continueWorkflow({ owner, core: resumeCore, runsRoot, runId: 'r-20260408-ffff' }),
    ).rejects.toMatchObject({ name: 'RunControlError', code: 'not_found' });
  });

  it('keeps previousRunId when continue finalizes a crashed running run with an interrupt checkpoint', async () => {
    const { dir, owner, runsRoot } = setupEnv();
    const runId = 'r-20260408-0025';
    const core: CoreRuntimePort = createFakeCoreRuntime({
      llm: new ScriptedChatModel([]),
      appHome: dir,
    });
    const run = await runWorkflow({
      spec: approvalSpec(),
      owner,
      core,
      runsRoot,
      runId,
      kind: 'session_round',
      sessionId: 's-20260408-0001',
      previousRunId: 'r-20260408-0001',
      interactionMode: 'interactive',
    });
    expect(run.status).toBe('interrupted');
    const runDir = path.join(runsRoot, runId);
    const record = RunRecordSchema.parse(
      JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')),
    );
    const crashed = RunRecordSchema.parse({ ...record, status: 'running' });
    writeRunRecord(runDir, crashed);
    indexRunRecord(owner, crashed);
    const continued = await continueWorkflow({
      owner,
      core,
      runsRoot,
      runId,
      interactionMode: 'interactive',
    });
    expect(continued.status).toBe('interrupted');
    const after = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')) as {
      status: string;
      previousRunId?: string;
      parentRunId?: string;
    };
    expect(after).toMatchObject({
      status: 'interrupted',
      previousRunId: 'r-20260408-0001',
    });
    expect(after.parentRunId).toBeUndefined();
    expect(
      owner
        .prepare('SELECT parent_run_id, previous_run_id FROM runs WHERE id = ?')
        .get(runId),
    ).toEqual({ parent_run_id: null, previous_run_id: 'r-20260408-0001' });
  });

  it('throws a control error for a crashed run with no checkpoint instead of marking it failed', async () => {
    const { dir, owner, runsRoot } = setupEnv();
    const runId = 'r-20260408-0024';
    const runDir = path.join(runsRoot, runId);
    fs.mkdirSync(runDir, { recursive: true });
    const spec = approvalSpec();
    const specPath = path.join(runDir, 'spec.json');
    writeJsonAtomic(specPath, spec);
    const specHash = computeSpecHash(spec);
    const record = createRunRecord({
      id: runId,
      kind: 'run',
      status: 'running',
      specId: spec.id,
      specHash,
      startedAt: new Date().toISOString(),
      specSnapshotRef: {
        kind: 'file',
        ref: 'spec.json',
        sha256: sha256Buffer(fs.readFileSync(specPath)),
      },
    });
    writeRunRecord(runDir, record);
    indexRunRecord(owner, record);
    const core: CoreRuntimePort = createFakeCoreRuntime({
      llm: new ScriptedChatModel([]),
      appHome: dir,
    });
    await expect(
      continueWorkflow({ owner, core, runsRoot, runId }),
    ).rejects.toMatchObject({ name: 'RunControlError', code: 'invalid_state' });
    const after = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')) as {
      status: string;
    };
    expect(after.status).toBe('running');
    const failedEvents = owner
      .prepare("SELECT COUNT(*) AS count FROM run_events WHERE run_id = ? AND type = 'run.failed'")
      .get(runId) as { count: number };
    expect(failedEvents.count).toBe(0);
  });

  it('rejects continue when the spec snapshot hash drifted', async () => {
    const { dir, owner, runsRoot } = setupEnv();
    const runId = 'r-20260408-0002';
    const model = new ScriptedChatModel([]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: dir });
    const run = await runWorkflow({
      spec: approvalSpec(),
      owner,
      core,
      runsRoot,
      runId,
      interactionMode: 'interactive',
    });
    expect(run.status).toBe('interrupted');
    fs.appendFileSync(path.join(run.runDir, 'spec.json'), '\n');
    await expect(
      continueWorkflow({ owner, core, runsRoot, runId, interactionMode: 'interactive' }),
    ).rejects.toMatchObject({ name: 'RunControlError', code: 'hash_mismatch' });
  });
});

describe('M4 continue: crash recovery replay', () => {
  it('continues a crashed run from checkpoint/journal without repeating model, tool or messages', async () => {
    const { dir, owner, runsRoot } = setupEnv();
    const runId = 'r-20260408-0003';
    const runDir = path.join(runsRoot, runId);
    const spec = encodeSpec();
    const model1 = new ScriptedChatModel([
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
    const core1: CoreRuntimePort = createFakeCoreRuntime({ llm: model1, appHome: dir });
    let writeCount = 0;
    const toolOverrides = {
      write_file: async (args: Record<string, unknown>) => {
        writeCount += 1;
        const stagingDir = path.join(runDir, '.staging', 'encode@1', 'encode@1@1');
        fs.mkdirSync(path.join(stagingDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(stagingDir, String(args.path)), String(args.content), 'utf8');
        return { ok: true, content: 'written' };
      },
    };
    let crash = true;
    await expect(
      runWorkflow({
        spec,
        owner,
        core: core1,
        runsRoot,
        runId,
        toolOverrides,
        testHooks: {
          afterStep: (kind) => {
            if (kind === 'tool' && crash) {
              crash = false;
              throw new CrashSignalError('simulated crash after tool step');
            }
          },
        },
      }),
    ).rejects.toBeInstanceOf(CrashSignalError);
    expect(model1.callCount).toBe(1);
    expect(writeCount).toBe(1);
    const crashedRecord = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')) as {
      status: string;
    };
    expect(crashedRecord.status).toBe('running');
    const journal = new StepJournalService(owner);
    expect(
      journal.listForAttempt(runId, 'encode@1@1').map((step) => `${step.stepKind}:${step.status}`),
    ).toEqual(['llm:completed', 'tool:completed']);
    const userMessagesBefore = owner
      .prepare(
        "SELECT COUNT(*) AS count FROM node_messages WHERE context_key = ? AND epoch_no = 1 AND role = 'user' AND status = 'committed'",
      )
      .get(`${runId}:encode`) as { count: number };
    expect(userMessagesBefore.count).toBeGreaterThan(0);

    // Fresh process: new core/model only contains the remaining response.
    const model2 = new ScriptedChatModel([
      { content: fence({ files: [{ path: 'src/a.ts' }], summary: '完成' }) },
    ]);
    const core2: CoreRuntimePort = createFakeCoreRuntime({ llm: model2, appHome: dir });
    const continued = await continueWorkflow({
      owner,
      core: core2,
      runsRoot,
      runId,
      toolOverrides,
    });
    expect(continued.status).toBe('completed');
    expect(continued.resumed).toBe(true);
    expect(continued.interrupted).toBe(false);
    expect(model2.callCount).toBe(1);
    expect(model1.callCount).toBe(1);
    expect(writeCount).toBe(1);
    expect(continued.versions.map((version) => version.versionName)).toEqual(['code_v1']);
    expect(continued.state.code_v1).toMatchObject({ kind: 'version', ref: 'code_v1' });
    expect(
      fs.readFileSync(path.join(runDir, 'workspace', 'code_v1', 'src', 'a.ts'), 'utf8'),
    ).toContain('export const a = 1;');
    const finalRecord = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')) as {
      status: string;
    };
    expect(finalRecord.status).toBe('completed');
    const attempts = owner
      .prepare('SELECT attempt_key, status FROM node_attempts WHERE run_id = ?')
      .all(runId) as Array<{ attempt_key: string; status: string }>;
    expect(attempts).toEqual([{ attempt_key: 'encode@1@1', status: 'completed' }]);
    const workLogs = continued.workLogs.filter((log) => log.nodeId === 'encode');
    expect(workLogs).toHaveLength(1);
    expect(workLogs[0]?.outcome).toBe('completed');
    // Persisted tail/attempt messages were reused, not duplicated.
    const userMessagesAfter = owner
      .prepare(
        "SELECT COUNT(*) AS count FROM node_messages WHERE context_key = ? AND epoch_no = 1 AND role = 'user' AND status = 'committed'",
      )
      .get(`${runId}:encode`) as { count: number };
    expect(userMessagesAfter.count).toBe(userMessagesBefore.count);
    const toolMessages = owner
      .prepare(
        "SELECT COUNT(*) AS count FROM node_messages WHERE context_key = ? AND role = 'tool' AND status = 'committed'",
      )
      .get(`${runId}:encode`) as { count: number };
    expect(toolMessages.count).toBe(1);
    const eventRows = owner
      .prepare("SELECT data_json FROM run_events WHERE run_id = ? AND type = 'run.continued'")
      .all(runId) as Array<{ data_json: string }>;
    expect(JSON.parse(eventRows[0]!.data_json)).toMatchObject({ resumed: true });
  });
});

describe('M4 restart-from-version: inheritance, seeding and revision selection', () => {
  async function createParent(
    env: ReturnType<typeof setupEnv>,
    options: {
      readonly runId: string;
      readonly disableExec?: boolean;
      readonly severeOnly?: boolean;
    },
  ) {
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          {
            id: 'w1',
            name: 'write_file',
            arguments: { path: 'src/a.ts', content: 'export const a = 1;\n' },
          },
        ],
      },
      { content: fence({ files: [{ path: 'src/a.ts' }], summary: '实现 a' }) },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const result = await runWorkflow({
      spec: encodeSpec(),
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      runId: options.runId,
      input: {
        requirement: '实现 a',
        maxIterations: 2,
        roundsMode: 'up-to',
        severeOnly: options.severeOnly ?? false,
      },
      ...(options.disableExec !== undefined ? { disableExec: options.disableExec } : {}),
    });
    expect(result.status).toBe('completed');
    expect(result.state.code_v1).toMatchObject({ kind: 'version', ref: 'code_v1' });
    return result;
  }

  it('creates a fresh-context run from the latest version, inherits settings and seeds version numbering', async () => {
    const env = setupEnv();
    const parentRunId = 'r-20260408-0010';
    const parent = await createParent(env, { runId: parentRunId, disableExec: true });
    expect(parent.versions.map((v) => v.versionName)).toEqual(['code_v1']);

    const model = new ScriptedChatModel([
      {
        toolCalls: [
          {
            id: 'e1',
            name: 'edit_file',
            arguments: {
              path: 'src/a.ts',
              oldText: 'export const a = 1;',
              newText: 'export const a = 2;',
            },
          },
        ],
      },
      { content: fence({ files: [{ path: 'src/a.ts' }], summary: '更新 a' }) },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const restarted = await restartFromVersion({
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      parentRunId,
      newRunId: 'r-20260408-0011',
    });
    expect(restarted.parentRunId).toBe(parentRunId);
    expect(restarted.newRunId).toBe('r-20260408-0011');
    expect(restarted.fromVersion).toBe('code_v1');
    expect(restarted.inherited).toEqual({
      maxIterations: 2,
      roundsMode: 'up-to',
      severeOnly: false,
      parallelReview: false,
      disableExec: false,
    });
    expect(restarted.run.status).toBe('completed');
    expect(restarted.run.state.requirement).toBe('实现 a');
    expect(restarted.run.state.maxIterations).toBe(2);
    expect(restarted.run.state.roundsMode).toBe('up-to');
    expect(restarted.run.state.severeOnly).toBe(false);
    expect(restarted.run.state.code_v1).toMatchObject({ kind: 'version', ref: 'code_v2' });
    expect(restarted.run.versions.map((v) => v.versionName)).toEqual(
      expect.arrayContaining(['code_v1', 'code_v2']),
    );
    expect(
      fs.readFileSync(
        path.join(restarted.run.runDir, 'workspace', 'code_v2', 'src', 'a.ts'),
        'utf8',
      ),
    ).toContain('export const a = 2;');
    const newRecord = JSON.parse(
      fs.readFileSync(path.join(restarted.run.runDir, 'run.json'), 'utf8'),
    ) as { parentRunId?: string; parentSpecHash?: string; kind: string; sessionId?: string };
    expect(newRecord).toMatchObject({
      parentRunId,
      parentSpecHash: parent.specHash,
      kind: 'restart',
    });
    expect(newRecord.sessionId).toBeUndefined();
    // Fresh context: distinct contextKey per run, old context untouched.
    const parentContext = env.owner
      .prepare('SELECT context_key FROM node_contexts WHERE context_key = ?')
      .get(`${parentRunId}:encode`);
    const newContext = env.owner
      .prepare('SELECT context_key FROM node_contexts WHERE context_key = ?')
      .get('r-20260408-0011:encode');
    expect(parentContext).toBeDefined();
    expect(newContext).toBeDefined();
    const parentEvents = env.owner
      .prepare('SELECT type, data_json FROM run_events WHERE run_id = ? ORDER BY seq')
      .all(parentRunId) as Array<{ type: string; data_json: string }>;
    const restartedEvent = parentEvents.find((event) => event.type === 'run.restarted');
    expect(restartedEvent).toBeDefined();
    expect(JSON.parse(restartedEvent!.data_json)).toMatchObject({
      runId: 'r-20260408-0011',
      parentRunId,
      fromVersion: 'code_v1',
      status: 'completed',
    });
  });

  it('honours explicit overrides, ORs severe-only, parses fromVersion forms and rejects invalid versions', async () => {
    const env = setupEnv();
    const parentRunId = 'r-20260408-0012';
    await createParent(env, { runId: parentRunId });
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          {
            id: 'e1',
            name: 'edit_file',
            arguments: {
              path: 'src/a.ts',
              oldText: 'export const a = 1;',
              newText: 'export const a = 3;',
            },
          },
        ],
      },
      { content: fence({ files: [{ path: 'src/a.ts' }] }) },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const restarted = await restartFromVersion({
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      parentRunId,
      newRunId: 'r-20260408-0013',
      fromVersion: 'v1',
      maxIterations: 4,
      roundsMode: 'exact',
      severeOnly: true,
    });
    expect(restarted.fromVersion).toBe('code_v1');
    expect(restarted.inherited).toMatchObject({
      maxIterations: 4,
      roundsMode: 'exact',
      severeOnly: true,
      disableExec: false,
    });
    expect(restarted.run.state.maxIterations).toBe(4);
    expect(restarted.run.state.roundsMode).toBe('exact');
    expect(restarted.run.state.severeOnly).toBe(true);
    expect(
      fs.readFileSync(
        path.join(restarted.run.runDir, 'workspace', 'code_v2', 'src', 'a.ts'),
        'utf8',
      ),
    ).toContain('export const a = 3;');

    await expect(
      restartFromVersion({
        owner: env.owner,
        core,
        runsRoot: env.runsRoot,
        parentRunId,
        newRunId: 'r-20260408-0014',
        fromVersion: 'v9',
      }),
    ).rejects.toMatchObject({ name: 'RunControlError', code: 'invalid_version' });
    expect(fs.existsSync(path.join(env.runsRoot, 'r-20260408-0014'))).toBe(false);
    await expect(
      restartFromVersion({
        owner: env.owner,
        core,
        runsRoot: env.runsRoot,
        parentRunId,
        newRunId: 'r-20260408-0025',
        fromVersion: 'code_base',
      }),
    ).rejects.toMatchObject({ name: 'RunControlError', code: 'invalid_version' });

    // severe-only is OR-inherited from the parent even when no override is passed.
    const severeParentId = 'r-20260408-0021';
    await createParent(env, { runId: severeParentId, severeOnly: true });
    const severeModel = new ScriptedChatModel([
      {
        toolCalls: [
          {
            id: 'e2',
            name: 'edit_file',
            arguments: {
              path: 'src/a.ts',
              oldText: 'export const a = 1;',
              newText: 'export const a = 5;',
            },
          },
        ],
      },
      { content: fence({ files: [{ path: 'src/a.ts' }] }) },
    ]);
    const severeCore: CoreRuntimePort = createFakeCoreRuntime({
      llm: severeModel,
      appHome: env.dir,
    });
    const severeRestart = await restartFromVersion({
      owner: env.owner,
      core: severeCore,
      runsRoot: env.runsRoot,
      parentRunId: severeParentId,
      newRunId: 'r-20260408-0022',
      severeOnly: false,
    });
    expect(severeRestart.inherited.severeOnly).toBe(true);
    expect(severeRestart.run.state.severeOnly).toBe(true);
  });

  it('inherits parallel-review flavour and uses approved spec revisions when requested', async () => {
    const env = setupEnv();
    const parallelSpec = parseWorkflowSpec({
      specVersion: 1,
      id: 'parallel-flavour',
      name: '并行风格',
      roles: [],
      nodes: [{ id: 'gate', type: 'gate', condition: 'always' }],
      edges: [],
      entry: 'gate',
      limits: { maxNodeExecutions: 2, maxSteps: 4 },
      metadata: { templateOf: 'parallel-review' },
    });
    const emptyCore: CoreRuntimePort = createFakeCoreRuntime({
      llm: new ScriptedChatModel([]),
      appHome: env.dir,
    });
    await runWorkflow({
      spec: parallelSpec,
      owner: env.owner,
      core: emptyCore,
      runsRoot: env.runsRoot,
      runId: 'r-20260408-0015',
    });
    const parallelRestart = await restartFromVersion({
      owner: env.owner,
      core: emptyCore,
      runsRoot: env.runsRoot,
      parentRunId: 'r-20260408-0015',
      newRunId: 'r-20260408-0016',
    });
    expect(parallelRestart.inherited.parallelReview).toBe(true);
    expect(parallelRestart.inherited.disableExec).toBe(false);

    // Approved spec revision applies to the restarted run only.
    const parentRunId = 'r-20260408-0017';
    await createParent(env, { runId: parentRunId });
    const spec = encodeSpec();
    const base = registerSpecRevision(env.owner, { workflowId: spec.id, spec });
    const proposal = await proposeSpecPatch(
      env.owner,
      {
        workflowId: spec.id,
        baseRevisionId: base.id,
        patch: [{ op: 'replace', path: '/nodes/0/task', value: '写文件（修订版）' }],
        rationale: '更新任务描述',
        actor: 'agent',
      },
      { approvalPolicy: 'policy_allowed', autoApprove: true },
    );
    expect(proposal.status).toBe('approved');
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          {
            id: 'e1',
            name: 'edit_file',
            arguments: {
              path: 'src/a.ts',
              oldText: 'export const a = 1;',
              newText: 'export const a = 4;',
            },
          },
        ],
      },
      { content: fence({ files: [{ path: 'src/a.ts' }] }) },
    ]);
    const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: env.dir });
    const revised = await restartFromVersion({
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      parentRunId,
      newRunId: 'r-20260408-0018',
      revisionId: proposal.revisionId,
    });
    expect(revised.specRevision).toBe(proposal.revisionId);
    expect(revised.run.specHash).toBe(proposal.revision?.specHash);
    const revisedSpec = JSON.parse(
      fs.readFileSync(path.join(revised.run.runDir, 'spec.json'), 'utf8'),
    ) as { nodes: Array<{ task: string }> };
    expect(revisedSpec.nodes[0]?.task).toBe('写文件（修订版）');
    const revisedRecord = JSON.parse(
      fs.readFileSync(path.join(revised.run.runDir, 'run.json'), 'utf8'),
    ) as { specRevision?: string };
    expect(revisedRecord.specRevision).toBe(proposal.revisionId);
  });

  it('rejects cross-workflow spec revisions and missing parent state snapshots', async () => {
    const env = setupEnv();
    const parentRunId = 'r-20260408-0026';
    await createParent(env, { runId: parentRunId });
    // Approved revision of an unrelated workflow cannot be used for restart.
    const otherSpec = parseWorkflowSpec(getBuiltinTemplate('single-review'));
    const foreign = registerSpecRevision(env.owner, {
      workflowId: otherSpec.id,
      spec: otherSpec,
    });
    const core: CoreRuntimePort = createFakeCoreRuntime({
      llm: new ScriptedChatModel([]),
      appHome: env.dir,
    });
    await expect(
      restartFromVersion({
        owner: env.owner,
        core,
        runsRoot: env.runsRoot,
        parentRunId,
        newRunId: 'r-20260408-0027',
        revisionId: foreign.id,
      }),
    ).rejects.toMatchObject({ name: 'RunControlError', code: 'conflict' });

    // Missing state snapshot fails explicitly instead of silently losing inheritance.
    fs.rmSync(path.join(env.runsRoot, parentRunId, 'state.json'));
    await expect(
      restartFromVersion({
        owner: env.owner,
        core,
        runsRoot: env.runsRoot,
        parentRunId,
        newRunId: 'r-20260408-0028',
      }),
    ).rejects.toMatchObject({ name: 'RunControlError', code: 'invalid_state' });
  });

  it('applies explicit modelRef overrides to the restarted Spec while settings defaults leave it untouched', async () => {
    const env = setupEnv();
    const parentRunId = 'r-20260408-0031';
    const baseSpec = encodeSpec();
    const parentSpec = parseWorkflowSpec({
      ...(JSON.parse(JSON.stringify(baseSpec)) as Record<string, unknown>),
      roles: baseSpec.roles.map((role) => ({ ...role, model: 'old/model' })),
    });
    const parentModel = new ScriptedChatModel([
      {
        toolCalls: [
          { id: 'w1', name: 'write_file', arguments: { path: 'src/a.ts', content: 'export const a = 1;\n' } },
        ],
      },
      { content: fence({ files: [{ path: 'src/a.ts' }], summary: '实现 a' }) },
    ]);
    const parentCore = createFakeCoreRuntime({ llm: parentModel, appHome: env.dir });
    const parent = await runWorkflow({
      spec: parentSpec,
      owner: env.owner,
      core: parentCore,
      runsRoot: env.runsRoot,
      runId: parentRunId,
      input: { requirement: '实现 a' },
    });
    expect(parent.status).toBe('completed');

    const childModel = new ScriptedChatModel([
      {
        toolCalls: [
          {
            id: 'e1',
            name: 'edit_file',
            arguments: {
              path: 'src/a.ts',
              oldText: 'export const a = 1;',
              newText: 'export const a = 2;',
            },
          },
        ],
      },
      { content: fence({ files: [{ path: 'src/a.ts' }], summary: '更新 a' }) },
    ]);
    const childCore = createFakeCoreRuntime({ llm: childModel, appHome: env.dir });
    const restarted = await restartFromVersion({
      owner: env.owner,
      core: childCore,
      runsRoot: env.runsRoot,
      parentRunId,
      newRunId: 'r-20260408-0032',
      modelRef: 'new/model',
    });
    expect(restarted.run.status).toBe('completed');
    const childSpec = JSON.parse(
      fs.readFileSync(path.join(restarted.run.runDir, 'spec.json'), 'utf8'),
    ) as { roles: Array<{ model?: string }>; nodes: Array<{ config?: { model?: string } }> };
    expect(childSpec.roles[0]?.model).toBe('new/model');
    expect(childSpec.nodes[0]?.config?.model).toBe('new/model');
    const childRecord = JSON.parse(
      fs.readFileSync(path.join(restarted.run.runDir, 'run.json'), 'utf8'),
    ) as { modelRef?: string };
    expect(childRecord.modelRef).toBe('new/model');

    // Settings-derived default modelRef only: Spec/revision untouched.
    const settingsModel = new ScriptedChatModel([
      {
        toolCalls: [
          {
            id: 'e2',
            name: 'edit_file',
            arguments: {
              path: 'src/a.ts',
              oldText: 'export const a = 1;',
              newText: 'export const a = 3;',
            },
          },
        ],
      },
      { content: fence({ files: [{ path: 'src/a.ts' }], summary: '再次更新 a' }) },
    ]);
    const settingsCore = createFakeCoreRuntime({ llm: settingsModel, appHome: env.dir });
    const defaultRestart = await restartFromVersion({
      owner: env.owner,
      core: settingsCore,
      runsRoot: env.runsRoot,
      parentRunId,
      newRunId: 'r-20260408-0033',
      defaultModelRef: 'settings/model',
    });
    expect(defaultRestart.run.status).toBe('completed');
    const defaultSpec = JSON.parse(
      fs.readFileSync(path.join(defaultRestart.run.runDir, 'spec.json'), 'utf8'),
    ) as { roles: Array<{ model?: string }>; nodes: Array<{ config?: { model?: string } }> };
    expect(defaultSpec.roles[0]?.model).toBe('old/model');
    expect(defaultSpec.nodes[0]?.config?.model).toBeUndefined();
    expect(defaultRestart.run.specHash).toBe(parent.specHash);
    const defaultRecord = JSON.parse(
      fs.readFileSync(path.join(defaultRestart.run.runDir, 'run.json'), 'utf8'),
    ) as { modelRef?: string };
    expect(defaultRecord.modelRef).toBe('settings/model');
  });

  it('rejects restart input control overrides, out-of-range values and undeclared keys', async () => {
    const env = setupEnv();
    const parentRunId = 'r-20260408-0034';
    await createParent(env, { runId: parentRunId });
    const core = createFakeCoreRuntime({ llm: new ScriptedChatModel([]), appHome: env.dir });
    const cases: Array<{ readonly input: Record<string, unknown> }> = [
      { input: { maxIterations: 999 } },
      { input: { roundsMode: 'bogus' } },
      { input: { severeOnly: 'yes' } },
      { input: { _nodeExecutions: ['x'] } },
      { input: { fixRounds: 10 } },
      { input: { undeclared_key: true } },
    ];
    let offset = 0;
    for (const item of cases) {
      offset += 1;
      const newRunId = `r-20260408-004${offset}`;
      await expect(
        restartFromVersion({
          owner: env.owner,
          core,
          runsRoot: env.runsRoot,
          parentRunId,
          newRunId,
          input: item.input,
        }),
      ).rejects.toMatchObject({ name: 'RunControlError', code: 'invalid_options' });
      expect(fs.existsSync(path.join(env.runsRoot, newRunId))).toBe(false);
    }
  });

  it('fails restart with hash_mismatch when parent artifacts drifted', async () => {
    const env = setupEnv();
    const parentRunId = 'r-20260408-0019';
    await createParent(env, { runId: parentRunId });
    const versionFile = path.join(env.runsRoot, parentRunId, 'workspace', 'code_v1', 'src', 'a.ts');
    fs.writeFileSync(versionFile, 'export const a = 999;\n', 'utf8');
    const core: CoreRuntimePort = createFakeCoreRuntime({
      llm: new ScriptedChatModel([]),
      appHome: env.dir,
    });
    await expect(
      restartFromVersion({
        owner: env.owner,
        core,
        runsRoot: env.runsRoot,
        parentRunId,
        newRunId: 'r-20260408-0020',
      }),
    ).rejects.toMatchObject({ name: 'RunControlError', code: 'hash_mismatch' });
    expect(fs.existsSync(path.join(env.runsRoot, 'r-20260408-0020'))).toBe(false);
  });

  it('rejects parallelReview conflicts with a non-parallel revision and reports the actual flavour', async () => {
    const env = setupEnv();
    const parentRunId = 'r-20260408-0041';
    await createParent(env, { runId: parentRunId });
    const parentSpecRaw = JSON.parse(
      fs.readFileSync(path.join(env.runsRoot, parentRunId, 'spec.json'), 'utf8'),
    ) as WorkflowSpec;
    const base = registerSpecRevision(env.owner, {
      workflowId: parentSpecRaw.id,
      spec: parentSpecRaw,
    });
    const proposal = await proposeSpecPatch(
      env.owner,
      {
        workflowId: parentSpecRaw.id,
        baseRevisionId: base.id,
        patch: [{ op: 'replace', path: '/name', value: '修订名称' }],
        rationale: '修订',
      },
      { approvalPolicy: 'policy_allowed', autoApprove: true },
    );
    expect(proposal.status).toBe('approved');
    const core = createFakeCoreRuntime({
      llm: new ScriptedChatModel([{ content: 'ok' }]),
      appHome: env.dir,
    });
    await expect(
      restartFromVersion({
        owner: env.owner,
        core,
        runsRoot: env.runsRoot,
        parentRunId,
        newRunId: 'r-20260408-0042',
        revisionId: proposal.revisionId,
        parallelReview: true,
      }),
    ).rejects.toMatchObject({ name: 'RunControlError', code: 'conflict' });
    expect(fs.existsSync(path.join(env.runsRoot, 'r-20260408-0042'))).toBe(false);

    const parallelRevisionSpec = parseWorkflowSpec({
      ...parentSpecRaw,
      roles: [],
      state: {},
      nodes: [{ id: 'g', type: 'gate', condition: 'always' }],
      edges: [],
      entry: 'g',
      metadata: { templateOf: 'parallel-review' },
    });
    const parallelRevision = registerSpecRevision(env.owner, {
      workflowId: parallelRevisionSpec.id,
      spec: parallelRevisionSpec,
    });
    const restarted = await restartFromVersion({
      owner: env.owner,
      core,
      runsRoot: env.runsRoot,
      parentRunId,
      newRunId: 'r-20260408-0043',
      revisionId: parallelRevision.id,
    });
    expect(restarted.inherited.parallelReview).toBe(true);
    expect(restarted.specRevision).toBe(parallelRevision.id);
  });
});

describe('M4 exit-code semantics', () => {
  it('maps run/chat/review outcomes to 0/1/2 consistently', () => {
    expect(resolveRunExitCode({ status: 'completed', blockingCount: 0 })).toBe(0);
    expect(resolveRunExitCode({ status: 'completed', blockingCount: 2 })).toBe(1);
    expect(resolveRunExitCode({ status: 'failed' })).toBe(2);
    expect(resolveRunExitCode({ status: 'budget_exhausted' })).toBe(2);
    expect(resolveRunExitCode({ status: 'interrupted' })).toBe(2);
    expect(resolveChatExitCode(undefined)).toBe(0);
    expect(resolveChatExitCode({ status: 'completed', blockingCount: 0 })).toBe(0);
    expect(resolveChatExitCode({ status: 'completed', blockingCount: 1 })).toBe(1);
    expect(resolveChatExitCode({ status: 'cancelled' })).toBe(2);
    expect(resolveReviewExitCode({ status: 'completed', severeCount: 1, jsonMode: false })).toBe(0);
    expect(resolveReviewExitCode({ status: 'completed', severeCount: 1, jsonMode: true })).toBe(1);
    expect(resolveReviewExitCode({ status: 'completed', severeCount: 0, jsonMode: true })).toBe(0);
    expect(resolveReviewExitCode({ status: 'failed', severeCount: 1, jsonMode: true })).toBe(2);
    // Ensure the builtin template import remains usable for future session CLI wiring.
    expect(getBuiltinTemplate('chat-session')).toBeDefined();
  });
});
