import { describe, expect, it } from 'vitest';
import {
  ConditionExpressionError,
  compileCondition,
  conditionContextFromState,
  describeConditionError,
  evaluateCondition,
  evaluateConditionSource,
  evaluateNamedCondition,
  isNamedCondition,
  parseConditionExpression,
  tokenizeConditionExpression,
} from '../src/index.js';

describe('named conditions', () => {
  it('recognizes the registered condition table', () => {
    for (const name of [
      'always',
      'clean',
      'not_clean',
      'limit_reached',
      'needs_fix',
      'exact_mode',
      'approved',
      'denied',
      'interrupted',
    ]) {
      expect(isNamedCondition(name)).toBe(true);
      expect(compileCondition(name).kind).toBe('named');
    }
    expect(isNamedCondition('is_awesome')).toBe(false);
  });

  it('derives condition context from state with safe defaults', () => {
    const ctx = conditionContextFromState({});
    expect(ctx).toEqual({
      fixRounds: 0,
      maxIterations: 3,
      blockingCount: 1,
      roundsMode: 'up-to',
      approvalDecision: undefined,
      interrupted: false,
    });
    const cleanCtx = conditionContextFromState({ clean: true, fixRounds: 2, maxIterations: 3 });
    expect(cleanCtx.blockingCount).toBe(0);
    const dirty = conditionContextFromState({ blockingCount: 2, fixRounds: 1, maxIterations: 3 });
    expect(dirty.blockingCount).toBe(2);
  });

  it('evaluates named conditions per the routing semantics', () => {
    const base = {
      fixRounds: 1,
      maxIterations: 3,
      blockingCount: 2,
      roundsMode: 'up-to' as const,
      approvalDecision: 'approve' as const,
      interrupted: false,
    };
    expect(evaluateNamedCondition('always', base)).toBe(true);
    expect(evaluateNamedCondition('clean', base)).toBe(false);
    expect(evaluateNamedCondition('not_clean', base)).toBe(true);
    expect(evaluateNamedCondition('limit_reached', base)).toBe(false);
    expect(evaluateNamedCondition('needs_fix', base)).toBe(true);
    expect(evaluateNamedCondition('exact_mode', base)).toBe(false);
    expect(evaluateNamedCondition('approved', base)).toBe(true);
    expect(evaluateNamedCondition('denied', base)).toBe(false);
    expect(evaluateNamedCondition('interrupted', base)).toBe(false);

    expect(evaluateNamedCondition('clean', { ...base, blockingCount: 0 })).toBe(true);
    expect(evaluateNamedCondition('needs_fix', { ...base, blockingCount: 0 })).toBe(false);
    expect(evaluateNamedCondition('limit_reached', { ...base, fixRounds: 3 })).toBe(true);
    expect(evaluateNamedCondition('needs_fix', { ...base, fixRounds: 3 })).toBe(false);
    expect(evaluateNamedCondition('exact_mode', { ...base, roundsMode: 'exact' })).toBe(true);
    expect(evaluateNamedCondition('denied', { ...base, approvalDecision: 'deny' })).toBe(true);
    expect(evaluateNamedCondition('interrupted', { ...base, interrupted: true })).toBe(true);
  });

  it('evaluates named conditions through state objects', () => {
    expect(evaluateConditionSource('needs_fix', { fixRounds: 0, maxIterations: 3, blockingCount: 1 })).toBe(true);
    expect(evaluateConditionSource('clean', { blockingCount: 0 })).toBe(true);
    expect(evaluateConditionSource('interrupted', { status: 'interrupted' })).toBe(true);
  });
});

describe('controlled condition expressions', () => {
  it('tokenizes literals, identifiers and operators deterministically', () => {
    const tokens = tokenizeConditionExpression("state.fixRounds < 3 && state.mode === 'exact'");
    expect(tokens.map((token) => token.type)).toEqual([
      'identifier',
      'punctuation',
      'identifier',
      'operator',
      'number',
      'operator',
      'identifier',
      'punctuation',
      'identifier',
      'operator',
      'string',
      'eof',
    ]);
  });

  it('evaluates comparison, logical and arithmetic expressions', () => {
    const state = {
      fixRounds: 0,
      maxIterations: 3,
      mode: 'exact',
      score: 4,
      review: { count: 2, label: 'ok' },
      flag: true,
      nothing: null,
    };
    const cases: Array<[string, boolean]> = [
      ['state.fixRounds < state.maxIterations', true],
      ['state.fixRounds >= 3', false],
      ['state.fixRounds === 0 && state.flag', true],
      ['state.mode === "exact" || state.flag === false', true],
      ['state.mode !== "up-to"', true],
      ['state.review.count * 2 === 4', true],
      ['state.score + 1 > 4', true],
      ['!(state.fixRounds > 2)', true],
      ['-state.score < 0', true],
      ['state.review.label === "ok" && state.nothing === null', true],
      ['state.review.count % 2 === 0', true],
      ['false || true', true],
    ];
    for (const [expression, expected] of cases) {
      expect(evaluateConditionSource(expression, state), expression).toBe(expected);
    }
  });

  it('compiles expressions to AST and evaluates compiled form', () => {
    const compiled = compileCondition('state.fixRounds < state.maxIterations');
    expect(compiled.kind).toBe('expression');
    expect(evaluateCondition(compiled, { fixRounds: 2, maxIterations: 3 })).toBe(true);
    expect(evaluateCondition(compiled, { fixRounds: 3, maxIterations: 3 })).toBe(false);
  });

  it('rejects arbitrary JS and unsafe tokens', () => {
    const badExpressions = [
      'eval(process.env.SECRET)',
      'Function("return 1")()',
      'state.constructor',
      'state.__proto__',
      'state.fixRounds = 3',
      "state['fixRounds'] < 3",
      '(() => true)()',
      '`${process.env.SECRET}`',
      'state.fixRounds; process.exit(1)',
      'fixRounds < 3',
      'state.fixRounds <',
      'state.fixRounds < 3 extra',
      '',
      '   ',
    ];
    for (const expression of badExpressions) {
      expect(describeConditionError(expression), expression).toBeDefined();
    }
    expect(() => parseConditionExpression('eval(1)')).toThrow(ConditionExpressionError);
  });

  it('rejects division by zero at evaluation time', () => {
    expect(() => evaluateConditionSource('state.x / 0 > 1', { x: 2 })).toThrow(ConditionExpressionError);
  });

  it('treats missing state path as undefined comparison rather than throwing', () => {
    expect(evaluateConditionSource('state.missing === null', {})).toBe(false);
    expect(evaluateConditionSource('state.missing < 3', {})).toBe(false);
  });
});
