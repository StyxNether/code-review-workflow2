import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RoleMemoryEntrySchema,
  RoleMemoryService,
  RunLockService,
  ScriptedChatModel,
  SessionError,
  SessionService,
  closeAllSqliteOwners,
  createFakeCoreRuntime,
  getSqliteOwner,
  listVersionLocationsForRunTree,
  migrateSqliteSchema,
  resolveChatExitCode,
  type CoreRuntimePort,
  type SessionServiceOptions,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-m4-session-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
  migrateSqliteSchema(owner);
  return {
    dir,
    owner,
    runsRoot: path.join(dir, 'runs'),
    sessionsRoot: path.join(dir, 'sessions'),
  };
}

function fence(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
}

function makeService(
  env: ReturnType<typeof setupEnv>,
  model: ScriptedChatModel,
  extra: Partial<SessionServiceOptions> = {},
) {
  const core: CoreRuntimePort = createFakeCoreRuntime({ llm: model, appHome: env.dir });
  const service = new SessionService({
    owner: env.owner,
    core,
    runsRoot: env.runsRoot,
    sessionsRoot: env.sessionsRoot,
    ...extra,
  });
  return { service, core };
}

const CODE_ENCODE_TOOL = {
  toolCalls: [
    {
      id: 'w1',
      name: 'write_file',
      arguments: {
        path: 'src/app.ts',
        content: 'export function add(a: number, b: number) {\n  return a + b;\n}\n',
      },
    },
  ],
};
const CODE_RESULT = fence({ files: [{ path: 'src/app.ts' }], summary: '实现 add' });
const CLEAN_REVIEW_FINDINGS = fence({ findings: [], summary: '已检查加法实现，未发现问题' });

