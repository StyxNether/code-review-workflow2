import type { SettingsSnapshotDto } from '@crw2/workflow/protocol';

export interface SettingsFormValues {
  modelRef: string;
  thinking: string;
  roundDefault: string;
  roundLimit: string;
  permissionMode: string;
  disableExec: boolean;
  parallelReview: boolean;
  severeOnly: boolean;
  contextTokenBudget: string;
}

/** Project a server settings snapshot into editable string form fields. */
export function settingsFormFromSnapshot(snapshot: SettingsSnapshotDto): SettingsFormValues {
  return {
    modelRef: snapshot.settings.modelRef ?? '',
    thinking: snapshot.settings.thinking ?? '',
    roundDefault: String(snapshot.settings.rounds.default),
    roundLimit: String(snapshot.settings.rounds.limit),
    permissionMode: snapshot.settings.permissionMode,
    disableExec: snapshot.settings.disableExec,
    parallelReview: snapshot.settings.parallelReview,
    severeOnly: snapshot.settings.severeOnly,
    contextTokenBudget:
      snapshot.settings.contextTokenBudget !== undefined
        ? String(snapshot.settings.contextTokenBudget)
        : '',
  };
}

function normalizeForm(values: SettingsFormValues): string[] {
  return [
    values.modelRef.trim(),
    values.thinking.trim(),
    values.roundDefault.trim(),
    values.roundLimit.trim(),
    values.permissionMode,
    String(values.disableExec),
    String(values.parallelReview),
    String(values.severeOnly),
    values.contextTokenBudget.trim(),
  ];
}

/** True when the editable form differs from the last loaded/saved snapshot. */
export function isSettingsDirty(values: SettingsFormValues, snapshot: SettingsSnapshotDto | null): boolean {
  if (snapshot === null) return false;
  const saved = normalizeForm(settingsFormFromSnapshot(snapshot));
  const current = normalizeForm(values);
  return saved.some((value, index) => value !== current[index]);
}

function parseOptionalIntInRange(
  raw: string,
  min: number,
  max: number,
  label: string,
): { ok: true; value?: number } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true };
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, message: `${label}必须是 ${min}–${max} 的整数` };
  }
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < min || value > max) {
    return { ok: false, message: `${label}必须是 ${min}–${max} 的整数` };
  }
  return { ok: true, value };
}

/** Validates the optional 0–10 max-iterations input shared by run/session forms. */
export function parseOptionalMaxIterations(raw: string): { ok: true; value?: number } | { ok: false; message: string } {
  return parseOptionalIntInRange(raw, 0, 10, '最大轮次');
}

/** Validates the optional 0–20 initial-rounds input for session creation. */
export function parseOptionalSessionMaxIterations(
  raw: string,
): { ok: true; value?: number } | { ok: false; message: string } {
  return parseOptionalIntInRange(raw, 0, 20, '初始轮次');
}
