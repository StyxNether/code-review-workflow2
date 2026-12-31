import { describe, expect, it } from 'vitest';
import {
  NonSerializableStateError,
  appendReducer,
  applyStateReducer,
  assertJsonSerializable,
  createInitialState,
  errorLatchReducer,
  mergeFindingsReducer,
  parseWorkflowSpec,
  replaceReducer,
  resolveTerminalStatus,
  serializeStateSnapshot,
  sumUsageReducer,
  validateStateUpdate,
  validateStateValue,
} from '../src/index.js';

const baseSpec = () =>
  parseWorkflowSpec({
    specVersion: 1,
    id: 'state-test',
    name: '状态测试',
    roles: [],
    state: {
      review: {
        reducer: { kind: 'mergeFindings' },
        type: 'findings',
        initial: { findings: [], summary: '' },
      },
      usage: { reducer: { kind: 'sumUsage' }, type: 'usage' },
      error: { reducer: { kind: 'errorLatch' }, type: 'error' },
      items: { reducer: { kind: 'append', dedupeBy: ['id'] }, type: 'array' },
      title: { reducer: { kind: 'replace' }, type: 'string', initial: 'untitled' },
    },
    nodes: [{ id: 'review_node', type: 'agent', role: 'reviewer', task: '审查' }],
    edges: [],
    entry: 'review_node',
    limits: {},
  });

describe('mergeFindings reducer', () => {
  it('dedupes by (location, issue), keeps the more severe entry and merges views', () => {
    const left = {
      findings: [
        {
          id: 'f-old',
          severity: '一般',
          location: 'src/a.ts:10',
          issue: '缺少空值检查',
          suggestion: '加可选链',
          views: ['security'],
        },
        { severity: '建议', location: 'src/b.ts:3', issue: '命名不清晰' },
      ],
      summary: '正确性视角',
    };
    const right = {
      findings: [
        {
          severity: '严重',
          location: 'src/a.ts:10',
          issue: '缺少空值检查',
          views: ['correctness'],
        },
        { severity: '严重', location: 'src/c.ts:1', issue: '命令注入', views: ['security'] },
      ],
      summary: '安全视角',
    };
    const merged = mergeFindingsReducer(left, right);
    expect(merged.findings).toEqual([
      {
        id: 'f-1',
        severity: '严重',
        location: 'src/a.ts:10',
        issue: '缺少空值检查',
        suggestion: '加可选链',
        views: ['correctness', 'security'],
      },
      {
        id: 'f-2',
        severity: '建议',
        location: 'src/b.ts:3',
        issue: '命名不清晰',
      },
      {
        id: 'f-3',
        severity: '严重',
        location: 'src/c.ts:1',
        issue: '命令注入',
        views: ['security'],
      },
    ]);
    expect(merged.summary).toBe('正确性视角 / 安全视角');
  });

  it('accepts findings arrays and null sides and is byte-for-byte deterministic', () => {
    const a = {
      findings: [{ severity: '严重', location: 'a:1', issue: 'x' }],
      summary: '',
    };
    const b = [{ severity: '一般', location: 'b:2', issue: 'y' }];
    const first = mergeFindingsReducer(a, b);
    const second = mergeFindingsReducer(a, b);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(mergeFindingsReducer(null, null)).toEqual({ findings: [], summary: '' });
    expect(first.findings.map((finding) => finding.id)).toEqual(['f-1', 'f-2']);
  });

  it('sorts findings within each branch by location then issue (branch order first)', () => {
    const unsorted = {
      findings: [
        { severity: '建议', location: 'z.ts:9', issue: 'late' },
        { severity: '严重', location: 'a.ts:1', issue: 'first' },
      ],
      summary: '',
    };
    const merged = mergeFindingsReducer(unsorted, null);
    expect(merged.findings.map((finding) => finding.location)).toEqual(['a.ts:1', 'z.ts:9']);
    expect(merged.findings.map((finding) => finding.id)).toEqual(['f-1', 'f-2']);
  });

  it('rejects malformed findings input', () => {
    expect(() =>
      mergeFindingsReducer({ findings: [{ severity: '致命', location: 'a', issue: 'x' }] }, null),
    ).toThrow(/未知严重度/);
    expect(() => mergeFindingsReducer({ notFindings: true }, null)).toThrow(TypeError);
  });
});