describe('M4 sessions: multi-round orchestration', () => {
  it('runs ask/code/review/review_fix/ask rounds as complete Runs with continuous versions and session context', async () => {
    const env = setupEnv();
    const model = new ScriptedChatModel([
      // round 1: ask
      { content: fence({ intent: 'ask', reply: '你好，请描述需求' }) },
      // round 2: code → review-fix-loop (encode → clean review)
      { content: fence({ intent: 'code', reply: '开始编码并审查' }) },
      CODE_ENCODE_TOOL,
      { content: CODE_RESULT },
      { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
      { content: CLEAN_REVIEW_FINDINGS },
      // round 3: review → single-review against code_v1
      { content: fence({ intent: 'review', reply: '开始单次审查' }) },
      { toolCalls: [{ id: 'r2', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
      { content: CLEAN_REVIEW_FINDINGS },
      // round 4: review_fix (message round=1, exact) → finding → fix → re-review clean
      { content: fence({ intent: 'review_fix', round: 1, reply: '开始修复' }) },
      { toolCalls: [{ id: 'r3', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
      {
        content: fence({
          findings: [
            { severity: '严重', location: 'src/app.ts:2', issue: '实现需要加固', suggestion: '补充注释' },
          ],
          summary: '发现一个阻塞问题',
        }),
      },
      {
        toolCalls: [
          {
            id: 'e1',
            name: 'edit_file',
            arguments: {
              path: 'src/app.ts',
              oldText: 'return a + b;',
              newText: 'return a + b; // fixed',
            },
          },
        ],
      },
      {
        content: fence({
          fixes: [{ finding_id: 'f-1', status: 'fixed', note: '补充修复注释' }],
        }),
      },
      { toolCalls: [{ id: 'r4', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
      { content: fence({ findings: [], summary: '复查通过，未发现问题' }) },
      // round 5: ask
      { content: fence({ intent: 'ask', reply: '全部完成' }) },
    ]);
    const { service } = makeService(env, model, { roundsConfig: { default: 2, limit: 5 } });

    const round1 = await service.runRound({
      message: '你好',
      runId: 'r-20260406-0001',
    });
    const sessionId = round1.session.id;
    expect(sessionId).toMatch(/^s-\d{8}-[a-f0-9]{4}$/);
    expect(round1.intent).toBe('ask');
    expect(round1.reply).toBe('你好，请描述需求');
    expect(round1.round).toMatchObject({
      roundNo: 1,
      selectedWorkflow: 'none',
      selectionReason: 'ask_reply',
      status: 'completed',
    });
    expect(round1.round.roundsSource).toBe('config');
    expect(round1.round.maxIterations).toBe(2);

    const round2 = await service.runRound({
      sessionId,
      message: '请实现 add 函数',
      runId: 'r-20260406-0002',
    });
    expect(round2.intent).toBe('code');
    expect(round2.round).toMatchObject({
      roundNo: 2,
      selectedWorkflow: 'review-fix-loop',
      status: 'completed',
      previousRunId: 'r-20260406-0001',
      latestVersion: 'code_v1',
    });
    expect(round2.round.selectionReason).toContain('review-fix-loop');

    const round3 = await service.runRound({
      sessionId,
      message: '再审查一下当前代码',
      runId: 'r-20260406-0003',
    });
    expect(round3.intent).toBe('review');
    expect(round3.round).toMatchObject({
      roundNo: 3,
      selectedWorkflow: 'single-review',
      baseVersion: 'code_v1',
      latestVersion: 'code_v1',
    });

    const round4 = await service.runRound({
      sessionId,
      message: '修复剩余问题',
      runId: 'r-20260406-0004',
    });
    expect(round4.intent).toBe('review_fix');
    expect(round4.round).toMatchObject({
      roundNo: 4,
      selectedWorkflow: 'review-fix-loop',
      baseVersion: 'code_v1',
      latestVersion: 'code_v2',
      maxIterations: 1,
      roundsMode: 'exact',
      roundsSource: 'message',
      roundsModeSource: 'intent',
      previousRunId: 'r-20260406-0003',
    });
    expect(round4.round.degraded).toBeUndefined();
    const round4Locations = listVersionLocationsForRunTree(
      env.owner,
      env.runsRoot,
      round4.round.runId,
    );
    expect(round4Locations.map((location) => location.versionName)).toEqual(
      expect.arrayContaining(['code_v1', 'code_base', 'code_v2']),
    );
    const v2Locations = round4Locations.filter((location) => location.versionName === 'code_v2');
    expect(v2Locations.some((location) => location.runId !== round4.round.runId)).toBe(true);
    expect(v2Locations[0]?.versionNo).toBe(2);
    for (const location of v2Locations) {
      const v2Content = fs.readFileSync(
        path.join(location.runDir, 'workspace', 'code_v2', 'src', 'app.ts'),
        'utf8',
      );
      expect(v2Content).toContain('// fixed');
    }

    const round5 = await service.runRound({
      sessionId,
      message: '总结一下',
      runId: 'r-20260406-0005',
    });
    expect(round5.intent).toBe('ask');
    expect(round5.reply).toBe('全部完成');
    expect(round5.round).toMatchObject({
      roundNo: 5,
      baseVersion: 'code_v2',
      latestVersion: 'code_v2',
      maxIterations: 1,
      roundsMode: 'exact',
      roundsSource: 'session',
    });

    const saved = service.readSession(sessionId)!;
    expect(saved.rounds).toHaveLength(5);
    expect(saved.latestVersion?.versionName).toBe('code_v2');
    expect(saved.settings.rounds).toEqual({ maxIterations: 1, roundsMode: 'exact' });

    // Every round has a complete Run record + WorkLogs + persisted session links.
    for (const round of saved.rounds) {
      const runDir = path.join(env.runsRoot, round.runId);
      const runRecord = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')) as {
        sessionId: string;
        kind: string;
        status: string;
        parentRunId?: string;
        previousRunId?: string;
      };
      expect(runRecord.sessionId).toBe(sessionId);
      expect(runRecord.kind).toBe('session_round');
      expect(runRecord.status).toBe('completed');
      expect(runRecord.parentRunId).toBeUndefined();
      if (round.roundNo > 1) {
        expect(runRecord.previousRunId).toBe(saved.rounds[round.roundNo - 2]!.runId);
      }
      expect(fs.existsSync(path.join(runDir, 'worklogs'))).toBe(true);
      expect(fs.existsSync(path.join(runDir, 'state.json'))).toBe(true);
    }
    const sessionJson = JSON.parse(
      fs.readFileSync(path.join(env.sessionsRoot, sessionId, 'session.json'), 'utf8'),
    ) as { id: string; rounds: unknown[] };
    expect(sessionJson.id).toBe(sessionId);
    expect(sessionJson.rounds).toHaveLength(5);
    expect(fs.readFileSync(path.join(env.sessionsRoot, sessionId, 'session.md'), 'utf8')).toContain(
      '第 4 轮',
    );

    // Orchestrator context is session-scoped (sessionId:orchestrator) and stays in epoch 1.
    const contextRow = env.owner
      .prepare('SELECT current_epoch FROM node_contexts WHERE context_key = ?')
      .get(`${sessionId}:orchestrator`) as { current_epoch: number } | undefined;
    expect(contextRow?.current_epoch).toBe(1);
    const epochs = env.owner
      .prepare('SELECT COUNT(*) AS count FROM node_context_epochs WHERE context_key = ?')
      .get(`${sessionId}:orchestrator`) as { count: number };
    expect(epochs.count).toBe(1);
    const committedMessages = env.owner
      .prepare(
        "SELECT COUNT(*) AS count FROM node_messages WHERE context_key = ? AND status = 'committed'",
      )
      .get(`${sessionId}:orchestrator`) as { count: number };
    expect(committedMessages.count).toBeGreaterThanOrEqual(5);
    // Child runs inherit the session binding (contextKey = sessionId:nodeId).
    const childRuns = env.owner
      .prepare('SELECT id, session_id FROM runs WHERE parent_run_id = ?')
      .all('r-20260406-0002') as Array<{ id: string; session_id: string | null }>;
    expect(childRuns.length).toBeGreaterThan(0);
    expect(childRuns.every((row) => row.session_id === sessionId)).toBe(true);
    const childReviewContext = env.owner
      .prepare('SELECT context_key FROM node_contexts WHERE context_key = ?')
      .get(`${sessionId}:review`);
    expect(childReviewContext).toBeDefined();
    // The orchestrator listed session-scoped tool-less role and never parallel review.
    expect(model.callCount).toBe(17);
    expect(service.listSessions().map((item) => item.id)).toEqual([sessionId]);
  });

  it('keeps session-round lineage out of the run tree across more than eight rounds', async () => {
    const env = setupEnv();
    const replies = Array.from({ length: 10 }, (_, index) => ({
      content: fence({ intent: 'ask', reply: `第 ${String(index + 1)} 轮回复` }),
    }));
    const model = new ScriptedChatModel(replies);
    const { service } = makeService(env, model);
    let sessionId: string | undefined;
    const runIds: string[] = [];
    for (let index = 0; index < 10; index += 1) {
      const round = await service.runRound({
        ...(sessionId !== undefined ? { sessionId } : {}),
        message: `第 ${String(index + 1)} 条消息`,
        runId: `r-20260407-${String(index + 1).padStart(4, '0')}`,
      });
      sessionId = round.session.id;
      runIds.push(round.round.runId);
      expect(round.round).toMatchObject({
        roundNo: index + 1,
        ...(index > 0 ? { previousRunId: runIds[index - 1] } : {}),
      });
      expect(round.round.parentRunId).toBeUndefined();
    }
    const rows = env.owner
      .prepare('SELECT id, parent_run_id, previous_run_id FROM runs ORDER BY id ASC')
      .all() as Array<{ id: string; parent_run_id: string | null; previous_run_id: string | null }>;
    expect(rows).toHaveLength(10);
    for (let index = 0; index < rows.length; index += 1) {
      expect(rows[index]!.parent_run_id).toBeNull();
      expect(rows[index]!.previous_run_id).toBe(index === 0 ? null : runIds[index - 1]);
    }
    const saved = service.readSession(sessionId!)!;
    expect(saved.rounds).toHaveLength(10);
    expect(saved.rounds[9]!.previousRunId).toBe(runIds[8]);
  });

  it('walks nested run trees deeper than eight levels without truncation', () => {
    const env = setupEnv();
    const insertRun = env.owner.prepare(
      `INSERT INTO runs (id, session_id, parent_run_id, status, spec_id, spec_revision, spec_hash, record_json, updated_at)
       VALUES (?, NULL, ?, 'completed', 's', NULL, 'h', '{}', '2026-01-01T00:00:00.000Z')`,
    );
    const ids = Array.from({ length: 12 }, (_, index) => `r-20260101-d${String(index + 1).padStart(3, '0')}`);
    for (let index = 0; index < ids.length; index += 1) {
      insertRun.run(ids[index]!, index === 0 ? null : ids[index - 1]!);
    }
    env.owner
      .prepare(
        `INSERT INTO code_versions (run_id, version_name, version_no, fingerprint, manifest_json, created_at)
         VALUES (?, 'code_v1', 1, 'fp-deep', '{}', '2026-01-01T00:00:00.000Z')`,
      )
      .run(ids[ids.length - 1]!);
    const locations = listVersionLocationsForRunTree(env.owner, env.runsRoot, ids[0]!);
    expect(locations).toHaveLength(1);
    expect(locations[0]).toMatchObject({ runId: ids[ids.length - 1], versionName: 'code_v1' });
  });

  it('degrades invalid orchestrator output in a session round to an ask reply after one retry', async () => {
    const env = setupEnv();
    const model = new ScriptedChatModel([
      { content: '没有 JSON' },
      { content: fence({ intent: 'ask', reply: '重试后的直接回复' }) },
    ]);
    const { service } = makeService(env, model);
    const result = await service.runRound({ message: '任意消息', runId: 'r-20260406-0006' });
    expect(result.intent).toBe('ask');
    expect(result.reply).toBe('重试后的直接回复');
    expect(result.run.status).toBe('completed');
    expect(model.callCount).toBe(2);
    const orchestratorLogs = result.run.workLogs.filter((log) => log.nodeId === 'orchestrator');
    expect(orchestratorLogs.map((log) => log.outcome)).toEqual(['abandoned', 'completed']);
  });

  it('degrades to ask and records the degradation when both orchestrator attempts are invalid', async () => {
    const env = setupEnv();
    const model = new ScriptedChatModel([
      { content: '非法一' },
      { content: fence({ intent: 'code' }) }, // missing reply
    ]);
    const { service } = makeService(env, model);
    const result = await service.runRound({ message: '触发降级', runId: 'r-20260406-0007' });
    expect(result.run.status).toBe('completed');
    expect(result.intent).toBe('ask');
    expect(result.reply).toContain('降级');
    expect(result.round.degraded).toBe(true);
    expect(result.round.degradationReason).toContain('orchestrator_route');
    expect(result.round.selectionReason).toBe('degraded_to_ask');
    expect(model.callCount).toBe(2);
    const logs = result.run.workLogs.filter((log) => log.nodeId === 'orchestrator');
    expect(logs).toHaveLength(2);
    expect(logs[1]?.decisions.some((d) => d.kind === 'orchestrator.degraded')).toBe(true);
  });
});

describe('M4 sessions: restricted plans from the orchestrator', () => {
  it('records an executed route.plan in the session round and runs it as a child run', async () => {
    const env = setupEnv();
    const model = new ScriptedChatModel([
      {
        content: fence({
          intent: 'code',
          reply: '按受限计划执行',
          plan: {
            kind: 'run_template',
            template: 'single-review',
            params: { requirement: '内联需求：会话计划' },
            rationale: '会话受限计划',
          },
        }),
      },
      { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/a.ts' } }] },
      { content: fence({ findings: [], summary: '已检查内联需求，未发现问题' }) },
    ]);
    const { service } = makeService(env, model, {
      interactionMode: 'interactive',
      approvalProvider: () => ({ decision: 'approve', reason: '同意计划', actor: 'user' }),
      toolOverrides: { read_file: async () => ({ ok: true, content: 'const a = 1;' }) },
    });
    const result = await service.runRound({
      message: '按计划审查',
      runId: 'r-20260406-0010',
    });
    expect(result.run.status).toBe('completed');
    expect(result.round).toMatchObject({
      intent: 'code',
      selectedWorkflow: 'plan:run_template',
      planKind: 'run_template',
      planStatus: 'executed',
      reply: '按受限计划执行',
    });
    expect(result.round.selectionReason).toContain('plan_executed');
    expect(result.round.planRecordId).toBeTruthy();
    const childRow = env.owner
      .prepare('SELECT id FROM runs WHERE parent_run_id = ?')
      .get('r-20260406-0010') as { id: string } | undefined;
    expect(childRow?.id).toMatch(/^r-\d{8}-[a-f0-9]{4}$/);
    expect(
      result.run.workLogs.some(
        (log) => log.nodeId === 'single_review' || log.nodeId === 'review_fix',
      ),
    ).toBe(false);
  });

  it('seeds session code versions into plan child runs and derives blocking counts from plan results', async () => {
    const env = setupEnv();
    const model = new ScriptedChatModel([
      // round 1: code intent creates code_v1
      { content: fence({ intent: 'code', reply: '开始编码' }) },
      CODE_ENCODE_TOOL,
      { content: CODE_RESULT },
      { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
      { content: CLEAN_REVIEW_FINDINGS },
      // round 2: route.plan reviews the existing session code and reports a finding
      {
        content: fence({
          intent: 'review',
          reply: '按计划审查现有代码',
          plan: {
            kind: 'run_template',
            template: 'single-review',
            params: { requirement: '审查当前会话代码' },
            rationale: '计划审查',
          },
        }),
      },
      { toolCalls: [{ id: 'pr1', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
      {
        content: fence({
          findings: [
            { severity: '一般', location: 'src/app.ts:2', issue: '建议补充边界检查', suggestion: '处理溢出' },
          ],
          summary: '发现一个一般问题',
        }),
      },
    ]);
    const { service } = makeService(env, model, {
      interactionMode: 'interactive',
      approvalProvider: () => ({ decision: 'approve', reason: '同意计划', actor: 'user' }),
      roundsConfig: { default: 2, limit: 5 },
    });
    const round1 = await service.runRound({ message: '实现 add', runId: 'r-20260406-0020' });
    expect(round1.round.latestVersion).toBe('code_v1');
    const round2 = await service.runRound({
      sessionId: round1.session.id,
      message: '按计划审查代码',
      runId: 'r-20260406-0021',
    });
    expect(round2.run.status).toBe('completed');
    expect(round2.round).toMatchObject({
      intent: 'review',
      selectedWorkflow: 'plan:run_template',
      planKind: 'run_template',
      planStatus: 'executed',
      baseVersion: 'code_v1',
      latestVersion: 'code_v1',
      blockingCount: 1,
    });
    expect(resolveChatExitCode({ status: round2.round.status, blockingCount: round2.round.blockingCount })).toBe(1);
    const childRunId = (round2.run.state.orchestrator_route as {
      plan_result?: { childRunId?: string };
    }).plan_result?.childRunId;
    expect(childRunId).toBeTruthy();
    const childWorkspace = path.join(env.runsRoot, childRunId!, 'workspace');
    expect(fs.existsSync(path.join(childWorkspace, 'code_v1', 'src', 'app.ts'))).toBe(true);
    const childRow = env.owner
      .prepare('SELECT session_id FROM runs WHERE id = ?')
      .get(childRunId!) as { session_id: string | null };
    expect(childRow.session_id).toBe(round1.session.id);
  });

  it('falls back to ask and records a rejected route.plan in the session round', async () => {
    const env = setupEnv();
    const model = new ScriptedChatModel([
      {
        content: fence({
          intent: 'code',
          reply: '越权计划',
          plan: { kind: 'run_template', template: 'parallel-review', rationale: '会话不允许并行审查' },
        }),
      },
    ]);
    const { service } = makeService(env, model);
    const result = await service.runRound({
      message: '使用并行审查',
      runId: 'r-20260406-0011',
    });
    expect(result.run.status).toBe('completed');
    expect(result.intent).toBe('ask');
    expect(result.round).toMatchObject({
      selectedWorkflow: 'none',
      planStatus: 'rejected',
      planKind: 'run_template',
    });
    expect(result.round.selectionReason).toMatch(/^plan_rejected:/);
    expect(result.round.reply).toContain('计划被拒绝');
    expect(result.reply).toContain('计划被拒绝');
  });
});

describe('M4 sessions: resume, memory index and settings', () => {
  it('resumes a session with settings, version start and role-memory index intact', async () => {
    const env = setupEnv();
    const roleMemory = new RoleMemoryService({ rootDir: env.dir, owner: env.owner });
    const model1 = new ScriptedChatModel([
      // round 1: code intent under up-to rounds
      { content: fence({ intent: 'code', reply: '开始编码' }) },
      CODE_ENCODE_TOOL,
      { content: CODE_RESULT },
      { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
      { content: CLEAN_REVIEW_FINDINGS },
    ]);
    const first = makeService(env, model1, {
      roleMemory,
      roundsConfig: { default: 2, limit: 4 },
    });
    const session = first.service.createSession({ maxIterations: 2, roundsMode: 'up-to' });
    const nowIso = new Date().toISOString();
    roleMemory.appendEvent({
      type: 'add',
      role: 'orchestrator',
      scope: 'session',
      sessionId: session.id,
      actor: 'user',
      idempotencyKey: 'mem-session-1',
      entry: RoleMemoryEntrySchema.parse({
        id: 'rm_orch0001',
        role: 'orchestrator',
        scope: 'session',
        sessionId: session.id,
        kind: 'semantic',
        key: 'greeting-style',
        content: '会话编排偏好：review_fix 路由前先说明理由',
        evidence: [{ type: 'message', ref: 'm-1' }],
        status: 'active',
        importance: 0.9,
        authoredBy: 'user',
        createdAt: nowIso,
        updatedAt: nowIso,
        accessCount: 0,
      }),
    });
    const round1 = await first.service.runRound({
      sessionId: session.id,
      message: '实现 add 函数',
      runId: 'r-20260406-0008',
    });
    expect(round1.run.status).toBe('completed');
    expect(round1.round.maxIterations).toBe(2);
    expect(round1.round.roundsSource).toBe('session');
    expect(round1.round.roundsMode).toBe('up-to');
    expect(round1.round.latestVersion).toBe('code_v1');
    const orchestratorRound1 = round1.run.workLogs.find((log) => log.nodeId === 'orchestrator');
    expect(orchestratorRound1?.memory.recalledIds).toContain('rm_orch0001');

    // Simulated new process: fresh service/core, same DB/session/memory.
    const model2 = new ScriptedChatModel([
      { content: fence({ intent: 'review', reply: '恢复后继续审查' }) },
      { toolCalls: [{ id: 'r2', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
      { content: CLEAN_REVIEW_FINDINGS },
    ]);
    const second = makeService(env, model2, {
      roleMemory,
      roundsConfig: { default: 2, limit: 4 },
    });
    const resumed = second.service.resumeSession(session.id);
    expect(resumed.session.id).toBe(session.id);
    expect(resumed.settings.rounds).toEqual({ maxIterations: 2, roundsMode: 'up-to' });
    expect(resumed.latestVersion?.versionName).toBe('code_v1');
    expect(resumed.lastRunId).toBe('r-20260406-0008');
    expect(resumed.rounds).toHaveLength(1);
    expect(resumed.memory).toMatchObject({ sessionId: session.id, roleMemoryAttached: true });
    expect(resumed.runs[0]).toMatchObject({
      runId: 'r-20260406-0008',
      roundNo: 1,
      intent: 'code',
    });

    const round2 = await second.service.runRound({
      sessionId: session.id,
      message: '继续审查当前代码',
      runId: 'r-20260406-0009',
    });
    expect(round2.run.status).toBe('completed');
    expect(round2.intent).toBe('review');
    expect(round2.round).toMatchObject({
      roundNo: 2,
      baseVersion: 'code_v1',
      latestVersion: 'code_v1',
      maxIterations: 2,
      roundsSource: 'session',
      previousRunId: 'r-20260406-0008',
    });
    expect(round2.run.versions.map((v) => v.versionName)).toEqual(
      expect.arrayContaining(['code_v1', 'code_base']),
    );
    const orchestratorRound2 = round2.run.workLogs.find((log) => log.nodeId === 'orchestrator');
    // Memory index still serves the session-scoped entry after resume.
    expect(orchestratorRound2?.memory.recalledIds).toContain('rm_orch0001');
    // Context continues the same epoch (binding unchanged) and accumulates messages.
    const contextRow = env.owner
      .prepare('SELECT current_epoch FROM node_contexts WHERE context_key = ?')
      .get(`${session.id}:orchestrator`) as { current_epoch: number };
    expect(contextRow.current_epoch).toBe(1);
    const epochs = env.owner
      .prepare('SELECT COUNT(*) AS count FROM node_context_epochs WHERE context_key = ?')
      .get(`${session.id}:orchestrator`) as { count: number };
    expect(epochs.count).toBe(1);

    // Version-start hash mismatch blocks resume explicitly.
    const corrupted = structuredClone(resumed.session);
    corrupted.latestVersion = {
      versionName: 'code_v1',
      runId: 'r-20260406-0008',
      fingerprint: 'sha256:deadbeef',
    };
    second.service.saveSession(corrupted);
    expect(() => second.service.resumeSession(session.id)).toThrowError(SessionError);
  });

  it('serializes rounds per session with a conflict and restores persisted roundsConfig on resume', async () => {
    const env = setupEnv();
    const firstService = makeService(env, new ScriptedChatModel([]), {
      roundsConfig: { default: 5, limit: 6 },
    }).service;
    const session = firstService.createSession({ roundsConfig: { default: 5, limit: 6 } });
    expect(session.settings.rounds).toBeUndefined();

    const model = new ScriptedChatModel([
      { content: fence({ intent: 'ask', reply: '恢复默认配置' }) },
    ]);
    const secondService = makeService(env, model).service;
    const locks = new RunLockService(env.owner);
    locks.acquire(`session:${session.id}`, 'other-owner');
    await expect(
      secondService.runRound({ sessionId: session.id, message: '并发轮次' }),
    ).rejects.toMatchObject({ name: 'SessionError', code: 'conflict' });
    locks.release(`session:${session.id}`, 'other-owner');

    const result = await secondService.runRound({
      sessionId: session.id,
      message: '恢复后使用持久化配置',
      runId: 'r-20260406-0022',
    });
    expect(result.run.status).toBe('completed');
    expect(result.round).toMatchObject({
      maxIterations: 5,
      roundsSource: 'config',
    });
  });

  it('rejects unknown sessions, invalid CLI rounds and corrupt sessions', async () => {
    const env = setupEnv();
    const { service } = makeService(env, new ScriptedChatModel([{ content: 'x' }]));
    expect(() => service.resumeSession('s-20260406-ffff')).toThrowError(/不存在/);
    await expect(
      service.runRound({ sessionId: 's-20260406-ffff', message: 'hi' }),
    ).rejects.toThrowError(/不存在/);
    await expect(service.runRound({ message: 'hi', cliRound: 11 })).rejects.toThrowError(
      /0–10/,
    );
    const session = service.createSession({ maxIterations: 2 });
    expect(() => service.createSession({ sessionId: session.id })).toThrowError(/已存在/);
  });
});
