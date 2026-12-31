import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalService,
  AttemptService,
  BudgetExhaustedError,
  CappedBudget,
  DeletionApprovalService,
  RunLockConflictError,
  RunLockService,
  SharedBudgetLedger,
  StepJournalService,
  StepReplayDriftError,
  closeAllSqliteOwners,
  getSqliteOwner,
  migrateSqliteSchema,
  parseWorkflowSpec,
  resolveEffectiveLimits,
  serializeError,
  stepIdempotencyKey,
  validateRuntimeDelta,
  type BudgetPort,
  type SqliteConnectionOwner,
  type WorkflowState,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

function setup(): { owner: SqliteConnectionOwner; now: () => Date } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-persist-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
  migrateSqliteSchema(owner);
  let current = new Date('2026-01-01T00:00:00.000Z').getTime();
  return {
    owner,
    now: () => {
      current += 1000;
      return new Date(current);
    },
  };
}

const identity = {
  runId: 'r-20260101-aaaa',
  contextKey: 'r-20260101-aaaa:review',
  executionKey: 'review@1',
  attemptKey: 'review@1@1',
  stepKind: 'llm',
  stepSeq: 1,
  callId: 'llm:1',
};

describe('M2 persistence: step journal & attempts', () => {
  it('records write-ahead intents, completes idempotently and rejects replay drift', () => {
    const { owner, now } = setup();
    const journal = new StepJournalService(owner, now);
    const key = stepIdempotencyKey(identity);
    const first = journal.recordIntent(identity, 'fp-1', { messages: [] });
    expect(first.existing).toBe(false);
    expect(first.row.status).toBe('intent');
    const resumed = journal.recordIntent(identity, 'fp-1', { messages: [] });
    expect(resumed.existing).toBe(true);
    expect(resumed.row.idempotencyKey).toBe(key);
    expect(() => journal.recordIntent(identity, 'fp-2', {})).toThrow(StepReplayDriftError);

    const completed = journal.completeStep(key, { text: 'ok' });
    expect(completed.status).toBe('completed');
    expect(journal.completeStep(key, { text: 'ok' }).status).toBe('completed');
    expect(() => journal.completeStep(key, { text: 'different' })).toThrow(StepReplayDriftError);

    const second = { ...identity, stepSeq: 2, callId: 'llm:2' };
    const secondKey = stepIdempotencyKey(second);
    journal.recordIntent(second, 'fp-3');
    journal.markInterrupted(secondKey, { code: 'interrupted' });
    expect(journal.getByIdempotencyKey(secondKey)?.status).toBe('interrupted');
    expect(() => journal.completeStep(secondKey, {})).toThrow(StepReplayDriftError);
    expect(journal.listForAttempt(identity.runId, identity.attemptKey)).toHaveLength(2);
  });

  it('writes attempts ahead, reuses started/completed attempts and rejects terminal reuse', () => {
    const { owner, now } = setup();
    const attempts = new AttemptService(owner, now);
    const input = {
      runId: 'r-20260101-aaaa',
      contextKey: 'r-20260101-aaaa:review',
      executionKey: 'review@1',
      attemptKey: 'review@1@1',
      executionNo: 1,
      attemptNo: 1,
      nodeId: 'review',
      nodeType: 'agent',
      specHash: 'sha256:x',
    };
    const started = attempts.beginAttempt(input);
    expect(started.status).toBe('started');
    expect(started.reused).toBeUndefined();
    expect(attempts.findStartedAttempt(input.runId, 'review', 'sha256:x')?.attemptKey).toBe('review@1@1');
    expect(attempts.beginAttempt(input).reused).toBe(true);
    attempts.completeAttempt(input.runId, input.attemptKey, { delta: { a: 1 } });
    const completed = attempts.beginAttempt(input);
    expect(completed.reused).toBe(true);
    expect(completed.status).toBe('completed');
    expect(completed.result).toEqual({ delta: { a: 1 } });

    const retryInput = { ...input, attemptKey: 'review@1@2', attemptNo: 2 };
    attempts.beginAttempt(retryInput);
    attempts.failAttempt(input.runId, retryInput.attemptKey, 'abandoned', { code: 'x' });
    expect(() => attempts.beginAttempt(retryInput)).toThrow();
    expect(attempts.nextExecutionNo(input.runId, 'review', 0)).toBe(2);
    expect(attempts.listAttempts(input.runId, 'review')).toHaveLength(2);
  });
});

