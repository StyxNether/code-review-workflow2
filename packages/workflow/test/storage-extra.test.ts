import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EventEnvelopeSchema,
  SqliteConnectionOwner,
  appendRunEvent,
  closeAllSqliteOwners,
  closeSqliteOwner,
  compileWorkflow,
  createRunRecord,
  createSqliteCheckpointer,
  createWorkLogRecord,
  getSqliteOwner,
  indexRunRecord,
  indexWorkLog,
  listIndexedWorkLogs,
  listRunEventsForRun,
  migrateSqliteSchema,
  parseWorkflowSpec,
  readIndexedRunRecord,
  reconcileRunsOnStartup,
  resolveReplayCursor,
  sanitizeArgsSummary,
  sanitizeLogText,
  withSqliteRetrySync,
  workLogProjectionPath,
  WorkLogRecordSchema,
  writeStateSnapshot,
  type NodeExecutor,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crw2-extra-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

const RUN_ID = 'r-20260101-abcd';

function workLog(overrides: Record<string, unknown> = {}) {
  return createWorkLogRecord({
    recordId: 'wl_extra_1',
    ts: '2026-01-01T00:00:01.000Z',
    runId: RUN_ID,
    nodeId: 'review',
    nodeType: 'agent',
    contextKey: `${RUN_ID}:review`,
    executionKey: 'review@1',
    attemptKey: 'review@1@1',
    attempt: 1,
    specHash: 'sha256:abc',
    rolePromptHash: 'rph',
    rolePrefixFingerprint: 'rpf',
    outcome: 'completed',
    ...overrides,
  });
}