describe('sumUsage reducer', () => {
  it('sums numeric usage fields, byModel rows and recomputes cacheHitRate', () => {
    const a = {
      calls: 1,
      inputTokens: 100,
      outputTokens: 20,
      cachedTokens: 50,
      byModel: { m1: { calls: 1, inputTokens: 100, outputTokens: 20, cachedTokens: 50 } },
    };
    const b = {
      calls: 2,
      inputTokens: 300,
      outputTokens: 40,
      cachedTokens: 100,
      reasoningTokens: 5,
      byModel: {
        m1: { calls: 1, inputTokens: 100, outputTokens: 10 },
        m2: { calls: 1, inputTokens: 200, outputTokens: 30 },
      },
    };
    const summed = sumUsageReducer(a, b);
    expect(summed.calls).toBe(3);
    expect(summed.inputTokens).toBe(400);
    expect(summed.outputTokens).toBe(60);
    expect(summed.cachedTokens).toBe(150);
    expect(summed.reasoningTokens).toBe(5);
    expect(summed.cacheHitRate).toBeCloseTo(0.375);
    expect(summed.byModel?.m1).toMatchObject({ calls: 2, inputTokens: 200, outputTokens: 30, cachedTokens: 50 });
    expect(summed.byModel?.m1?.cacheHitRate).toBeCloseTo(0.25);
    expect(summed.byModel?.m2).toMatchObject({ calls: 1, inputTokens: 200, outputTokens: 30 });
  });

  it('keeps cachedTokens undefined when neither side reports it', () => {
    const summed = sumUsageReducer(
      { calls: 1, inputTokens: 10, outputTokens: 5 },
      { calls: 1, inputTokens: 10, outputTokens: 5 },
    );
    expect(summed.cachedTokens).toBeUndefined();
    expect(summed.cacheHitRate).toBeUndefined();
  });

  it('rejects negative or non-numeric usage', () => {
    expect(() => sumUsageReducer({ calls: -1, inputTokens: 0, outputTokens: 0 }, null)).toThrow(TypeError);
    expect(() => sumUsageReducer('bad', null)).toThrow(TypeError);
  });
});

describe('errorLatch and append/replace reducers', () => {
  it('latches the first fatal error and never overwrites it', () => {
    const first = { code: 'fatal', message: 'first' };
    const second = { code: 'cancelled', message: 'second' };
    expect(errorLatchReducer(null, first)).toEqual(first);
    expect(errorLatchReducer(first, second)).toBe(first);
    expect(errorLatchReducer(first, null)).toBe(first);
    expect(errorLatchReducer(null, null)).toBeNull();
    expect(() => errorLatchReducer(null, { code: 'x' })).toThrow(TypeError);
  });

  it('append dedupes by declared fields keeping first occurrence; append without dedupe concatenates', () => {
    const deduped = appendReducer(['id']);
    const result = deduped(
      [{ id: 'a', v: 1 }],
      [
        { id: 'a', v: 2 },
        { id: 'b', v: 3 },
      ],
    );
    expect(result).toEqual([
      { id: 'a', v: 1 },
      { id: 'b', v: 3 },
    ]);
    expect(appendReducer()([1], [2, 3])).toEqual([1, 2, 3]);
    expect(() => appendReducer()('not-array', [1])).toThrow(TypeError);
  });

  it('replace picks the newest defined update', () => {
    expect(replaceReducer('old', 'new')).toBe('new');
    expect(replaceReducer('old', undefined)).toBe('old');
  });
});

describe('terminal status precedence', () => {
  it('follows cancelled > failed > budget_exhausted > interrupted > completed', () => {
    expect(resolveTerminalStatus(['completed', 'interrupted', 'budget_exhausted', 'failed', 'cancelled'])).toBe('cancelled');
    expect(resolveTerminalStatus(['completed', 'interrupted', 'budget_exhausted', 'failed'])).toBe('failed');
    expect(resolveTerminalStatus(['completed', 'interrupted', 'budget_exhausted'])).toBe('budget_exhausted');
    expect(resolveTerminalStatus(['completed', 'interrupted'])).toBe('interrupted');
    expect(resolveTerminalStatus(['completed'])).toBe('completed');
    expect(resolveTerminalStatus([])).toBe('completed');
    expect(resolveTerminalStatus(['running', 'completed'])).toBe('completed');
    expect(resolveTerminalStatus(['running'])).toBe('completed');
    expect(resolveTerminalStatus(['running', 'queued'])).toBe('completed');
  });
});

