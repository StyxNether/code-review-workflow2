import { describe, expect, it } from 'vitest';
import type { SettingsSnapshotDto } from '@crw2/workflow/protocol';
import {
  isSettingsDirty,
  parseOptionalMaxIterations,
  settingsFormFromSnapshot,
} from '../src/settings-form';

const snapshot = {
  settings: {
    modelRef: 'DeepSeek/deepseek-flash',
    thinking: 'high',
    rounds: { default: 3, limit: 10 },
    permissionMode: 'ask',
    disableExec: false,
    parallelReview: false,
    severeOnly: true,
    contextTokenBudget: 8000,
  },
  roundsConfigured: false,
  exists: true,
  valid: true,
  errors: [],
  defaults: {
    rounds: { default: 3, limit: 10 },
    permissionMode: 'ask',
    permissionModes: ['ask', 'auto', 'full'],
    thinkingLevels: ['low', 'high'],
    disableExec: false,
  },
} as unknown as SettingsSnapshotDto;

describe('settings form helpers', () => {
  it('maps a snapshot into editable string fields', () => {
    const form = settingsFormFromSnapshot(snapshot);
    expect(form).toEqual({
      modelRef: 'DeepSeek/deepseek-flash',
      thinking: 'high',
      roundDefault: '3',
      roundLimit: '10',
      permissionMode: 'ask',
      disableExec: false,
      parallelReview: false,
      severeOnly: true,
      contextTokenBudget: '8000',
    });
  });

  it('detects dirty state while ignoring surrounding whitespace', () => {
    const form = settingsFormFromSnapshot(snapshot);
    expect(isSettingsDirty(form, snapshot)).toBe(false);
    expect(isSettingsDirty({ ...form, modelRef: ' DeepSeek/deepseek-flash ' }, snapshot)).toBe(false);
    expect(isSettingsDirty({ ...form, roundDefault: '4' }, snapshot)).toBe(true);
    expect(isSettingsDirty({ ...form, contextTokenBudget: '' }, snapshot)).toBe(true);
    expect(isSettingsDirty({ ...form, severeOnly: false }, snapshot)).toBe(true);
    expect(isSettingsDirty(form, null)).toBe(false);
  });

  it('validates the optional 0–10 max iterations input', () => {
    expect(parseOptionalMaxIterations('')).toEqual({ ok: true });
    expect(parseOptionalMaxIterations(' 3 ')).toEqual({ ok: true, value: 3 });
    expect(parseOptionalMaxIterations('0')).toEqual({ ok: true, value: 0 });
    expect(parseOptionalMaxIterations('10')).toEqual({ ok: true, value: 10 });
    expect(parseOptionalMaxIterations('11').ok).toBe(false);
    expect(parseOptionalMaxIterations('-1').ok).toBe(false);
    expect(parseOptionalMaxIterations('2.5').ok).toBe(false);
    expect(parseOptionalMaxIterations('abc').ok).toBe(false);
  });
});
