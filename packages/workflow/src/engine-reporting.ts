import type { WorkflowEventType } from './event-types.js';
import {
  sanitizeErrorMessage,
  sanitizeRunError,
  type RunWorkflowResult,
  type WorkflowHostBundle,
} from './engine-shared.js';
import type { BudgetPort } from './persistence.js';
import {
  appendRunEvent,
  createRunRecord,
  indexRunRecord,
  listIndexedWorkLogs,
  parseWorkLogRecord,
  writeRunRecord,
  writeStateSnapshot,
  type RunRecord,
  type WorkLogRecord,
} from './records.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import type { WorkflowSpec } from './spec.js';
import type { RunStatus, WorkflowState } from './state.js';

function usageFromState(state: Record<string, unknown>): RunRecord['usage'] {
  const usage = state.usage;
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return undefined;
  const record = usage as Record<string, unknown>;
  const result: NonNullable<RunRecord['usage']> = {};
  for (const key of ['calls', 'inputTokens', 'outputTokens', 'cachedTokens', 'reasoningTokens'] as const) {
    if (typeof record[key] === 'number') result[key] = record[key] as number;
  }
  if (typeof record.cacheHitRate === 'number') result.cacheHitRate = record.cacheHitRate;
  return Object.keys(result).length > 0 ? result : undefined;
}

function byModelFromWorkLogs(
  workLogs: readonly WorkLogRecord[],
): Record<string, { calls: number; inputTokens: number; outputTokens: number; cachedTokens?: number }> | undefined {
  const byModel: Record<
    string,
    { calls: number; inputTokens: number; outputTokens: number; cachedTokens?: number }
  > = {};
  for (const log of workLogs) {
    for (const entry of log.usage) {
      const model = byModel[entry.model] ?? { calls: 0, inputTokens: 0, outputTokens: 0 };
      model.calls += 1;
      model.inputTokens += entry.input;
      model.outputTokens += entry.output;
      if (entry.cachedTokens !== undefined) {
        model.cachedTokens = (model.cachedTokens ?? 0) + entry.cachedTokens;
      }
      byModel[entry.model] = model;
    }
  }
  return Object.keys(byModel).length > 0 ? byModel : undefined;
}

function usageFromWorkLogs(workLogs: readonly WorkLogRecord[]): RunRecord['usage'] {
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let hasCached = false;
  for (const log of workLogs) {
    for (const entry of log.usage) {
      calls += 1;
      inputTokens += entry.input;
      outputTokens += entry.output;
      if (entry.cachedTokens !== undefined) {
        cachedTokens += entry.cachedTokens;
        hasCached = true;
      }
    }
  }
  if (calls === 0) return undefined;
  return {
    calls,
    inputTokens,
    outputTokens,
    ...(hasCached ? { cachedTokens } : {}),
    ...(hasCached && inputTokens > 0 ? { cacheHitRate: Math.min(1, cachedTokens / inputTokens) } : {}),
  };
}

function listDescendantWorkLogs(owner: SqliteConnectionOwner, rootRunId: string): WorkLogRecord[] {
  const records: WorkLogRecord[] = [];
  const visited = new Set<string>([rootRunId]);
  let frontier = [rootRunId];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const parentId of frontier) {
      const rows = owner
        .prepare('SELECT id FROM runs WHERE parent_run_id = ?')
        .all(parentId) as Array<{ id: string }>;
      for (const row of rows) {
        if (visited.has(row.id)) continue;
        visited.add(row.id);
        next.push(row.id);
        for (const logRow of listIndexedWorkLogs(owner, row.id)) {
          try {
            records.push(parseWorkLogRecord(JSON.parse(logRow.recordJson)));
          } catch {
            // ignore corrupt projection; SQLite authority still has the row
          }
        }
      }
    }
    frontier = next;
  }
  return records;
}