describe('state serialization and runtime validation', () => {
  it('accepts plain JSON values and rejects messages/class instances/undefined/NaN/cycles', () => {
    expect(() =>
      assertJsonSerializable({ a: 1, b: ['x', true, null], c: { d: 2 } }),
    ).not.toThrow();
    class FakeMessage {
      content = 'hi';
    }
    expect(() => assertJsonSerializable({ messages: [new FakeMessage()] })).toThrow(
      NonSerializableStateError,
    );
    expect(() => assertJsonSerializable({ bad: undefined })).toThrow(/undefined/);
    expect(() => assertJsonSerializable({ bad: Number.NaN })).toThrow(/非有限数字/);
    expect(() => assertJsonSerializable({ bad: 1n })).toThrow(NonSerializableStateError);
    expect(() => assertJsonSerializable({ fn: () => 1 })).toThrow(NonSerializableStateError);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => assertJsonSerializable(circular)).toThrow(/循环引用/);
  });

  it('initializes state from declared defaults and applies input overrides', () => {
    const spec = baseSpec();
    const state = createInitialState(spec, { title: 'hello' });
    expect(state.title).toBe('hello');
    expect(state.fixRounds).toBe(0);
    expect(state.maxIterations).toBe(3);
    expect(state.roundsMode).toBe('up-to');
    expect(state.approvalDecision).toBeNull();
    expect(state.usage).toEqual({ calls: 0, inputTokens: 0, outputTokens: 0 });
    for (const value of Object.values(state)) {
      expect(() => assertJsonSerializable(value)).not.toThrow();
    }
    expect(() => createInitialState(spec, { unknownKey: 1 })).toThrow(/未声明的 state key/);
    expect(() => createInitialState(spec, { title: 123 })).toThrow(/必须是字符串/);
  });

  it('applies declared reducers and rejects undeclared keys or wrong value types', () => {
    const spec = baseSpec();
    let state = createInitialState(spec);
    state = applyStateReducer(spec, state, 'title', 'next');
    expect(state.title).toBe('next');
    state = applyStateReducer(spec, state, 'items', [{ id: 'a' }]);
    state = applyStateReducer(spec, state, 'items', [{ id: 'a' }, { id: 'b' }]);
    expect(state.items).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(() => applyStateReducer(spec, state, 'missing', 1)).toThrow(/未声明的 state key/);
    expect(() => applyStateReducer(spec, state, 'review', 'not-findings')).toThrow();
    expect(() => validateStateValue('findings', { findings: [], summary: 42 }, 'state.review')).toThrow(/summary/);
    expect(() => validateStateValue('findings', [], 'state.review')).toThrow(/对象/);
    expect(() => validateStateValue('number', Number.POSITIVE_INFINITY, 'state.n')).toThrow();
    expect(() => validateStateUpdate(spec, { notDeclared: 1 })).toThrow(/未声明的 state key/);
    expect(() => validateStateUpdate(spec, { title: 5 })).toThrow(/必须是字符串/);
  });

  it('serializes snapshots canonically (byte-identical for identical states)', () => {
    const a = { b: 1, a: { d: 2, c: [1, 2] } };
    const b = { a: { c: [1, 2], d: 2 }, b: 1 };
    expect(serializeStateSnapshot(a)).toBe(serializeStateSnapshot(b));
    expect(serializeStateSnapshot(a)).toBe('{"a":{"c":[1,2],"d":2},"b":1}');
  });
});


describe('state residual hardening fixes', () => {
  it('rejects sparse arrays and arrays with extra properties as non-serializable', () => {
    const sparse: unknown[] = [1];
    sparse.length = 3;
    expect(() => assertJsonSerializable({ sparse })).toThrow(NonSerializableStateError);
    expect(() => assertJsonSerializable({ sparse })).toThrow(/稀疏数组空洞/);
    const withExtra: number[] = [1, 2];
    (withExtra as unknown as Record<string, unknown>).extra = 3;
    expect(() => assertJsonSerializable({ withExtra })).toThrow(NonSerializableStateError);
    expect(() => assertJsonSerializable({ withExtra })).toThrow(/数组不允许额外属性/);
  });

  it('keeps __proto__ model names as own byModel keys and rejects non-object byModel', () => {
    const payload = JSON.parse(
      '{"calls":1,"inputTokens":10,"outputTokens":5,"byModel":{"__proto__":{"calls":1,"inputTokens":10,"outputTokens":5}}}',
    ) as Record<string, unknown>;
    const summed = sumUsageReducer(payload, {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      byModel: JSON.parse('{"__proto__":{"calls":1,"inputTokens":5,"outputTokens":1}}') as Record<string, unknown>,
    });
    const byModel = summed.byModel as Record<string, { calls: number; inputTokens: number }>;
    expect(Object.hasOwn(byModel, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(byModel)).toBe(Object.prototype);
    expect(byModel['__proto__']).toMatchObject({ calls: 2, inputTokens: 15, outputTokens: 6 });
    expect((Object.prototype as unknown as { calls?: unknown }).calls).toBeUndefined();
    expect(() => sumUsageReducer({ calls: 0, inputTokens: 0, outputTokens: 0, byModel: 'bad' }, null)).toThrow(TypeError);
    expect(() => sumUsageReducer({ calls: 0, inputTokens: 0, outputTokens: 0, byModel: [] }, null)).toThrow(TypeError);
  });

  it('dedupes findings by an injective canonical tuple key', () => {
    const left = {
      findings: [{ severity: '一般' as const, location: 'a\u0000b', issue: 'c' }],
      summary: '',
    };
    const right = {
      findings: [{ severity: '一般' as const, location: 'a', issue: 'b\u0000c' }],
      summary: '',
    };
    const merged = mergeFindingsReducer(left, right);
    expect(merged.findings).toHaveLength(2);
    expect(merged.findings.map((finding) => finding.location)).toEqual(['a\u0000b', 'a']);
  });
});
