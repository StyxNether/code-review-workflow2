import { describe, expect, it } from 'vitest';
import type { SettingsFormValues } from '../src/settings-form';
import {
  CONTEXT_BUDGET_MAX,
  CONTEXT_BUDGET_MIN,
  MEMORY_CONTENT_MAX_LENGTH,
  MEMORY_REASON_MAX_LENGTH,
  RATIONALE_MAX_LENGTH,
  isValidThinkingSelector,
  validateMemoryCompact,
  validateMemoryCorrection,
  validateMemoryRollback,
  validateOptionalDecisionReason,
  validateRationale,
  validateSettingsForm,
} from '../src/validation';

const levels = ['off', 'low', 'medium', 'high', 'max'] as const;

function form(overrides: Partial<SettingsFormValues> = {}): SettingsFormValues {
  return {
    modelRef: 'Provider/model',
    thinking: 'high',
    roundDefault: '3',
    roundLimit: '10',
    permissionMode: 'ask',
    disableExec: false,
    parallelReview: false,
    severeOnly: false,
    contextTokenBudget: '8000',
    ...overrides,
  };
}

describe('settings form validation mirrors shared constraints', () => {
  it('accepts valid values and builds the PUT payload', () => {
    const result = validateSettingsForm(form(), { thinkingLevels: levels });
    expect(result).toEqual({
      ok: true,
      payload: {
        modelRef: 'Provider/model',
        thinking: 'high',
        rounds: { default: 3, limit: 10 },
        permissionMode: 'ask',
        disableExec: false,
        parallelReview: false,
        severeOnly: false,
        contextTokenBudget: 8000,
      },
    });
  });

  it('accepts optional empty values and boundary rounds 0 <= default <= limit <= 20', () => {
    const result = validateSettingsForm(
      form({ modelRef: ' ', thinking: '', roundDefault: '0', roundLimit: '20', contextTokenBudget: '' }),
      { thinkingLevels: levels },
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload.modelRef).toBeNull();
      expect(result.payload.thinking).toBeNull();
      expect(result.payload.rounds).toEqual({ default: 0, limit: 20 });
      expect(result.payload.contextTokenBudget).toBeNull();
    }
    const equal = validateSettingsForm(form({ roundDefault: '20', roundLimit: '20' }), {
      thinkingLevels: levels,
    });
    expect(equal.ok).toBe(true);
  });

  it('rejects rounds outside 0–20 and default > limit', () => {
    expect(validateSettingsForm(form({ roundDefault: '-1' }), { thinkingLevels: levels })).toEqual({
      ok: false,
      fieldErrors: { roundDefault: '默认轮次必须是 0–20 的整数' },
    });
    expect(validateSettingsForm(form({ roundLimit: '21' }), { thinkingLevels: levels })).toEqual({
      ok: false,
      fieldErrors: { roundLimit: '配置校验上限 limit 必须是 0–20 的整数' },
    });
    expect(validateSettingsForm(form({ roundDefault: '11', roundLimit: '10' }), { thinkingLevels: levels })).toEqual({
      ok: false,
      fieldErrors: { roundLimit: '轮次必须满足 0 ≤ default ≤ limit ≤ 20' },
    });
    expect(validateSettingsForm(form({ roundDefault: '2.5' }), { thinkingLevels: levels }).ok).toBe(false);
    expect(validateSettingsForm(form({ roundDefault: '', roundLimit: '' }), { thinkingLevels: levels })).toEqual({
      ok: false,
      fieldErrors: {
        roundDefault: '默认轮次必须是 0–20 的整数',
        roundLimit: '配置校验上限 limit 必须是 0–20 的整数',
      },
    });
  });

  it('validates thinking against the shared level table plus budget:<n>', () => {
    expect(isValidThinkingSelector('high', levels)).toBe(true);
    expect(isValidThinkingSelector('budget:1024', levels)).toBe(true);
    expect(isValidThinkingSelector('budget:0', levels)).toBe(false);
    expect(isValidThinkingSelector('budget:abc', levels)).toBe(false);
    expect(isValidThinkingSelector('turbo', levels)).toBe(false);
    const unknown = validateSettingsForm(form({ thinking: 'turbo' }), { thinkingLevels: levels });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.fieldErrors.thinking).toContain('未知 thinking 挡位');

    const tooLong = validateSettingsForm(form({ thinking: 'x'.repeat(65) }), { thinkingLevels: levels });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.fieldErrors.thinking).toContain('64');
  });

  it('validates modelRef length, permission mode and context budget bounds', () => {
    const longModel = validateSettingsForm(form({ modelRef: 'm'.repeat(201) }), { thinkingLevels: levels });
    expect(longModel.ok).toBe(false);
    if (!longModel.ok) expect(longModel.fieldErrors.modelRef).toContain('200');

    const badMode = validateSettingsForm(form({ permissionMode: 'never' }), { thinkingLevels: levels });
    expect(badMode.ok).toBe(false);
    if (!badMode.ok) expect(badMode.fieldErrors.permissionMode).toBeDefined();

    const lowBudget = validateSettingsForm(
      form({ contextTokenBudget: String(CONTEXT_BUDGET_MIN - 1) }),
      { thinkingLevels: levels },
    );
    expect(lowBudget.ok).toBe(false);
    if (!lowBudget.ok) expect(lowBudget.fieldErrors.contextTokenBudget).toContain('1024');
    const highBudget = validateSettingsForm(
      form({ contextTokenBudget: String(CONTEXT_BUDGET_MAX + 1) }),
      { thinkingLevels: levels },
    );
    expect(highBudget.ok).toBe(false);
    const badBudget = validateSettingsForm(form({ contextTokenBudget: '1.5' }), { thinkingLevels: levels });
    expect(badBudget.ok).toBe(false);
  });
});