describe('M2 persistence: approvals & deletions', () => {
  it('consumes tool/human approvals exactly once and makes repeated decisions idempotent', () => {
    const { owner, now } = setup();
    const approvals = new ApprovalService(owner, now);
    const request = {
      runId: 'r-20260101-aaaa',
      nodeId: 'review',
      executionNo: 1,
      attemptNo: 1,
      toolCallId: 'call-1',
      kind: 'tool',
      payload: { tool: 'run_command' },
    };
    const created = approvals.getOrCreate(request);
    expect(created.status).toBe('pending');
    expect(approvals.getOrCreate(request).id).toBe(created.id);
    const decided = approvals.decide(created.id, { decision: 'approve', reason: 'ok', actor: 'user' });
    expect(decided.alreadyDecided).toBe(false);
    expect(decided.row.status).toBe('approved');
    expect(decided.row.consumedAt).toBeTruthy();
    const again = approvals.decide(created.id, { decision: 'deny', reason: 'changed mind' });
    expect(again.alreadyDecided).toBe(true);
    expect(again.row.decision?.decision).toBe('approve');
    expect(again.row.decision?.reason).toBe('ok');
    expect(approvals.markConsumed(created.id).consumedAt).toBe(decided.row.consumedAt);
    expect(approvals.listByRun(request.runId)).toHaveLength(1);
  });

  it('tracks deletion approvals independently, enforces approved-only and applies once', () => {
    const { owner, now } = setup();
    const deletions = new DeletionApprovalService(owner, now);
    const proposed = deletions.propose({
      runId: 'r-20260101-aaaa',
      nodeId: 'fix',
      path: 'old.ts',
      sha256: 'sha256:abc',
      size: 12,
      reason: '冗余文件',
      findingId: 'f-1',
      executionKey: 'fix@1',
      attemptKey: 'fix@1@1',
    });
    expect(proposed.status).toBe('pending');
    expect(
      deletions.propose({
        runId: 'r-20260101-aaaa',
        nodeId: 'fix',
        path: 'old.ts',
        sha256: 'sha256:abc',
        size: 12,
        reason: '重复提案',
      }).id,
    ).toBe(proposed.id);
    expect(() => deletions.markApplied(proposed.id, 'code_v2')).toThrow();
    const denied = deletions.decide(proposed.id, { decision: 'deny', reason: 'no' });
    expect(denied.row.status).toBe('denied');
    expect(() => deletions.markApplied(proposed.id, 'code_v2')).toThrow();

    const approved = deletions.propose({
      runId: 'r-20260101-aaaa',
      nodeId: 'fix',
      path: 'old2.ts',
      sha256: 'sha256:def',
      size: 3,
      reason: '删',
    });
    deletions.decide(approved.id, { decision: 'approve', actor: 'user' });
    expect(deletions.decide(approved.id, { decision: 'deny' }).alreadyDecided).toBe(true);
    owner
      .prepare(
        `INSERT INTO code_versions (run_id, version_name, version_no, fingerprint, manifest_json, created_at)
         VALUES (?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        'r-20260101-aaaa',
        'code_v3',
        'sha256:fp',
        JSON.stringify({ version: 'code_v3', files: [], totalBytes: 0, fingerprint: 'sha256:fp' }),
        now().toISOString(),
      );
    expect(deletions.markApplied(approved.id, 'code_v3')).toBe(true);
    expect(deletions.markApplied(approved.id, 'code_v4')).toBe(false);
    expect(deletions.getById(approved.id)?.appliedVersion).toBe('code_v3');
  });
});

describe('M2 persistence: shared budget ledger & limits', () => {
  it('reserves/settles atomically, refunds unused reservation and is idempotent by key', () => {
    const { owner, now } = setup();
    const ledger = new SharedBudgetLedger(
      owner,
      'r-20260101-aaaa',
      { maxTokens: 100, maxToolRounds: 2, maxNodeExecutions: 2 },
      now,
    );
    const r1 = ledger.reserve({ kind: 'tokens', amount: 60, idempotencyKey: 'step-1:tokens' });
    expect(ledger.reserve({ kind: 'tokens', amount: 60, idempotencyKey: 'step-1:tokens' }).id).toBe(r1.id);
    expect(ledger.snapshot().reservedTokens).toBe(60);
    expect(() => ledger.reserve({ kind: 'tokens', amount: 50 })).toThrow(BudgetExhaustedError);
    expect(ledger.snapshot().exhausted).toBe(true);
    ledger.settle(r1.id, 40);
    expect(ledger.snapshot()).toMatchObject({ reservedTokens: 0, spentTokens: 40 });
    ledger.settle(r1.id, 999);
    expect(ledger.snapshot().spentTokens).toBe(40);

    const r2 = ledger.reserve({ kind: 'tokens', amount: 30 });
    ledger.release(r2.id);
    expect(ledger.snapshot().reservedTokens).toBe(0);
    expect(ledger.snapshot().spentTokens).toBe(40);

    const tool = ledger.reserve({ kind: 'tool_rounds', amount: 1 });
    ledger.settle(tool.id, 1);
    const node = ledger.reserve({ kind: 'node_executions', amount: 1 });
    ledger.settle(node.id, 1);
    expect(ledger.snapshot()).toMatchObject({ toolRounds: 1, nodeExecutions: 1 });
    expect(() => ledger.reserve({ kind: 'tool_rounds', amount: 2 })).toThrow(BudgetExhaustedError);
  });

  it('enforces caps across concurrent reservations and CappedBudget shares parent usage', async () => {
    const { owner, now } = setup();
    const ledger = new SharedBudgetLedger(owner, 'r-20260101-aaaa', { maxTokens: 100 }, now);
    const attempts = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        Promise.resolve().then(() => {
          const reservation = ledger.reserve({ kind: 'tokens', amount: 40 });
          ledger.settle(reservation.id, 40);
          return reservation.id;
        }),
      ),
    );
    const fulfilled = attempts.filter((result) => result.status === 'fulfilled');
    const rejected = attempts.filter((result) => result.status === 'rejected');
    expect(fulfilled.length).toBe(2);
    expect(rejected.length).toBe(2);
    expect(ledger.snapshot().spentTokens).toBe(80);

    const parent = new SharedBudgetLedger(owner, 'r-20260101-bbbb', { maxTokens: 1000 }, now);
    const child = new CappedBudget(parent, { maxTokens: 50, maxNodeExecutions: 1 });
    const reservation = child.reserve({ kind: 'tokens', amount: 30 });
    child.settle(reservation.id, 30);
    expect(child.snapshot()).toMatchObject({ spentTokens: 30, maxTokens: 50 });
    expect(parent.snapshot().spentTokens).toBe(30);
    expect(() => child.reserve({ kind: 'tokens', amount: 30 })).toThrow(BudgetExhaustedError);
    expect(() => parent.reserve({ kind: 'tokens', amount: 5 })).not.toThrow();
  });

  it('resolves limit priority as min(explicit node, role, spec, defaults)', () => {
    const limits = resolveEffectiveLimits({
      node: { maxToolRounds: 8, timeoutMs: 5000 },
      role: { maxToolRounds: 6, maxTotalTokens: 900 },
      spec: { maxToolRounds: 10, maxTotalTokens: 1000, timeoutMs: 3000, maxNodeExecutions: 12 },
      defaults: { maxTokens: 800, maxToolRounds: 7, maxNodeExecutions: 20 },
    });
    expect(limits).toEqual({
      maxToolRounds: 6,
      maxTotalTokens: 800,
      timeoutMs: 3000,
      maxNodeExecutions: 12,
    });
    expect(resolveEffectiveLimits({ spec: {} })).toEqual({});
  });
});

describe('M2 persistence: self-review regressions', () => {
  it('handles idempotent CappedBudget replays without leaking local reservations and tracks local exhaustion', () => {
    const { owner, now } = setup();
    const parent = new SharedBudgetLedger(owner, 'r-20260101-cccc', { maxTokens: 1000 }, now);
    const child = new CappedBudget(parent, { maxTokens: 50 });
    const first = child.reserve({ kind: 'tokens', amount: 30, idempotencyKey: 'step-a' });
    const replay = child.reserve({ kind: 'tokens', amount: 30, idempotencyKey: 'step-a' });
    expect(replay.id).toBe(first.id);
    expect(child.snapshot().reservedTokens).toBe(30);
    child.settle(first.id, 30);
    const settledReplay = child.reserve({ kind: 'tokens', amount: 30, idempotencyKey: 'step-a' });
    expect(settledReplay.status).toBe('settled');
    expect(child.snapshot()).toMatchObject({ reservedTokens: 0, spentTokens: 30 });
    expect(parent.snapshot().spentTokens).toBe(30);
    expect(() => child.reserve({ kind: 'tokens', amount: 30 })).toThrow(BudgetExhaustedError);
    expect(child.snapshot().exhausted).toBe(true);
  });

  it('keeps restored capped budget accounting idempotent for replayed settled reservations', () => {
    const { owner, now } = setup();
    const parent = new SharedBudgetLedger(owner, 'r-20260101-ffff', { maxNodeExecutions: 10 }, now);
    const key = 'node:r-20260101-ffff:step-a@1@1';
    const settled = parent.reserve({ kind: 'node_executions', amount: 1, idempotencyKey: key });
    parent.settle(settled.id, 1);

    // Crash recovery restored the completed worklog (nodeExecutions=1): replaying
    // the same attempt key must not count it twice and must leave room for step-b.
    const restored = new CappedBudget(parent, { maxNodeExecutions: 2 });
    restored.restoreConsumed({ nodeExecutions: 1, idempotencyKeys: [key] });
    const replay = restored.reserve({ kind: 'node_executions', amount: 1, idempotencyKey: key });
    expect(replay.status).toBe('settled');
    restored.settle(replay.id, 1);
    expect(restored.snapshot()).toMatchObject({ nodeExecutions: 1, exhausted: false });
    const next = restored.reserve({ kind: 'node_executions', amount: 1 });
    expect(next.status).toBe('held');
    restored.settle(next.id, 1);
    expect(restored.snapshot()).toMatchObject({ nodeExecutions: 2, exhausted: false });
    expect(parent.snapshot().nodeExecutions).toBe(2);

    // Settled-before-worklog crash window: nothing was restored, so the replay
    // must still charge the local cap once.
    const replayOnly = new CappedBudget(parent, { maxNodeExecutions: 2 });
    const charged = replayOnly.reserve({
      kind: 'node_executions',
      amount: 1,
      idempotencyKey: key,
    });
    expect(charged.status).toBe('settled');
    expect(replayOnly.snapshot().nodeExecutions).toBe(1);
  });

  it('uses node.budget.maxTokens in limit priority', () => {
    const limits = resolveEffectiveLimits({
      node: { maxTokens: 500, maxToolRounds: 3 },
      role: { maxTotalTokens: 900 },
      spec: { maxTotalTokens: 1000, maxToolRounds: 10 },
    });
    expect(limits.maxTotalTokens).toBe(500);
    expect(limits.maxToolRounds).toBe(3);
  });

  it('rejects attempt identity/specHash mismatches and conflicting completion results', () => {
    const { owner, now } = setup();
    const attempts = new AttemptService(owner, now);
    const base = {
      runId: 'r-20260101-dddd',
      contextKey: 'r-20260101-dddd:review',
      executionKey: 'review@1',
      attemptKey: 'review@1@1',
      executionNo: 1,
      attemptNo: 1,
      nodeId: 'review',
      nodeType: 'agent',
      specHash: 'sha256:x',
    };
    attempts.beginAttempt(base);
    expect(() => attempts.beginAttempt({ ...base, specHash: 'sha256:other' })).toThrow(/身份或 specHash/);
    expect(() => attempts.beginAttempt({ ...base, nodeId: 'other', contextKey: 'r-20260101-dddd:other' })).toThrow();
    attempts.completeAttempt(base.runId, base.attemptKey, { delta: { a: 1 } });
    expect(() => attempts.completeAttempt(base.runId, base.attemptKey, { delta: { a: 2 } })).toThrow(/结果不同/);
    expect(() => attempts.completeAttempt(base.runId, base.attemptKey, { delta: { a: 1 } })).not.toThrow();
  });

  it('markApplied rejects versions that still contain the deletion path', () => {
    const { owner, now } = setup();
    const deletions = new DeletionApprovalService(owner, now);
    const approval = deletions.propose({
      runId: 'r-20260101-eeee',
      nodeId: 'fix',
      path: 'keep.ts',
      sha256: 'sha256:abc',
      size: 2,
      reason: 'x',
    });
    deletions.decide(approval.id, { decision: 'approve' });
    owner
      .prepare(
        `INSERT INTO code_versions (run_id, version_name, version_no, fingerprint, manifest_json, created_at)
         VALUES (?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        'r-20260101-eeee',
        'code_v1',
        'sha256:fp',
        JSON.stringify({ version: 'code_v1', files: [{ path: 'keep.ts', sha256: 'x', lines: 1, bytes: 2 }], totalBytes: 2, fingerprint: 'sha256:fp' }),
        now().toISOString(),
      );
    expect(() => deletions.markApplied(approval.id, 'code_v1')).toThrow(/仍包含待删除路径/);
    expect(deletions.getById(approval.id)?.appliedAt).toBeUndefined();
  });
});

describe('M2 persistence: locks & runtime reducer validation', () => {
  it('grants exclusive run locks, renews, releases and reclaims stale locks', () => {
    const { owner, now } = setup();
    const locks = new RunLockService(owner, now);
    locks.acquire('r-20260101-aaaa', 'owner-1', 5000);
    expect(() => locks.acquire('r-20260101-aaaa', 'owner-2', 5000)).toThrow(RunLockConflictError);
    expect(locks.acquire('r-20260101-aaaa', 'owner-1', 5000).ownerId).toBe('owner-1');
    locks.renew('r-20260101-aaaa', 'owner-1');
    expect(() => locks.renew('r-20260101-aaaa', 'owner-2')).toThrow(RunLockConflictError);
    const later = new Date(Date.parse(now().toISOString()) + 10_000);
    const lateLocks = new RunLockService(owner, () => later);
    expect(lateLocks.acquire('r-20260101-aaaa', 'owner-2', 5000).ownerId).toBe('owner-2');
    locks.release('r-20260101-aaaa', 'owner-1');
    expect(locks.get('r-20260101-aaaa')?.ownerId).toBe('owner-2');
    lateLocks.release('r-20260101-aaaa', 'owner-2');
    expect(locks.get('r-20260101-aaaa')).toBeUndefined();
  });

  it('validates runtime deltas against declared state keys, types and reducers', () => {
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'delta-test',
      name: 'delta',
      roles: [],
      state: {
        list: { reducer: { kind: 'append' }, type: 'array' },
        text: { reducer: { kind: 'replace' }, type: 'string' },
        findings: { reducer: { kind: 'mergeFindings' }, type: 'findings', initial: { findings: [], summary: '' } },
      },
      nodes: [{ id: 'n', type: 'gate', condition: 'always' }],
      edges: [],
      entry: 'n',
      limits: {},
    });
    const state = { list: ['a'], text: 'x', findings: { findings: [], summary: '' } } as unknown as WorkflowState;
    expect(() => validateRuntimeDelta(spec, state, { list: ['b'], text: 'y' }, 'n')).not.toThrow();
    expect(() => validateRuntimeDelta(spec, state, { unknownKey: 1 }, 'n')).toThrow(/未声明/);
    expect(() => validateRuntimeDelta(spec, state, { text: 123 }, 'n')).toThrow(/reducer\/type|必须是字符串/);
    expect(() => validateRuntimeDelta(spec, state, { list: 'not-array' }, 'n')).toThrow(/reducer\/type|必须是/);
    expect(() =>
      validateRuntimeDelta(
        spec,
        state,
        { findings: { findings: [{ severity: '严重', location: 'a', issue: 'b', id: 'f-1' }], summary: 's' } },
        'n',
      ),
    ).not.toThrow();
  });
});