describe('records self-review hardening', () => {
  it('redacts raw, slash-normalized and JSON-escaped home paths and sanitizes resultRef/outcome', () => {
    const home = os.homedir();
    const summary = sanitizeArgsSummary({ path: `${home}\\secret\\file.txt`, key: 'sk-toolsecret' });
    expect(summary).not.toContain(home);
    expect(summary.toLowerCase()).not.toContain(home.toLowerCase());
    expect(summary).toContain('<home>');
    expect(summary).toContain('sk-***');
    expect(sanitizeLogText(JSON.stringify({ p: `${home}/x` }))).not.toContain(home);

    const record = createWorkLogRecord({
      recordId: 'wl_sanitize',
      runId: RUN_ID,
      nodeId: 'review',
      nodeType: 'agent',
      contextKey: `${RUN_ID}:review`,
      executionKey: 'review@1',
      attemptKey: 'review@1@1',
      attempt: 1,
      specHash: 'sha256:abc',
      rolePromptHash: 'rph',
      rolePrefixFingerprint: 'rpf',
      outcome: 'completed',
      toolEvents: [
        {
          callId: 'c1',
          name: 'read_file',
          argsSummary: 'ok',
          status: 'ok',
          durationMs: 1,
          resultRef: `sk-RESULT123 ${home}/x`,
        },
      ],
      decisions: [{ kind: 'policy', detail: 'd', outcome: `sk-OUTCOME123 ${home}` }],
      outputRefs: [{ kind: 'file', ref: `sk-REF123 ${home}` }],
    });
    expect(record.toolEvents[0]?.resultRef).toContain('sk-***');
    expect(record.toolEvents[0]?.resultRef).not.toContain(home);
    expect(record.decisions[0]?.outcome).toContain('sk-***');
    expect(record.decisions[0]?.outcome).not.toContain(home);
    expect(record.outputRefs[0]?.ref).toContain('sk-***');
  });

  it('enforces WorkLogRecord three-level identity consistency in the strict schema', () => {
    expect(() => workLog({ executionKey: 'other@1', attemptKey: 'other@1@1' })).toThrow(
      /executionKey 必须属于当前 nodeId/,
    );
    expect(() => workLog({ contextKey: 's-20260101-ffff:review' })).toThrow(/作用域必须等于 runId/);
    expect(() => workLog({ nodeId: 'other' })).toThrow(/nodeId 与 contextKey 节点不一致/);
    expect(() => workLog({ attemptKey: 'review@1@2' })).toThrow(/attempt 必须与 attemptKey 后缀一致/);
    expect(WorkLogRecordSchema.safeParse({ ...workLog(), contextKey: 'bad' }).success).toBe(false);
  });

  it('rejects non-JSON-serializable state in writeStateSnapshot and supports new RunRecord fields', () => {
    const dir = makeTempDir();
    expect(() => writeStateSnapshot(dir, { bad: Number.NaN })).toThrow(/非有限数字/);
    expect(() => writeStateSnapshot(dir, { bad: undefined as unknown })).toThrow(/undefined/);

    const record = createRunRecord({
      id: RUN_ID,
      kind: 'run',
      specId: 'demo',
      specHash: 'sha256:x',
      input: { kind: 'requirement', ref: 'inline:实现登录', sha256: 'abc' },
      specSnapshotRef: { kind: 'file', ref: 'spec.json', sha256: 'def' },
    });
    expect(record.input).toEqual({ kind: 'requirement', ref: 'inline:实现登录', sha256: 'abc' });
    expect(record.specSnapshotRef?.ref).toBe('spec.json');
  });

  it('orders indexed work logs by execution/attempt/record id and detects seq conflicts', () => {
    const dir = makeTempDir();
    const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
    migrateSqliteSchema(owner);
    indexWorkLog(owner, workLog({ recordId: 'wl_b', executionKey: 'review@2', attemptKey: 'review@2@1' }));
    indexWorkLog(owner, workLog({ recordId: 'wl_a', executionKey: 'review@1', attemptKey: 'review@1@2', attempt: 2 }));
    indexWorkLog(owner, workLog({ recordId: 'wl_c', executionKey: 'review@1', attemptKey: 'review@1@1', attempt: 1 }));
    expect(listIndexedWorkLogs(owner, RUN_ID).map((row) => row.recordId)).toEqual([
      'wl_c',
      'wl_a',
      'wl_b',
    ]);
    expect(() =>
      indexWorkLog(owner, workLog({ recordId: 'wl_conflict' }), 0),
    ).toThrow(/run_id\/seq 冲突/);
  });

  it('degrades corrupt indexed run rows to undefined instead of throwing', () => {
    const dir = makeTempDir();
    const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
    migrateSqliteSchema(owner);
    owner
      .prepare(
        `INSERT INTO runs (id, status, spec_id, spec_hash, record_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(RUN_ID, 'running', 'x', 'h', '{bad json', '2026-01-01T00:00:00.000Z');
    expect(readIndexedRunRecord(owner, RUN_ID)).toBeUndefined();
  });

  it('appends SQLite-authoritative run events with monotonic seq and projects to log.jsonl', () => {
    const dir = makeTempDir();
    const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
    migrateSqliteSchema(owner);
    const runDir = path.join(dir, 'runs', RUN_ID);
    mkdirSync(runDir, { recursive: true });
    const first = appendRunEvent(owner, {
      runDir,
      runId: RUN_ID,
      type: 'run.started',
      data: { specId: 'demo' },
      ts: '2026-01-01T00:00:00.000Z',
    });
    const second = appendRunEvent(owner, {
      runDir,
      runId: RUN_ID,
      type: 'run.completed',
      data: null,
      ts: '2026-01-01T00:00:01.000Z',
    });
    expect(first.seq).toBe(0);
    expect(second.seq).toBe(1);
    const rows = listRunEventsForRun(owner, RUN_ID);
    expect(rows.map((row) => row.type)).toEqual(['run.started', 'run.completed']);
    expect(rows[0]?.data).toEqual({ specId: 'demo' });
    expect(() =>
      appendRunEvent(owner, { runDir, runId: RUN_ID, type: 'not.event' as never }),
    ).toThrow();
    expect(() =>
      appendRunEvent(owner, { runDir, runId: '../evil', type: 'error' }),
    ).toThrow();
  });
});

describe('DTO and SQLite self-review hardening', () => {
  it('rejects non-integer/legacy after cursors and checks Last-Event-ID scope', () => {
    for (const bad of ['1.5', '5abc', '0x10', -1, 1.5]) {
      expect(() => resolveReplayCursor({ after: bad as never }), String(bad)).toThrow();
    }
    expect(() => resolveReplayCursor({ lastEventId: 'other:5', expectedScopeId: RUN_ID })).toThrow(
      /作用域/,
    );
    expect(resolveReplayCursor({ lastEventId: `${RUN_ID}:5`, expectedScopeId: RUN_ID }).after).toBe(5);
    const envelope = {
      version: 1,
      id: `${RUN_ID}:2`,
      seq: 2,
      ts: '2026-01-01T00:00:00.000Z',
      runId: RUN_ID,
      type: 'error',
      data: null,
    };
    expect(EventEnvelopeSchema.safeParse(envelope).success).toBe(true);
    expect(EventEnvelopeSchema.safeParse({ ...envelope, id: 'wrong:2' }).success).toBe(false);
  });

  it('rejects conflicting owner options and invalid retry bounds', () => {
    const dbPath = path.join(makeTempDir(), 'owner.sqlite');
    const owner = getSqliteOwner(dbPath);
    expect(() => getSqliteOwner(dbPath, { busyTimeoutMs: 1234 })).toThrow(/不同选项/);
    expect(() => new SqliteConnectionOwner(':memory:', { busyTimeoutMs: 1 })).not.toThrow();
    expect(() => withSqliteRetrySync(() => 1, { maxAttempts: 0 })).toThrow(RangeError);
    expect(() => withSqliteRetrySync(() => 1, { baseDelayMs: -1 })).toThrow(RangeError);
    owner.close();
  });
});

describe('reconciler self-review hardening', () => {
  it('repairs tampered worklog projections and rebuilds log.jsonl from run_events', () => {
    const root = makeTempDir();
    const runsRoot = path.join(root, 'runs');
    const owner = getSqliteOwner(path.join(root, 'db.sqlite'));
    migrateSqliteSchema(owner);
    indexRunRecord(
      owner,
      createRunRecord({ id: RUN_ID, kind: 'run', specId: 'demo', specHash: 'sha256:x' }),
    );
    const record = workLog({ recordId: 'wl_tamper' });
    indexWorkLog(owner, record);
    const runDir = path.join(runsRoot, RUN_ID);
    const projection = workLogProjectionPath(runDir, 'review@1', 'review@1@1');
    mkdirSync(path.dirname(projection), { recursive: true });
    const tampered = { ...record, outcome: 'failed' };
    writeFileSync(projection, `${JSON.stringify(tampered)}\n`);
    appendRunEvent(owner, {
      runDir,
      runId: RUN_ID,
      type: 'run.started',
      data: { specId: 'demo' },
      ts: '2026-01-01T00:00:00.000Z',
    });
    appendRunEvent(owner, {
      runDir,
      runId: RUN_ID,
      type: 'run.completed',
      data: null,
      ts: '2026-01-01T00:00:01.000Z',
    });
    writeFileSync(path.join(runDir, 'log.jsonl'), '{broken\n');

    const report = reconcileRunsOnStartup(owner, runsRoot);
    expect(report.rebuiltWorkLogProjections).toBe(1);
    expect(report.rebuiltLogProjections).toBe(1);
    expect(report.quarantinedCorruptFiles).toBeGreaterThanOrEqual(2);
    const rebuiltProjection = JSON.parse(readFileSync(projection, 'utf8').trim()) as { outcome: string };
    expect(rebuiltProjection.outcome).toBe('completed');
  });

  it('skips work_logs rows with traversal run_id without writing outside runsRoot', () => {
    const root = makeTempDir();
    const runsRoot = path.join(root, 'runs');
    const owner = getSqliteOwner(path.join(root, 'db.sqlite'));
    migrateSqliteSchema(owner);
    const record = workLog({ recordId: 'wl_bad_row' });
    owner
      .prepare(
        `INSERT INTO work_logs (run_id, record_id, execution_key, attempt_key, seq, outcome, record_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('../escaped-run', 'wl_bad_row', 'review@1', 'review@1@1', 0, 'completed', JSON.stringify(record), record.ts);
    const report = reconcileRunsOnStartup(owner, runsRoot);
    expect(report.corruptIndexRows).toBe(1);
    expect(report.warnings.join('\n')).toContain('work_logs.run_id 非法');
    expect(existsSync(path.join(root, 'escaped-run'))).toBe(false);
  });
});

describe('checkpoint self-review hardening', () => {
  it('requires explicit threadId on invoke when a checkpointer is configured', async () => {
    const dir = makeTempDir();
    const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
    migrateSqliteSchema(owner);
    const checkpointer = createSqliteCheckpointer(owner);
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'thread-required',
      name: 'ThreadId 必填',
      roles: [],
      state: { result: { reducer: { kind: 'replace' }, type: 'string', initial: 'x' } },
      nodes: [{ id: 'approve', type: 'human_approval', prompt: '继续？' }],
      edges: [],
      entry: 'approve',
      limits: { maxNodeExecutions: 5 },
    });
    const compiled = compileWorkflow(spec, { checkpointer });
    await expect(compiled.invoke({})).rejects.toThrow(/threadId/);
    closeSqliteOwner(path.join(dir, 'db.sqlite'));
  });

  it('routes onDeny when human_approval has no conditional outgoing edges', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'db.sqlite');
    const owner = getSqliteOwner(dbPath);
    migrateSqliteSchema(owner);
    const checkpointer = createSqliteCheckpointer(owner);
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'ondeny-only',
      name: '仅 onDeny',
      roles: [],
      state: {
        result: { reducer: { kind: 'replace' }, type: 'string', initial: 'not-run' },
        denied: { reducer: { kind: 'replace' }, type: 'string', initial: 'none' },
      },
      nodes: [
        { id: 'approve', type: 'human_approval', prompt: '继续？', onDeny: 'fallback' },
        { id: 'fallback', type: 'agent', role: 'fixer', task: '拒绝处理', outputs: ['denied'] },
      ],
      edges: [],
      entry: 'approve',
      limits: { maxNodeExecutions: 5 },
    });
    const executors: Record<string, NodeExecutor> = {
      fallback: () => ({ denied: 'handled' }),
    };
    const compiled = compileWorkflow(spec, { checkpointer, executors });
    await compiled.invoke({}, { threadId: 'deny-thread' });
    const denied = await compiled.resume('deny-thread', 'deny');
    expect(denied.approvalDecision).toBe('deny');
    expect(denied.denied).toBe('handled');
    const approvedCompiled = compileWorkflow(spec, { checkpointer, executors });
    await approvedCompiled.invoke({}, { threadId: 'approve-thread' });
    const approved = await approvedCompiled.resume('approve-thread', 'approve');
    expect(approved.approvalDecision).toBe('approve');
    expect(approved.denied).toBe('none');
    closeSqliteOwner(dbPath);
  });
});