describe('spec patch rationale validation mirrors 1..2000 trimmed', () => {
  it('validates proposal rationale', () => {
    expect(validateRationale('  调整描述  ')).toEqual({ ok: true, value: '调整描述' });
    expect(validateRationale('   ')).toEqual({ ok: false, message: '提案理由不能为空' });
    const max = '理'.repeat(RATIONALE_MAX_LENGTH);
    expect(validateRationale(max)).toEqual({ ok: true, value: max });
    expect(validateRationale('理'.repeat(RATIONALE_MAX_LENGTH + 1))).toEqual({
      ok: false,
      message: '提案理由不能超过 2000 字符',
    });
  });

  it('validates optional decision reasons', () => {
    expect(validateOptionalDecisionReason('   ')).toEqual({ ok: true });
    expect(validateOptionalDecisionReason(' 同意 ')).toEqual({ ok: true, value: '同意' });
    expect(validateOptionalDecisionReason('x'.repeat(2001), '决定理由').ok).toBe(false);
  });
});

describe('role memory validation mirrors server limits', () => {
  it('validates correction content 1..1000 and reason <=500', () => {
    expect(validateMemoryCorrection({ content: '新内容', reason: '  用户纠正  ' })).toEqual({
      ok: true,
      content: '新内容',
      reason: '用户纠正',
    });
    expect(validateMemoryCorrection({ content: 'ok', reason: '' })).toEqual({
      ok: true,
      content: 'ok',
    });
    expect(validateMemoryCorrection({ content: '   ' }).ok).toBe(false);
    expect(validateMemoryCorrection({ content: 'x'.repeat(MEMORY_CONTENT_MAX_LENGTH + 1) })).toEqual({
      ok: false,
      fieldErrors: { content: '修正内容不能超过 1000 字符' },
    });
    expect(validateMemoryCorrection({ content: 'ok', reason: 'r'.repeat(MEMORY_REASON_MAX_LENGTH + 1) })).toEqual({
      ok: false,
      fieldErrors: { reason: '理由不能超过 500 字符' },
    });
  });

  it('validates compact scope id and reason, and rollback reason', () => {
    expect(validateMemoryCompact({ scopeId: ' ws_1 ', reason: ' 整理 ' })).toEqual({
      ok: true,
      scopeId: 'ws_1',
      reason: '整理',
    });
    expect(validateMemoryCompact({ scopeId: '' })).toEqual({
      ok: false,
      fieldErrors: { scopeId: '请填写作用域 id' },
    });
    expect(validateMemoryCompact({ scopeId: 'x'.repeat(201) }).ok).toBe(false);
    expect(validateMemoryCompact({ scopeId: 'ws_1', reason: 'r'.repeat(501) })).toEqual({
      ok: false,
      fieldErrors: { reason: '整理理由不能超过 500 字符' },
    });

    expect(validateMemoryRollback('  ')).toEqual({ ok: true });
    expect(validateMemoryRollback(' 回滚 ')).toEqual({ ok: true, value: '回滚' });
    expect(validateMemoryRollback('r'.repeat(501))).toEqual({
      ok: false,
      message: '回滚理由不能超过 500 字符',
    });
  });
});
