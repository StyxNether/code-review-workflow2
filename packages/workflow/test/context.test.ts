import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AttemptKeySchema,
  ContextKeyError,
  ContextKeySchema,
  ExecutionKeySchema,
  SqliteNodeContextStore,
  bindingsEqual,
  closeAllSqliteOwners,
  getSqliteOwner,
  isValidContextKey,
  makeAttemptKey,
  makeContextKey,
  makeExecutionKey,
  migrateSqliteSchema,
  parseAttemptKey,
  parseContextKey,
  parseExecutionKey,
} from '../src/index.js';

const RUN_ID = 'r-20260101-abcd';
const SESSION_ID = 's-20260101-abcd';

const tempDirs: string[] = [];

function makeStore(): SqliteNodeContextStore {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crw2-context-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'context.sqlite'));
  migrateSqliteSchema(owner);
  return new SqliteNodeContextStore(owner);
}

afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

const binding = {
  specHash: 'sha256:spec1',
  rolePromptHash: 'rph1',
  toolSchemaHash: 'tsh1',
};

describe('three-level execution keys (Design §4.2)', () => {
  it('builds and parses standalone run contextKey', () => {
    const contextKey = makeContextKey({ runId: RUN_ID, nodeId: 'review' });
    expect(contextKey).toBe(`${RUN_ID}:review`);
    expect(parseContextKey(contextKey)).toEqual({
      kind: 'run',
      scopeId: RUN_ID,
      nodeId: 'review',
      contextKey,
    });
    expect(isValidContextKey(contextKey)).toBe(true);
  });

  it('builds and parses session contextKey', () => {
    const contextKey = makeContextKey({ sessionId: SESSION_ID, nodeId: 'orchestrator' });
    expect(contextKey).toBe(`${SESSION_ID}:orchestrator`);
    expect(parseContextKey(contextKey)).toMatchObject({
      kind: 'session',
      scopeId: SESSION_ID,
      nodeId: 'orchestrator',
    });
  });

  it('rejects ambiguous or malformed context keys', () => {
    expect(() => makeContextKey({ runId: RUN_ID, sessionId: SESSION_ID, nodeId: 'review' })).toThrow(
      ContextKeyError,
    );
    expect(() => makeContextKey({ nodeId: 'review' })).toThrow(ContextKeyError);
    expect(() => makeContextKey({ runId: '../evil', nodeId: 'review' })).toThrow();
    expect(() => makeContextKey({ runId: RUN_ID, nodeId: '1 bad' })).toThrow(ContextKeyError);
    for (const bad of ['', 'no-colon', `${RUN_ID}:`, `:${'review'}`, `bad-scope:review`, `${RUN_ID}:a:b`]) {
      expect(isValidContextKey(bad), bad).toBe(false);
      expect(() => parseContextKey(bad)).toThrow(ContextKeyError);
    }
  });

  it('builds and parses executionKey and attemptKey round-trips', () => {
    const executionKey = makeExecutionKey('review', 1);
    expect(executionKey).toBe('review@1');
    expect(parseExecutionKey(executionKey)).toEqual({
      nodeId: 'review',
      executionNo: 1,
      executionKey,
    });
    const attemptKey = makeAttemptKey(executionKey, 2);
    expect(attemptKey).toBe('review@1@2');
    expect(parseAttemptKey(attemptKey)).toEqual({
      nodeId: 'review',
      executionNo: 1,
      attemptNo: 2,
      executionKey,
      attemptKey,
    });
  });

  it('rejects zero/negative/non-integer execution and attempt numbers', () => {
    expect(() => makeExecutionKey('review', 0)).toThrow(ContextKeyError);
    expect(() => makeExecutionKey('review', -1)).toThrow(ContextKeyError);
    expect(() => makeExecutionKey('review', 1.5)).toThrow(ContextKeyError);
    expect(() => makeExecutionKey('bad id', 1)).toThrow(ContextKeyError);
    expect(() => makeAttemptKey('review@1', 0)).toThrow(ContextKeyError);
    expect(() => makeAttemptKey('invalid', 1)).toThrow(ContextKeyError);
    expect(() => parseExecutionKey('review@0')).toThrow(ContextKeyError);
    expect(() => parseAttemptKey('review@1@0')).toThrow(ContextKeyError);
    expect(() => parseAttemptKey('review@1')).toThrow(ContextKeyError);
  });

  it('exports zod schemas matching the key formats', () => {
    expect(ContextKeySchema.parse(`${RUN_ID}:review`)).toBe(`${RUN_ID}:review`);
    expect(ExecutionKeySchema.parse('review@2')).toBe('review@2');
    expect(AttemptKeySchema.parse('review@2@3')).toBe('review@2@3');
    expect(ContextKeySchema.safeParse('bad').success).toBe(false);
    expect(ExecutionKeySchema.safeParse('review@0').success).toBe(false);
    expect(AttemptKeySchema.safeParse('review@1').success).toBe(false);
  });
});

