import type { SettingsSnapshotDto } from '@crw2/workflow/protocol';
import {
  parseOptionalMaxIterations,
  parseOptionalSessionMaxIterations,
} from './settings-form';

/** Form defaults sourced from saved settings so untouched fields inherit server defaults. */
export interface RunFormDefaults {
  severeOnly: boolean;
  parallelReview: boolean;
  disableExec: boolean;
}

export interface SessionFormDefaults {
  severeOnly: boolean;
  disableExec: boolean;
}

export function defaultsFromSettings(settings: SettingsSnapshotDto['settings']): RunFormDefaults {
  return {
    severeOnly: settings.severeOnly === true,
    parallelReview: settings.parallelReview === true,
    disableExec: settings.disableExec === true,
  };
}

export function sessionDefaultsFromSettings(
  settings: Pick<SettingsSnapshotDto['settings'], 'severeOnly' | 'disableExec'>,
): SessionFormDefaults {
  return {
    severeOnly: settings.severeOnly === true,
    disableExec: settings.disableExec === true,
  };
}

export interface RunCreateInput {
  workflowId: string;
  requirement: string;
  maxIterationsRaw: string;
  roundsMode: string;
  severeOnly: boolean;
  parallelReview: boolean;
  disableExec: boolean;
  touched: { severeOnly?: boolean; disableExec?: boolean };
  modelRef: string;
}

export interface SessionCreateInput {
  workspaceId: string;
  maxIterationsRaw: string;
  roundsMode: string;
  severeOnly: boolean;
  disableExec: boolean;
  touched: { severeOnly?: boolean; disableExec?: boolean };
  modelRef: string;
}

export type CreateBodyResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; message: string };

/**
 * Builds POST /api/runs payload. Untouched setting-backed flags are omitted so
 * saved settings (notably disableExec) stay authoritative on the server.
 */
export function buildRunCreateBody(input: RunCreateInput): CreateBodyResult {
  const parsedIterations = parseOptionalMaxIterations(input.maxIterationsRaw);
  if (!parsedIterations.ok) return parsedIterations;
  const body: Record<string, unknown> = {
    workflowId:
      input.parallelReview && input.workflowId === 'review-fix-loop'
        ? 'parallel-review'
        : input.workflowId,
    roundsMode: input.roundsMode,
  };
  if (input.touched.severeOnly === true) body.severeOnly = input.severeOnly;
  if (input.touched.disableExec === true) body.disableExec = input.disableExec;
  if (input.requirement.trim().length > 0) body.requirement = input.requirement.trim();
  if (parsedIterations.value !== undefined) body.maxIterations = parsedIterations.value;
  if (input.modelRef.trim().length > 0) body.modelRef = input.modelRef.trim();
  return { ok: true, body };
}

/**
 * Builds POST /api/sessions payload. Empty maxIterations is omitted so the
 * server applies its configured default; untouched flags inherit settings.
 */
export function buildSessionCreateBody(input: SessionCreateInput): CreateBodyResult {
  const parsedIterations = parseOptionalSessionMaxIterations(input.maxIterationsRaw);
  if (!parsedIterations.ok) return parsedIterations;
  const body: Record<string, unknown> = { roundsMode: input.roundsMode };
  if (input.touched.severeOnly === true) body.severeOnly = input.severeOnly;
  if (input.touched.disableExec === true) body.disableExec = input.disableExec;
  if (input.workspaceId !== '') body.workspaceId = input.workspaceId;
  if (parsedIterations.value !== undefined) body.maxIterations = parsedIterations.value;
  if (input.modelRef.trim().length > 0) body.modelRef = input.modelRef.trim();
  return { ok: true, body };
}
