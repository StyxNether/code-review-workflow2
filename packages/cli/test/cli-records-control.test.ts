import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalService,
  ScriptedChatModel,
  appendRunEvent,
  closeSqliteOwner,
  createFakeCoreRuntime,
  createRunRecord,
  getSqliteOwner,
  migrateSqliteSchema,
  readStateSnapshotSafe,
  runWorkflow,
  writeJsonAtomic,
  type CoreRuntimePort,
  type ScriptedModelEntry,
} from '@crw2/workflow';
import {
  CLEAN_ENCODE_SCRIPT,
  cleanupTemp,
  fakeCore,
  fence,
  invokeCli,
  makeWorkspace,
} from './helpers.js';

afterEach(() => {
  cleanupTemp();
});

function runDirs(appHome: string): string[] {
  const root = path.join(appHome, 'runs');
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(root, entry.name))
    .sort();
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
}

const EXISTING_RESTART_SCRIPT: ScriptedModelEntry[] = [
  { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
  { content: fence({ findings: [], summary: '重启后复审通过' }) },
];

describe('CLI records commands: runs/sessions/show', () => {
  it('lists runs/sessions with exit 0, shows details and annotates stale running records', async () => {
    const ws = makeWorkspace();
    const run = await invokeCli(['run', '实现 add'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, CLEAN_ENCODE_SCRIPT).core,
    });
    expect(run.code).toBe(0);
    const dir = runDirs(ws.appHome)[0]!;
    const runId = path.basename(dir);
    const list = await invokeCli(['runs'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(list.code).toBe(0);
    expect(list.stdout).toContain(runId);
    expect(list.stdout).toContain('completed');
    const listJson = await invokeCli(['runs', '--json', '--status', 'completed'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    const parsed = JSON.parse(listJson.stdout) as {
      runs: Array<{ record: { id: string; status: string }; possiblyInterrupted: boolean }>;
    };
    expect(parsed.runs[0]?.record.id).toBe(runId);
    expect(parsed.runs[0]?.possiblyInterrupted).toBe(false);

    const sessionsEmpty = await invokeCli(['sessions'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(sessionsEmpty.code).toBe(0);

    const show = await invokeCli(['show', runId], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(show.code).toBe(0);
    expect(show.stdout).toContain('状态：completed');
    expect(show.stdout).toContain('版本：code_v1');
    const showLatest = await invokeCli(['show'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(showLatest.code).toBe(0);
    expect(showLatest.stdout).toContain(runId);

    // Stale running record (>30 min without heartbeat/write): annotated, exit 0.
    const staleDir = path.join(ws.appHome, 'runs', 'r-20260101-abcd');
    fs.mkdirSync(staleDir, { recursive: true });
    const staleRecord = createRunRecord({
      id: 'r-20260101-abcd',
      kind: 'run',
      specId: 'single-review',
      specHash: 'sha256:stale',
      status: 'running',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    const staleRunFile = path.join(staleDir, 'run.json');
    writeJsonAtomic(staleRunFile, staleRecord);
    const staleTime = new Date('2026-01-01T00:00:00.000Z');
    fs.utimesSync(staleRunFile, staleTime, staleTime);
    const staleNow = () => new Date('2026-01-01T01:00:00.000Z');
    const staleList = await invokeCli(['runs'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      now: staleNow,
    });
    expect(staleList.code).toBe(0);
    expect(staleList.stdout).toContain('r-20260101-abcd');
    expect(staleList.stdout).toContain('可能已中断');
    expect(staleList.stdout).toContain('possibly interrupted');
    const staleShow = await invokeCli(['show', 'r-20260101-abcd'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      now: staleNow,
    });
    expect(staleShow.code).toBe(0);
    expect(staleShow.stdout).toContain('可能已中断');
  });

  it('returns exit 2 for runs/sessions usage errors while record reads stay exit 0', async () => {
    const ws = makeWorkspace();
    const badRuns = await invokeCli(['runs', '--limit', 'nope'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(badRuns.code).toBe(2);
    expect(badRuns.stderr).toContain('--limit');

    const extraRuns = await invokeCli(['runs', 'unexpected'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(extraRuns.code).toBe(2);
    const badSessions = await invokeCli(['sessions', '--bogus'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(badSessions.code).toBe(2);

    const readable = await invokeCli(['runs', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(readable.code).toBe(0);
    expect(JSON.parse(readable.stdout)).toEqual({ runs: [] });
  });

  it('degrades show for corrupt/missing primary records and exits 2; cancelled records exit 2', async () => {
    const ws = makeWorkspace();
    const degradedDir = path.join(ws.appHome, 'runs', 'r-20260101-beef');
    fs.mkdirSync(degradedDir, { recursive: true });
    fs.writeFileSync(path.join(degradedDir, 'run.json'), '{not json', 'utf8');
    const logLines = [
      { seq: 1, type: 'run.started', data: { runId: 'r-20260101-beef', specId: 'single-review', specHash: 'sha256:abc' }, ts: '2026-01-01T00:00:00.000Z' },
      { seq: 2, type: 'run.completed', data: { status: 'completed' }, ts: '2026-01-01T00:00:01.000Z' },
    ];
    fs.writeFileSync(
      path.join(degradedDir, 'log.jsonl'),
      `${logLines.map((line) => JSON.stringify(line)).join('\n')}\n`,
      'utf8',
    );
    const degraded = await invokeCli(['show', 'r-20260101-beef'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(degraded.code).toBe(2);
    expect(degraded.stdout).toContain('降级展示');
    expect(degraded.stdout).toContain('损坏');
    expect(degraded.stdout).toContain('single-review');
    const degradedJson = await invokeCli(['show', 'r-20260101-beef', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(degradedJson.code).toBe(2);
    const parsedDegraded = JSON.parse(degradedJson.stdout) as {
      ok: boolean;
      degraded: boolean;
      recovered?: { specId?: string };
    };
    expect(parsedDegraded.ok).toBe(false);
    expect(parsedDegraded.degraded).toBe(true);
    expect(parsedDegraded.recovered?.specId).toBe('single-review');

    const missing = await invokeCli(['show', 'r-20260101-ffff'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(missing.code).toBe(2);
    const badId = await invokeCli(['show', '../evil'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(badId.code).toBe(2);

    const cancelledDir = path.join(ws.appHome, 'runs', 'r-20260101-cafe');
    fs.mkdirSync(cancelledDir, { recursive: true });
    const cancelled = createRunRecord({
      id: 'r-20260101-cafe',
      kind: 'run',
      specId: 'single-review',
      specHash: 'sha256:cancel',
      status: 'cancelled',
    });
    writeJsonAtomic(path.join(cancelledDir, 'run.json'), cancelled);
    const cancelledShow = await invokeCli(['show', 'r-20260101-cafe'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(cancelledShow.code).toBe(2);
    expect(cancelledShow.stdout).toContain('cancelled');
  });
});

describe('CLI control commands: continue/restart-from-version/resume', () => {
  it('restarts from a version with inheritance rules and admin overrides', async () => {
    const ws = makeWorkspace();
    const parentRun = await invokeCli(
      ['run', '实现 add', '--max-iter', '0', '--rounds-mode', 'exact', '--severe-only'],
      {
        appHome: ws.appHome,
        homeDir: ws.homeDir,
        cwd: ws.cwd,
        core: fakeCore(ws.appHome, CLEAN_ENCODE_SCRIPT).core,
      },
    );
    expect(parentRun.code).toBe(0);
    const parentDir = runDirs(ws.appHome)[0]!;
    const parentId = path.basename(parentDir);

    const restarted = await invokeCli(
      [
        'restart-from-version',
        parentId,
        '--from-version',
        '1',
        '--no-exec',
        '--thinking',
        'high',
        '--permission-mode',
        'auto',
      ],
      {
        appHome: ws.appHome,
        homeDir: ws.homeDir,
        cwd: ws.cwd,
        core: fakeCore(ws.appHome, EXISTING_RESTART_SCRIPT).core,
      },
    );
    expect(restarted.code).toBe(0);
    expect(restarted.stdout).toContain(`parent=${parentId}`);
    expect(restarted.stdout).toContain('from=code_v1');
    expect(restarted.stdout).toContain('maxIterations=0');
    expect(restarted.stdout).toContain('roundsMode=exact');
    expect(restarted.stdout).toContain('severeOnly=true');
    expect(restarted.stdout).toContain('parallelReview=false');
    expect(restarted.stdout).toContain('disableExec=true');

    const dirs = runDirs(ws.appHome);
    expect(dirs).toHaveLength(2);
    const childDir = dirs.find((dir) => path.basename(dir) !== parentId)!;
    const childRecord = readJson(path.join(childDir, 'run.json'));
    expect(childRecord.parentRunId).toBe(parentId);
    expect(childRecord.disableExec).toBe(true);
    expect(childRecord.status).toBe('completed');
    const childSpec = readJson(path.join(childDir, 'spec.json')) as {
      roles: Array<{ thinking?: string; permissions?: unknown }>;
    };
    expect(childSpec.roles.every((role) => role.thinking === 'high')).toBe(true);
    expect(childSpec.roles.every((role) => role.permissions === 'auto')).toBe(true);
    const childState = readStateSnapshotSafe(childDir);
    expect(childState.data?.state).toMatchObject({
      maxIterations: 0,
      roundsMode: 'exact',
      severeOnly: true,
    });

    // resume alias works and does not inherit --no-exec from the parent.
    const noExecParent = await invokeCli(['run', '实现 add', '--no-exec'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, CLEAN_ENCODE_SCRIPT).core,
    });
    expect(noExecParent.code).toBe(0);
    const noExecDir = runDirs(ws.appHome).find(
      (dir) => readJson(path.join(dir, 'run.json')).disableExec === true && path.basename(dir) !== parentId,
    )!;
    const noExecParentId = path.basename(noExecDir);
    const resumed = await invokeCli(['resume', noExecParentId, '--severe-only'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, EXISTING_RESTART_SCRIPT).core,
    });
    expect(resumed.code).toBe(0);
    expect(resumed.stdout).toContain('disableExec=false');
    expect(resumed.stdout).toContain('severeOnly=true');
    const resumedDir = runDirs(ws.appHome).find(
      (dir) =>
        readJson(path.join(dir, 'run.json')).parentRunId === noExecParentId,
    )!;
    expect(readJson(path.join(resumedDir, 'run.json')).disableExec).toBe(false);
  });

  it('restart streams only the new run events and documents child-run exclusion', async () => {
    const ws = makeWorkspace();
    const parentRun = await invokeCli(['run', '实现 add'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, CLEAN_ENCODE_SCRIPT).core,
    });
    expect(parentRun.code).toBe(0);
    const parentId = path.basename(runDirs(ws.appHome)[0]!);

    const owner = getSqliteOwner(path.join(ws.base, 'external-restart-events.db'));
    migrateSqliteSchema(owner);
    const externalRunDir = path.join(ws.base, 'external-restart-run');
    fs.mkdirSync(externalRunDir, { recursive: true });
    let injected = false;
    const base = fakeCore(ws.appHome, EXISTING_RESTART_SCRIPT);
    const core: CoreRuntimePort = {
      ...base.core,
      llm: {
        ...base.core.llm,
        createModel(input) {
          if (!injected) {
            injected = true;
            appendRunEvent(owner, {
              runDir: externalRunDir,
              runId: 'r-20260101-dddd',
              type: 'node.started',
              data: { nodeId: 'FOREIGN_RESTART_MARKER' },
            });
          }
          return base.core.llm.createModel(input);
        },
      },
    };
    const restarted = await invokeCli(['restart-from-version', parentId], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core,
    });
    expect(restarted.code).toBe(0);
    expect(injected).toBe(true);
    expect(restarted.stdout).toContain('run.started');
    expect(restarted.stdout).not.toContain('FOREIGN_RESTART_MARKER');
    expect(restarted.stdout).not.toContain('run.restarted');

    const restartHelp = await invokeCli(['restart-from-version', '--help'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(restartHelp.code).toBe(0);
    expect(restartHelp.stdout).toContain('不含子 run');
    expect(restartHelp.stdout).toContain('--permission-mode');
    const runHelp = await invokeCli(['run', '--help'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(runHelp.stdout).toContain('不含子 run');
  });

  it('restart-from-version --model overrides restarted Spec roles/agent nodes and run.modelRef', async () => {
    const ws = makeWorkspace();
    const parentRun = await invokeCli(['run', '实现 add', '--model', 'old/model'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, CLEAN_ENCODE_SCRIPT).core,
    });
    expect(parentRun.code).toBe(0);
    const parentDir = runDirs(ws.appHome)[0]!;
    const parentId = path.basename(parentDir);
    const parentSpec = readJson(path.join(parentDir, 'spec.json')) as {
      roles: Array<{ model?: string }>;
    };
    expect(parentSpec.roles.every((role) => role.model === 'old/model')).toBe(true);

    const childFake = fakeCore(ws.appHome, EXISTING_RESTART_SCRIPT);
    const seenModelRefs: string[] = [];
    const childCore = {
      ...childFake.core,
      llm: {
        ...childFake.core.llm,
        createModel: (resolved: Parameters<typeof childFake.core.llm.createModel>[0]) => {
          seenModelRefs.push(resolved.modelRef);
          return childFake.core.llm.createModel(resolved);
        },
      },
    };
    const restarted = await invokeCli(
      ['restart-from-version', parentId, '--model', 'new/model'],
      {
        appHome: ws.appHome,
        homeDir: ws.homeDir,
        cwd: ws.cwd,
        core: childCore,
      },
    );
    expect(restarted.code).toBe(0);
    const childDir = runDirs(ws.appHome).find((dir) => path.basename(dir) !== parentId)!;
    const childSpec = readJson(path.join(childDir, 'spec.json')) as {
      roles: Array<{ model?: string }>;
      nodes: Array<{ type: string; config?: { model?: string } }>;
    };
    expect(childSpec.roles.every((role) => role.model === 'new/model')).toBe(true);
    const agentNodes = childSpec.nodes.filter((node) => node.type === 'agent');
    expect(agentNodes.length).toBeGreaterThan(0);
    expect(agentNodes.every((node) => node.config?.model === 'new/model')).toBe(true);
    expect(readJson(path.join(childDir, 'run.json')).modelRef).toBe('new/model');
    expect(seenModelRefs.length).toBeGreaterThan(0);
    expect(seenModelRefs.every((ref) => ref === 'new/model')).toBe(true);
  });

  it('inherits parallel-review flavour and rejects invalid/missing versions', async () => {
    const ws = makeWorkspace();
    const parent = await invokeCli(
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
    });
    expect(parent.code).toBe(0);
    const parentId = path.basename(runDirs(ws.appHome)[0]!);
    const restarted = await invokeCli(['restart-from-version', parentId], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, [
        { content: fence({ findings: [], summary: '并行复审通过1' }) },
        { content: fence({ findings: [], summary: '并行复审通过2' }) },
      ]).core,
    });
    expect(restarted.code).toBe(0);
    expect(restarted.stdout).toContain('parallelReview=true');
    const dirs = runDirs(ws.appHome);
    const child = dirs.find((dir) => path.basename(dir) !== parentId)!;
    expect(readJson(path.join(child, 'run.json')).specId).toBe('parallel-review');

    const invalidVersion = await invokeCli(['restart-from-version', parentId, '--from-version', '99'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, []).core,
    });
    expect(invalidVersion.code).toBe(2);
    expect(invalidVersion.stderr).toContain('不存在版本');
    const badVersion = await invokeCli(['restart-from-version', parentId, '--from-version', 'abc'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, []).core,
    });
    expect(badVersion.code).toBe(2);
    const missing = await invokeCli(['restart-from-version', 'r-20260101-ffff'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, []).core,
    });
    expect(missing.code).toBe(2);
  });

  it('continues with pending approvals kept pending and rejects terminal runs', async () => {
    const ws = makeWorkspace();
    const dbPath = path.join(ws.appHome, 'db.sqlite');
    fs.mkdirSync(ws.appHome, { recursive: true });
    const owner = getSqliteOwner(dbPath);
    migrateSqliteSchema(owner);
    const approvalSpec = {
      specVersion: 1,
      id: 'approval-cli',
      name: 'approval cli',
      roles: [{ id: 'reviewer', prompt: '审查', tools: [], permissions: 'ask' }],
      state: { result: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [
        {
          id: 'approve',
          type: 'human_approval',
          prompt: '是否批准？',
          onDeny: 'denied_path',
          config: { approvalKind: 'manual', autoPolicy: 'never' },
        },
        { id: 'approved_path', type: 'agent', role: 'reviewer', task: 'approved', outputs: ['result'] },
        { id: 'denied_path', type: 'agent', role: 'reviewer', task: 'denied', outputs: ['result'] },
      ],
      edges: [{ from: 'approve', to: 'approved_path', when: 'approved' }],
      entry: 'approve',
      limits: { maxNodeExecutions: 10, maxSteps: 20, maxToolRounds: 5, maxTotalTokens: 100_000 },
    };
    const runId = 'r-20260408-0001';
    const idleCore = createFakeCoreRuntime({ llm: new ScriptedChatModel([]), appHome: ws.appHome });
    const interrupted = await runWorkflow({
      spec: approvalSpec,
      owner,
      core: idleCore,
      runsRoot: path.join(ws.appHome, 'runs'),
      runId,
      interactionMode: 'interactive',
    });
    expect(interrupted.status).toBe('interrupted');
    closeSqliteOwner(dbPath);

    const continued = await invokeCli(['continue', runId], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: idleCore,
    });
    expect(continued.code).toBe(2);
    expect(continued.stdout).toContain('仍处于 interrupted');
    expect(continued.stdout).toContain('interrupted');
    const ownerAfter = getSqliteOwner(dbPath);
    const rows = new ApprovalService(ownerAfter).listByRun(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('pending');
    expect(rows[0]?.consumedAt).toBeUndefined();
    closeSqliteOwner(dbPath);

    // Completed run is a terminal conflict; missing run is not found.
    const completed = await invokeCli(['run', '实现 add'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, CLEAN_ENCODE_SCRIPT).core,
    });
    expect(completed.code).toBe(0);
    const completedId = path.basename(runDirs(ws.appHome)[0]!);
    const conflict = await invokeCli(['continue', completedId], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, []).core,
    });
    expect(conflict.code).toBe(2);
    const missing = await invokeCli(['continue', 'r-20260101-ffff'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, []).core,
    });
    expect(missing.code).toBe(2);
  });
});