function cacheFromWorkLogs(workLogs: readonly WorkLogRecord[]): RunRecord['cache'] {
  let calls = 0;
  let cachedCalls = 0;
  let cachedTokens = 0;
  let hasCached = false;
  let inputTokens = 0;
  const roleFps = new Set<string>();
  const requestFps = new Set<string>();
  for (const log of workLogs) {
    for (const entry of log.usage) {
      calls += 1;
      inputTokens += entry.input;
      if (entry.cachedTokens !== undefined) {
        cachedTokens += entry.cachedTokens;
        cachedCalls += 1;
        hasCached = true;
      }
      if (entry.rolePrefixFingerprint !== undefined) roleFps.add(entry.rolePrefixFingerprint);
      if (entry.requestPrefixFingerprint !== undefined) {
        requestFps.add(entry.requestPrefixFingerprint);
      } else {
        requestFps.add(entry.prefixFingerprint);
      }
    }
  }
  if (calls === 0) return undefined;
  return {
    calls,
    ...(hasCached ? { cachedCalls, cachedTokens } : {}),
    ...(hasCached && inputTokens > 0
      ? { cacheHitRate: Math.min(1, cachedTokens / inputTokens) }
      : {}),
    rolePrefixFingerprints: [...roleFps].sort(),
    requestPrefixFingerprints: [...requestFps].sort(),
  };
}

function budgetFromSnapshot(snapshot: ReturnType<BudgetPort['snapshot']>): RunRecord['budget'] {
  const result: NonNullable<RunRecord['budget']> = {};
  if (snapshot.maxTokens !== undefined) result.maxTokens = snapshot.maxTokens;
  if (snapshot.maxToolRounds !== undefined) result.maxToolRounds = snapshot.maxToolRounds;
  if (snapshot.maxNodeExecutions !== undefined) result.maxNodeExecutions = snapshot.maxNodeExecutions;
  result.spentTokens = snapshot.spentTokens;
  result.toolRounds = snapshot.toolRounds;
  result.nodeExecutions = snapshot.nodeExecutions;
  return result;
}