describe('M2 persistence: residual hardening fixes', () => {
  it('masks secrets, truncates and classifies errors in serializeError', () => {
    const long = `boom sk-1234567890 ${'x'.repeat(5000)}`;
    const serialized = serializeError(new Error(long));
    expect(serialized.message).not.toContain('sk-1234567890');
    expect(serialized.message).toContain('sk-***');
    expect(serialized.message.length).toBeLessThanOrEqual(2000 + 10);
    expect(serialized.category).toBe('fatal');
    expect(serialized.retryable).toBe(false);
    expect(serialized.code).toBe('node_error');

    const retryable = serializeError(Object.assign(new Error('rate limited'), { status: 429 }));
    expect(retryable.category).toBe('retryable');
    expect(retryable.retryable).toBe(true);
    const secretError = serializeError(
      Object.assign(new Error('bad key sk-abcdef123456'), { category: 'denied', code: 'auth_failed' }),
    );
    expect(secretError).toMatchObject({ category: 'denied', code: 'auth_failed', retryable: false });
    expect(secretError.message).toContain('sk-***');
  });

  it('rejects approval kind/payload drift, invalid decisions and pending consumption', () => {
    const { owner, now } = setup();
    const approvals = new ApprovalService(owner, now);
    const request = {
      runId: 'r-20260101-jjjj',
      nodeId: 'review',
      executionNo: 1,
      attemptNo: 1,
      toolCallId: 'call-1',
      kind: 'tool',
      payload: { a: 1, b: { c: 2, d: 3 } },
    };
    const created = approvals.getOrCreate(request);
    expect(approvals.getOrCreate({ ...request, payload: { b: { d: 3, c: 2 }, a: 1 } }).id).toBe(created.id);
    expect(() => approvals.getOrCreate({ ...request, kind: 'other' })).toThrow(/kind\/payload/);
    expect(() => approvals.getOrCreate({ ...request, payload: { a: 2 } })).toThrow(/kind\/payload/);
    expect(() =>
      approvals.decide(created.id, { decision: 'maybe' as unknown as 'approve' }),
    ).toThrow(/非法审批决定/);
    expect(approvals.getById(created.id)?.status).toBe('pending');
    expect(() => approvals.markConsumed(created.id)).toThrow(/pending/);
    expect(approvals.getById(created.id)?.consumedAt).toBeUndefined();
    expect(() => approvals.markConsumed('missing')).toThrow(/不存在/);
    approvals.decide(created.id, { decision: 'approve' });
    expect(approvals.markConsumed(created.id).consumedAt).toBeTruthy();
  });

  it('reuses deletion proposals only for matching content and attempt ownership', () => {
    const { owner, now } = setup();
    const deletions = new DeletionApprovalService(owner, now);
    const base = {
      runId: 'r-20260101-kkkk',
      nodeId: 'fix',
      path: 'old.ts',
      reason: 'r',
    };
    const first = deletions.propose({
      ...base,
      sha256: 'sha256:one',
      size: 10,
      executionKey: 'fix@1',
      attemptKey: 'fix@1@1',
    });
    const same = deletions.propose({
      ...base,
      sha256: 'sha256:one',
      size: 10,
      executionKey: 'fix@1',
      attemptKey: 'fix@1@1',
    });
    expect(same.id).toBe(first.id);
    const newContent = deletions.propose({
      ...base,
      sha256: 'sha256:two',
      size: 20,
      executionKey: 'fix@1',
      attemptKey: 'fix@1@1',
    });
    expect(newContent.id).not.toBe(first.id);
    expect(newContent.sha256).toBe('sha256:two');
    const otherAttempt = deletions.propose({
      ...base,
      sha256: 'sha256:one',
      size: 10,
      executionKey: 'fix@1',
      attemptKey: 'fix@1@2',
    });
    expect(otherAttempt.id).not.toBe(first.id);
    expect(() =>
      deletions.decide(first.id, { decision: 'bogus' as unknown as 'approve' }),
    ).toThrow(/非法审批决定/);
  });


  it('validates budget reservation idempotency, caps, settled replay and persisted exhaustion', () => {
    const { owner, now } = setup();
    const ledger = new SharedBudgetLedger(owner, 'r-20260101-llll', { maxTokens: 100 }, now);
    ledger.reserve({ kind: 'tokens', amount: 10, idempotencyKey: 'same' });
    expect(() =>
      ledger.reserve({ kind: 'tokens', amount: 20, idempotencyKey: 'same' }),
    ).toThrow(/冲突/);
    expect(() =>
      ledger.reserve({ kind: 'tool_rounds', amount: 10, idempotencyKey: 'same' }),
    ).toThrow(/冲突/);
    expect(ledger.snapshot().reservedTokens).toBe(10);

    const over = new SharedBudgetLedger(owner, 'r-20260101-mmmm', { maxTokens: 100 }, now);
    const reservation = over.reserve({ kind: 'tokens', amount: 50 });
    expect(() => over.settle(reservation.id, 120)).toThrow(BudgetExhaustedError);
    expect(over.snapshot().exhausted).toBe(true);
    const reader = new SharedBudgetLedger(owner, 'r-20260101-mmmm', { maxTokens: 100 }, now);
    expect(reader.snapshot()).toMatchObject({ spentTokens: 120, exhausted: true });
    expect(() => reader.settle(reservation.id, 120)).toThrow(BudgetExhaustedError);

    const parent = new SharedBudgetLedger(owner, 'r-20260101-nnnn', { maxTokens: 100 }, now);
    for (const caps of [
      { maxTokens: Number.NaN },
      { maxTokens: Number.POSITIVE_INFINITY },
      { maxTokens: -1 },
    ]) {
      expect(() => new CappedBudget(parent, caps)).toThrow();
    }
    const capped = new CappedBudget(parent, { maxTokens: 50 });
    const held = capped.reserve({ kind: 'tokens', amount: 10, idempotencyKey: 'ck' });
    expect(() =>
      capped.reserve({ kind: 'tokens', amount: 20, idempotencyKey: 'ck' }),
    ).toThrow(/冲突/);
    expect(capped.snapshot().reservedTokens).toBe(10);
    capped.release(held.id);
  });

  it('keeps CappedBudget local state untouched when parent settle/release fails', () => {
    let counter = 0;
    let failSettle = true;
    let failRelease = true;
    const parent: BudgetPort = {
      reserve: (input) => ({
        id: `inner-${++counter}`,
        kind: input.kind,
        amount: input.amount,
        status: 'held',
      }),
      settle: () => {
        if (failSettle) throw new Error('parent settle failed');
      },
      release: () => {
        if (failRelease) throw new Error('parent release failed');
      },
      snapshot: () => ({
        reservedTokens: 0,
        spentTokens: 0,
        toolRounds: 0,
        nodeExecutions: 0,
        exhausted: false,
      }),
      checkHeadroom: () => {},
    };
    const child = new CappedBudget(parent, { maxTokens: 100 });
    const reservation = child.reserve({ kind: 'tokens', amount: 10 });
    expect(child.snapshot()).toMatchObject({ reservedTokens: 10, spentTokens: 0 });
    expect(() => child.settle(reservation.id, 10)).toThrow('parent settle failed');
    expect(child.snapshot()).toMatchObject({ reservedTokens: 10, spentTokens: 0 });
    failSettle = false;
    child.settle(reservation.id, 10);
    expect(child.snapshot()).toMatchObject({ reservedTokens: 0, spentTokens: 10 });

    const second = child.reserve({ kind: 'tokens', amount: 5 });
    expect(() => child.release(second.id)).toThrow('parent release failed');
    expect(child.snapshot()).toMatchObject({ reservedTokens: 5 });
    failRelease = false;
    child.release(second.id);
    expect(child.snapshot()).toMatchObject({ reservedTokens: 0 });
  });


  it('compares replay payloads canonically and merges unflattened node limits', () => {
    const { owner, now } = setup();
    const attempts = new AttemptService(owner, now);
    const input = {
      runId: 'r-20260101-oooo',
      contextKey: 'r-20260101-oooo:review',
      executionKey: 'review@1',
      attemptKey: 'review@1@1',
      executionNo: 1,
      attemptNo: 1,
      nodeId: 'review',
      nodeType: 'agent',
      specHash: 'sha256:x',
    };
    attempts.beginAttempt(input);
    attempts.completeAttempt(input.runId, input.attemptKey, { a: 1, b: { c: 2, d: 3 } });
    expect(() =>
      attempts.completeAttempt(input.runId, input.attemptKey, { b: { d: 3, c: 2 }, a: 1 }),
    ).not.toThrow();
    expect(() =>
      attempts.completeAttempt(input.runId, input.attemptKey, { a: 2, b: { c: 2, d: 3 } }),
    ).toThrow(/结果不同/);

    const journal = new StepJournalService(owner, now);
    const stepIdentity = {
      runId: 'r-20260101-oooo',
      contextKey: 'r-20260101-oooo:review',
      executionKey: 'review@1',
      attemptKey: 'review@1@1',
      stepKind: 'llm',
      stepSeq: 1,
      callId: 'llm:1',
    };
    const key = stepIdempotencyKey(stepIdentity);
    journal.recordIntent(stepIdentity, 'fp');
    journal.completeStep(key, { a: 1, b: { c: 2, d: 3 } });
    expect(() => journal.completeStep(key, { b: { d: 3, c: 2 }, a: 1 })).not.toThrow();
    expect(() => journal.completeStep(key, { a: 2 })).toThrow(StepReplayDriftError);

    const limits = resolveEffectiveLimits({
      nodeLimits: { maxToolRounds: 2, timeoutMs: 1000 },
      nodeBudget: { maxToolRounds: 10, maxTokens: 500, timeoutMs: 5000 },
      spec: { maxToolRounds: 20, maxTotalTokens: 2000, timeoutMs: 3000 },
    });
    expect(limits).toEqual({ maxToolRounds: 2, maxTotalTokens: 500, timeoutMs: 1000 });
  });

  it('validates lock ttl, cross-process owner reuse and renew expiry/ownership', () => {
    const { owner, now } = setup();
    const locks = new RunLockService(owner, now);
    for (const ttl of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => locks.acquire('r-20260101-pppp', 'owner-1', ttl)).toThrow(RangeError);
    }
    locks.acquire('r-20260101-pppp', 'owner-1', 5000);
    owner
      .prepare('UPDATE run_locks SET owner_host = ? WHERE run_id = ?')
      .run('other-host', 'r-20260101-pppp');
    expect(() => locks.acquire('r-20260101-pppp', 'owner-1', 5000)).toThrow(RunLockConflictError);
    expect(() => locks.renew('r-20260101-pppp', 'owner-1')).toThrow(/其他进程/);
    owner
      .prepare('UPDATE run_locks SET owner_host = ? WHERE run_id = ?')
      .run(os.hostname(), 'r-20260101-pppp');
    const later = new Date(Date.parse(now().toISOString()) + 10_000);
    const lateLocks = new RunLockService(owner, () => later);
    expect(() => lateLocks.renew('r-20260101-pppp', 'owner-1', 5000)).toThrow(/过期/);
  });

  it('redacts secrets in persisted and legacy approval payloads', () => {
    const { owner } = setup();
    const service = new ApprovalService(owner);
    const row = service.getOrCreate({
      runId: 'r-20260101-qqqq',
      nodeId: 'n',
      executionNo: 1,
      attemptNo: 1,
      toolCallId: 'c1',
      kind: 'tool',
      payload: {
        tool: 'run_command',
        args: {
          command: 'curl -H "Authorization: Bearer fake-token-abcdef123456"',
          apiKey: 'sk-fake1234567890',
          nested: { password: 'placeholder-pass' },
        },
      },
    });
    const serialized = JSON.stringify(row.payload);
    expect(serialized).not.toContain('fake-token-abcdef123456');
    expect(serialized).not.toContain('sk-fake1234567890');
    expect(serialized).not.toContain('placeholder-pass');
    expect(serialized).toContain('[REDACTED]');

    // Legacy rows written before redaction existed are masked on read.
    const rawPayload = JSON.stringify({
      args: { token: 'Bearer secret-token-123456', nested: { secret: 'plain-secret-value' } },
    });
    owner
      .prepare(
        `INSERT INTO approvals
          (id, run_id, node_id, execution_no, attempt_no, tool_call_id, kind, payload_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        'ap_legacy',
        'r-20260101-qqqq',
        'n',
        1,
        1,
        'legacy',
        'tool',
        rawPayload,
        new Date().toISOString(),
      );
    const legacy = service.getById('ap_legacy')!;
    const legacyText = JSON.stringify(legacy.payload);
    expect(legacyText).not.toContain('secret-token-123456');
    expect(legacyText).not.toContain('plain-secret-value');
    expect(legacyText).toContain('[REDACTED]');
  });
});