describe('epoch binding and SQLite NodeContext store stub', () => {
  it('creates a context + epoch 1 and reuses the epoch while binding is unchanged', () => {
    const store = makeStore();
    const contextKey = `${RUN_ID}:review`;
    const first = store.ensureEpoch({ contextKey, binding, now: '2026-01-01T00:00:00.000Z' });
    expect(first.createdNewEpoch).toBe(true);
    expect(first.epochCreated).toBe(true);
    expect(first.context).toMatchObject({
      contextKey,
      runId: RUN_ID,
      nodeId: 'review',
      currentEpoch: 1,
      binding,
    });
    expect(first.epoch).toMatchObject({
      contextKey,
      epochNo: 1,
      status: 'active',
      binding,
      archivedCoversSeq: null,
    });

    const second = store.ensureEpoch({
      contextKey,
      binding: { ...binding },
      now: '2026-01-01T00:00:05.000Z',
    });
    expect(second.createdNewEpoch).toBe(false);
    expect(second.epoch.epochNo).toBe(1);
    expect(bindingsEqual(second.context.binding, binding)).toBe(true);
  });

  it('opens a new epoch and archives the old one when specHash/rolePromptHash/toolSchemaHash drifts', () => {
    const store = makeStore();
    const contextKey = `${RUN_ID}:review`;
    store.ensureEpoch({ contextKey, binding, now: '2026-01-01T00:00:00.000Z' });
    const drifted = store.ensureEpoch({
      contextKey,
      binding: { ...binding, specHash: 'sha256:spec2' },
      now: '2026-01-01T00:00:10.000Z',
    });
    expect(drifted.createdNewEpoch).toBe(true);
    expect(drifted.epochCreated).toBe(false);
    expect(drifted.epoch.epochNo).toBe(2);
    expect(drifted.context.currentEpoch).toBe(2);
    expect(drifted.context.binding.specHash).toBe('sha256:spec2');
    expect(store.getEpoch(contextKey, 1)?.status).toBe('archived');
    expect(store.getEpoch(contextKey, 2)?.status).toBe('active');

    const promptDrift = store.ensureEpoch({
      contextKey,
      binding: { ...drifted.context.binding, rolePromptHash: 'rph2' },
      now: '2026-01-01T00:00:20.000Z',
    });
    expect(promptDrift.context.currentEpoch).toBe(3);
    expect(store.getEpoch(contextKey, 2)?.status).toBe('archived');

    const toolDrift = store.ensureEpoch({
      contextKey,
      binding: { ...promptDrift.context.binding, toolSchemaHash: 'tsh2' },
      now: '2026-01-01T00:00:30.000Z',
    });
    expect(toolDrift.context.currentEpoch).toBe(4);
    expect(store.getEpoch(contextKey, 3)?.status).toBe('archived');
    expect(store.getEpoch(contextKey, 4)?.status).toBe('active');
  });

  it('rejects markAttemptAbandoned on archived epochs and mismatched node keys', () => {
    const store = makeStore();
    const contextKey = `${RUN_ID}:review`;
    store.ensureEpoch({ contextKey, binding });
    store.appendMessage({
      contextKey,
      epochNo: 1,
      executionKey: 'review@1',
      attemptKey: 'review@1@1',
      attempt: 1,
      role: 'assistant',
      contentRef: 'attempt1',
    });
    store.ensureEpoch({ contextKey, binding: { ...binding, specHash: 'sha256:spec2' } });
    expect(() => store.markAttemptAbandoned(contextKey, 1, 'review@1@1')).toThrow(/已归档/);
    expect(() => store.markAttemptAbandoned(contextKey, 2, 'other@1@1')).toThrow(/不一致/);
    expect(() => store.markAttemptAbandoned(contextKey, 9, 'review@1@1')).toThrow(/纪元不存在/);
  });

  it('rejects unsafe exponent/huge execution and attempt numbers', () => {
    expect(() => makeExecutionKey('review', 1e21)).toThrow(ContextKeyError);
    expect(() => makeAttemptKey('review@1', 1e21)).toThrow(ContextKeyError);
    expect(() => parseExecutionKey('review@999999999999999999999')).toThrow(ContextKeyError);
    expect(() => parseAttemptKey('review@1@999999999999999999999')).toThrow(ContextKeyError);
  });

  it('opens a new epoch when forceNewEpoch is set (compaction hook)', () => {
    const store = makeStore();
    const contextKey = `${RUN_ID}:review`;
    store.ensureEpoch({ contextKey, binding });
    const forced = store.ensureEpoch({ contextKey, binding, forceNewEpoch: true });
    expect(forced.createdNewEpoch).toBe(true);
    expect(forced.context.currentEpoch).toBe(2);
    expect(store.getEpoch(contextKey, 1)?.status).toBe('archived');
  });

  it('stores session-scoped metadata for session contexts', () => {
    const store = makeStore();
    const contextKey = `${SESSION_ID}:orchestrator`;
    const result = store.ensureEpoch({ contextKey, binding });
    expect(result.context).toMatchObject({
      contextKey,
      sessionId: SESSION_ID,
      nodeId: 'orchestrator',
    });
    expect(result.context.runId).toBeUndefined();
  });

  it('appends messages monotonically per epoch and validates execution/attempt identity', () => {
    const store = makeStore();
    const contextKey = `${RUN_ID}:review`;
    store.ensureEpoch({ contextKey, binding });
    const first = store.appendMessage({
      contextKey,
      epochNo: 1,
      executionKey: 'review@1',
      attemptKey: 'review@1@1',
      attempt: 1,
      role: 'system',
      contentRef: '{"kind":"inline","ref":"system prompt"}',
    });
    expect(first.seq).toBe(0);
    expect(first.status).toBe('committed');
    const second = store.appendMessage({
      contextKey,
      epochNo: 1,
      executionKey: 'review@1',
      attemptKey: 'review@1@1',
      attempt: 1,
      role: 'user',
      contentRef: '{"kind":"inline","ref":"task"}',
    });
    expect(second.seq).toBe(1);
    const third = store.appendMessage({
      contextKey,
      epochNo: 1,
      executionKey: 'review@2',
      attemptKey: 'review@2@1',
      attempt: 1,
      role: 'assistant',
      contentRef: '{"kind":"inline","ref":"answer"}',
    });
    expect(third.seq).toBe(2);

    expect(() =>
      store.appendMessage({
        contextKey,
        epochNo: 1,
        executionKey: 'review@1',
        attemptKey: 'review@2@1',
        attempt: 1,
        role: 'user',
        contentRef: 'x',
      }),
    ).toThrow(/不属于 executionKey/);
    expect(() =>
      store.appendMessage({
        contextKey,
        epochNo: 1,
        executionKey: 'review@1',
        attemptKey: 'review@1@2',
        attempt: 1,
        role: 'user',
        contentRef: 'x',
      }),
    ).toThrow(/attempt 参数/);
    expect(() =>
      store.appendMessage({
        contextKey: `${RUN_ID}:ghost`,
        epochNo: 1,
        executionKey: 'ghost@1',
        attemptKey: 'ghost@1@1',
        attempt: 1,
        role: 'user',
        contentRef: 'x',
      }),
    ).toThrow(/节点上下文不存在/);
    expect(() =>
      store.appendMessage({
        contextKey,
        epochNo: 1,
        executionKey: 'other@1',
        attemptKey: 'other@1@1',
        attempt: 1,
        role: 'user',
        contentRef: 'x',
      }),
    ).toThrow(/节点 "other" 与 contextKey 节点 "review" 不一致/);
    expect(() =>
      store.appendMessage({
        contextKey,
        epochNo: 9,
        executionKey: 'review@1',
        attemptKey: 'review@1@1',
        attempt: 1,
        role: 'user',
        contentRef: 'x',
      }),
    ).toThrow(/纪元不存在/);
  });

  it('rejects appending to an archived epoch', () => {
    const store = makeStore();
    const contextKey = `${RUN_ID}:review`;
    store.ensureEpoch({ contextKey, binding });
    store.ensureEpoch({ contextKey, binding: { ...binding, specHash: 'sha256:spec2' } });
    expect(() =>
      store.appendMessage({
        contextKey,
        epochNo: 1,
        executionKey: 'review@1',
        attemptKey: 'review@1@1',
        attempt: 1,
        role: 'user',
        contentRef: 'x',
      }),
    ).toThrow(/已归档/);
  });

  it('marks failed attempts abandoned and filters logical prompt messages', () => {
    const store = makeStore();
    const contextKey = `${RUN_ID}:review`;
    store.ensureEpoch({ contextKey, binding });
    store.appendMessage({
      contextKey,
      epochNo: 1,
      executionKey: 'review@1',
      attemptKey: 'review@1@1',
      attempt: 1,
      role: 'assistant',
      contentRef: 'attempt1',
    });
    store.appendMessage({
      contextKey,
      epochNo: 1,
      executionKey: 'review@1',
      attemptKey: 'review@1@2',
      attempt: 2,
      role: 'assistant',
      contentRef: 'attempt2-failed',
    });
    store.appendMessage({
      contextKey,
      epochNo: 1,
      executionKey: 'review@1',
      attemptKey: 'review@1@3',
      attempt: 3,
      role: 'user',
      contentRef: 'attempt3-in-progress',
    });

    expect(store.markAttemptAbandoned(contextKey, 1, 'review@1@2')).toBe(1);
    expect(store.markAttemptAbandoned(contextKey, 1, 'review@1@2')).toBe(0);

    const all = store.listMessages(contextKey, 1);
    expect(all.map((message) => message.status)).toEqual(['committed', 'abandoned', 'committed']);
    const committedOnly = store.listMessages(contextKey, 1, { includeAbandoned: false });
    expect(committedOnly.map((message) => message.contentRef)).toEqual([
      'attempt1',
      'attempt3-in-progress',
    ]);

    const prompt = store.getPromptMessages(contextKey, 1, 'review@1@3');
    expect(prompt.map((message) => message.contentRef)).toEqual(['attempt1', 'attempt3-in-progress']);
    const promptNewAttempt = store.getPromptMessages(contextKey, 1, 'review@1@4');
    expect(promptNewAttempt.map((message) => message.contentRef)).toEqual([
      'attempt1',
      'attempt3-in-progress',
    ]);
    expect(store.getPromptMessages(contextKey, 1, 'review@1@2').map((m) => m.contentRef)).toEqual([
      'attempt1',
      'attempt3-in-progress',
    ]);
    expect(store.markAttemptAbandoned(contextKey, 1, 'review@1@3')).toBe(1);
    expect(store.getPromptMessages(contextKey, 1, 'review@1@3').map((m) => m.contentRef)).toEqual([
      'attempt1',
    ]);
  });
});