export function finalizeRun(input: {
  readonly hostBundle: WorkflowHostBundle;
  readonly owner: SqliteConnectionOwner;
  readonly runDir: string;
  readonly runId: string;
  readonly sessionId?: string;
  readonly parentRunId?: string;
  readonly previousRunId?: string;
  readonly parentSpecHash?: string;
  readonly planRecordId?: string;
  readonly depth?: number;
  readonly interactionMode?: 'interactive' | 'non_interactive';
  readonly disableExec?: boolean;
  readonly spec: WorkflowSpec;
  readonly specHash: string;
  readonly kind: string;
  readonly specRevision?: string;
  readonly modelRef?: string;
  readonly startedAt: string;
  readonly specSnapshotRef?: RunRecord['specSnapshotRef'];
  readonly status: RunStatus;
  readonly state: Record<string, unknown>;
  readonly error?: { readonly code: string; readonly message: string; readonly retryable?: boolean };
  readonly interrupt?: { readonly nodeId: string; readonly value: unknown };
  readonly now: () => Date;
}): RunWorkflowResult {
  const validatedState = { ...input.state } as Record<string, unknown>;
  const sanitizedError =
    input.error !== undefined ? sanitizeRunError(input.error) : undefined;
  // Latched state.error may carry an error message from a node; redact it too.
  if (
    validatedState.error !== null &&
    typeof validatedState.error === 'object' &&
    !Array.isArray(validatedState.error) &&
    typeof (validatedState.error as { message?: unknown }).message === 'string'
  ) {
    const latched = validatedState.error as Record<string, unknown> & { message: string };
    validatedState.error = { ...latched, message: sanitizeErrorMessage(latched.message) };
  }
  const workLogs: WorkLogRecord[] = listIndexedWorkLogs(input.owner, input.runId)
    .map((row) => {
      try {
        return parseWorkLogRecord(JSON.parse(row.recordJson));
      } catch {
        return undefined;
      }
    })
    .filter((record): record is WorkLogRecord => record !== undefined);
  // Unified usage accounting: run.json usage/cache and final state.usage all
  // cover the whole run tree (own run + descendant runs/calls) across every
  // attempt (including abandoned retries) so sessions summing state.usage and
  // reports comparing run.json.usage/cache see identical call totals.
  const treeWorkLogs = [...workLogs, ...listDescendantWorkLogs(input.owner, input.runId)];
  const usage = usageFromWorkLogs(treeWorkLogs) ?? usageFromState(validatedState);
  if (usage !== undefined) {
    const byModel = byModelFromWorkLogs(treeWorkLogs);
    validatedState.usage = { ...usage, ...(byModel !== undefined ? { byModel } : {}) };
  }
  const cache = cacheFromWorkLogs(treeWorkLogs);
  const finalState: Record<string, unknown> = {
    ...validatedState,
    status: input.status,
    error:
      sanitizedError !== undefined
        ? sanitizedError
        : (validatedState.error ?? null),
  };
  const validated = finalState as WorkflowState;
  writeStateSnapshot(input.runDir, finalState, { specHash: input.specHash });
  const budget = budgetFromSnapshot(input.hostBundle.budget.snapshot());
  const finishedAt = input.now().toISOString();
  const record = createRunRecord({
    id: input.runId,
    kind: input.kind,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.parentRunId !== undefined ? { parentRunId: input.parentRunId } : {}),
    ...(input.previousRunId !== undefined ? { previousRunId: input.previousRunId } : {}),
    ...(input.parentSpecHash !== undefined ? { parentSpecHash: input.parentSpecHash } : {}),
    ...(input.planRecordId !== undefined ? { planRecordId: input.planRecordId } : {}),
    ...(input.depth !== undefined ? { depth: input.depth } : {}),
    ...(input.interactionMode !== undefined ? { interactionMode: input.interactionMode } : {}),
    ...(input.disableExec !== undefined ? { disableExec: input.disableExec } : {}),
    status: input.status,
    specId: input.spec.id,
    ...(input.specRevision !== undefined ? { specRevision: input.specRevision } : {}),
    specHash: input.specHash,
    ...(input.modelRef !== undefined ? { modelRef: input.modelRef } : {}),
    startedAt: input.startedAt,
    finishedAt,
    ...(usage !== undefined ? { usage } : {}),
    ...(cache !== undefined ? { cache } : {}),
    budget,
    ...(sanitizedError !== undefined ? { error: sanitizedError } : {}),
    ...(input.specSnapshotRef !== undefined ? { specSnapshotRef: input.specSnapshotRef } : {}),
  });
  writeRunRecord(input.runDir, record);
  indexRunRecord(input.owner, record);
  const eventType: WorkflowEventType =
    input.status === 'completed'
      ? 'run.completed'
      : input.status === 'cancelled'
        ? 'run.cancelled'
        : input.status === 'interrupted'
          ? 'run.interrupted'
          : 'run.failed';
  appendRunEvent(input.owner, {
    runDir: input.runDir,
    runId: input.runId,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    type: eventType,
    data: {
      status: input.status,
      ...(sanitizedError !== undefined ? { error: sanitizedError } : {}),
      ...(usage !== undefined ? { usage } : {}),
      ...(cache !== undefined ? { cache } : {}),
      budget,
    },
  });
  return {
    runId: input.runId,
    status: input.status,
    state: validated,
    ...(sanitizedError !== undefined
      ? {
          error: {
            ...sanitizedError,
            ...(input.hostBundle.getFirstError()?.category !== undefined
              ? { category: input.hostBundle.getFirstError()!.category }
              : {}),
          },
        }
      : {}),
    runDir: input.runDir,
    specHash: input.specHash,
    versions: input.hostBundle.versions.listVersions(),
    ...(input.interrupt !== undefined ? { interrupt: input.interrupt } : {}),
    workLogs,
  };
}
