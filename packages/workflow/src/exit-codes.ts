import type { RunStatus } from './state.js';

/**
 * CLI exit-code semantics (Design §6.3): 0 = clean completion, 1 = blocked at
 * the round limit / severe findings (review --json only), 2 = run/config/other
 * error. Shared by CLI (M6) and session/run services so all surfaces agree.
 */
export type CliExitCode = 0 | 1 | 2;

export interface RunExitInput {
  readonly status: RunStatus;
  readonly blockingCount?: number;
}

/** `run`/`continue`/`restart-from-version`: 0 clean, 1 limit with blocking findings, 2 error. */
export function resolveRunExitCode(input: RunExitInput): CliExitCode {
  if (input.status !== 'completed') return 2;
  return (input.blockingCount ?? 0) > 0 ? 1 : 0;
}

/** `chat`: decided by the last round; no rounds → 0. */
export function resolveChatExitCode(
  lastRound: { readonly status: RunStatus; readonly blockingCount?: number } | undefined,
): CliExitCode {
  if (lastRound === undefined) return 0;
  return resolveRunExitCode(lastRound);
}

/** `review`: exit 1 only in --json mode with at least one severe finding. */
export function resolveReviewExitCode(input: {
  readonly status: RunStatus;
  readonly severeCount: number;
  readonly jsonMode: boolean;
}): CliExitCode {
  if (input.status !== 'completed') return 2;
  if (input.jsonMode && input.severeCount > 0) return 1;
  return 0;
}
