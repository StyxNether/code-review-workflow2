import fs from 'node:fs';
import path from 'node:path';
import { isGraphInterrupt } from '@langchain/langgraph';
import { computeSpecHash, type compileWorkflow } from './compiler.js';
import { CrashSignalError, NodeExecutionError, classifyError } from './contracts.js';
import {
  RunControlError,
  sanitizeErrorMessage,
  type RunWorkflowResult,
  type WorkflowHostBundle,
} from './engine-shared.js';
import { serializeError } from './persistence.js';
import {
  RunRecordSchema,
  listIndexedWorkLogs,
  parseWorkLogRecord,
  readJsonFileSafe,
  type RunRecord,
  type WorkLogRecord,
} from './records.js';
import { parseWorkflowSpec, type WorkflowSpec } from './spec.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import { VersionStore, sha256Buffer } from './staging.js';
import { resolveTerminalStatus, type RunStatus } from './state.js';

export interface RunSnapshotForControl {
  readonly record: RunRecord;
  readonly spec: WorkflowSpec;
  readonly specHash: string;
  readonly runDir: string;
}

export function loadRunSnapshotForControl(
  runsRoot: string,
  runId: string,
  knownTemplates?: Readonly<Record<string, WorkflowSpec>>,
): RunSnapshotForControl {
  const runDir = path.join(runsRoot, runId);
  const recordRead = readJsonFileSafe<unknown>(path.join(runDir, 'run.json'));
  if (!recordRead.ok) {
    throw new RunControlError(
      recordRead.missing ? 'not_found' : 'invalid_state',
      recordRead.missing
        ? `run ${runId} 不存在`
        : `无法读取 run 记录：${recordRead.error ?? '损坏'}`,
    );
  }
  const parsedRecord = RunRecordSchema.safeParse(recordRead.data);
  if (!parsedRecord.success) {
    throw new RunControlError('invalid_state', `run ${runId} 的 run.json 记录损坏`);
  }
  const record = parsedRecord.data;
  const specRead = readJsonFileSafe<unknown>(path.join(runDir, 'spec.json'));
  if (!specRead.ok) {
    throw new RunControlError('invalid_state', `run ${runId} 无法读取 spec.json 快照`);
  }
  let spec: WorkflowSpec;
  try {
    spec = parseWorkflowSpec(
      specRead.data,
      knownTemplates !== undefined ? { knownTemplates } : {},
    );
  } catch (error) {
    throw new RunControlError(
      'invalid_state',
      `run ${runId} 的 spec.json 快照无效：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const specHash = computeSpecHash(spec);
  if (record.specHash !== specHash) {
    throw new RunControlError(
      'hash_mismatch',
      `run ${runId} 快照 specHash 不一致：记录 ${record.specHash}，重算 ${specHash}`,
    );
  }
  if (record.specSnapshotRef?.sha256 !== undefined) {
    const actual = sha256Buffer(fs.readFileSync(path.join(runDir, 'spec.json')));
    if (actual !== record.specSnapshotRef.sha256) {
      throw new RunControlError(
        'hash_mismatch',
        `run ${runId} 的 spec.json 快照哈希不一致：记录 ${record.specSnapshotRef.sha256}，实际 ${actual}`,
      );
    }
  }
  return { record, spec, specHash, runDir };
}

/** Verifies every indexed version's manifest and file hashes against disk. */
export function verifyRunArtifacts(input: {
  readonly owner: SqliteConnectionOwner;
  readonly runDir: string;
  readonly runId: string;
  readonly now: () => Date;
}): void {
  const store = new VersionStore({
    runDir: input.runDir,
    runId: input.runId,
    owner: input.owner,
    now: input.now,
  });
  try {
    store.syncVersionIndexFromDisk();
    for (const row of store.listVersions()) {
      const read = store.readVersion(row.versionName);
      if (read === undefined) {
        throw new Error(`版本 ${row.versionName} 目录缺失`);
      }
      if (read.manifest.fingerprint !== row.fingerprint) {
        throw new Error(
          `版本 ${row.versionName} 指纹不一致：索引 ${row.fingerprint}，磁盘 ${read.manifest.fingerprint}`,
        );
      }
    }
  } catch (error) {
    if (error instanceof RunControlError) throw error;
    throw new RunControlError(
      'hash_mismatch',
      `run ${input.runId} 产物哈希校验失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function collectWorkLogsForRun(
  owner: SqliteConnectionOwner,
  runId: string,
): WorkLogRecord[] {
  return listIndexedWorkLogs(owner, runId)
    .map((row) => {
      try {
        return parseWorkLogRecord(JSON.parse(row.recordJson));
      } catch {
        return undefined;
      }
    })
    .filter((record): record is WorkLogRecord => record !== undefined);
}

export function findInterrupt(snapshot: { readonly interrupts: ReadonlyArray<{ readonly nodeId: string; readonly value: unknown }> }):
  | { readonly nodeId: string; readonly value: unknown }
  | undefined {
  return snapshot.interrupts[0];
}

/**
 * Nested graphs let LangGraph's GraphInterrupt bubble instead of returning a
 * snapshot, so child runs translate it back into an interrupted result.
 */
export async function nestedGraphInterruptResult(
  compiled: ReturnType<typeof compileWorkflow>,
  runId: string,
): Promise<{ readonly finalState: Record<string, unknown>; readonly interrupt?: RunWorkflowResult['interrupt'] } | undefined> {
  try {
    const snapshot = await compiled.getState(runId);
    if (!snapshot.interrupted) return undefined;
    const found = findInterrupt(snapshot);
    return {
      finalState: snapshot.values as Record<string, unknown>,
      ...(found !== undefined ? { interrupt: found } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function evaluateCompiledRun(input: {
  readonly hostBundle: WorkflowHostBundle;
  readonly compiled: ReturnType<typeof compileWorkflow>;
  readonly runId: string;
  readonly spec: WorkflowSpec;
  readonly initialState: Record<string, unknown>;
  readonly invoke: () => Promise<Record<string, unknown>>;
  readonly externalAborted: boolean;
}): Promise<{
  readonly finalState: Record<string, unknown>;
  readonly status: RunStatus;
  readonly error?: RunWorkflowResult['error'];
  readonly interrupt?: RunWorkflowResult['interrupt'];
}> {
  let finalState: Record<string, unknown>;
  let status: RunStatus;
  let error: RunWorkflowResult['error'];
  let interrupt: RunWorkflowResult['interrupt'];
  try {
    const result = await input.invoke();
    const snapshot = await input.compiled.getState(input.runId);
    if (snapshot.interrupted) {
      finalState = snapshot.values as Record<string, unknown>;
      interrupt = findInterrupt(snapshot);
      status = 'interrupted';
    } else {
      finalState = result;
      const latched = input.hostBundle.getFirstError();
      if (latched !== undefined || input.hostBundle.isBudgetExhausted()) {
        const winner =
          latched ?? new NodeExecutionError('budget', 'budget_exhausted', '预算耗尽');
        const candidateStatuses: RunStatus[] = [];
        if (winner.category === 'budget' || input.hostBundle.isBudgetExhausted()) {
          candidateStatuses.push('budget_exhausted');
        }
        if (winner.category === 'cancelled') candidateStatuses.push('cancelled');
        if (
          winner.category === 'fatal' ||
          winner.category === 'denied' ||
          winner.category === 'contract' ||
          winner.category === 'retryable'
        ) {
          candidateStatuses.push('failed');
        }
        status = resolveTerminalStatus(candidateStatuses);
        const serialized = serializeError(winner);
        error = { ...serialized, message: sanitizeErrorMessage(serialized.message) };
      } else {
        status = 'completed';
      }
    }
  } catch (caught) {
    if (caught instanceof CrashSignalError || caught instanceof RunControlError) throw caught;
    if (isGraphInterrupt(caught)) {
      const nested = await nestedGraphInterruptResult(input.compiled, input.runId);
      if (nested === undefined) throw caught;
      finalState = nested.finalState;
      if (nested.interrupt !== undefined) interrupt = nested.interrupt;
      status = 'interrupted';
    } else {
    const nodeError = input.hostBundle.getFirstError() ?? classifyError(caught);
    const candidateStatuses: RunStatus[] = [];
    if (input.externalAborted) candidateStatuses.push('cancelled');
    if (nodeError.category === 'cancelled') candidateStatuses.push('cancelled');
    if (input.hostBundle.isBudgetExhausted() || nodeError.category === 'budget') {
      candidateStatuses.push('budget_exhausted');
    }
    if (
      nodeError.category === 'fatal' ||
      nodeError.category === 'denied' ||
      nodeError.category === 'contract' ||
      nodeError.category === 'retryable'
    ) {
      candidateStatuses.push('failed');
    }
    status = resolveTerminalStatus(candidateStatuses.length > 0 ? candidateStatuses : ['failed']);
    try {
      const snapshot = await input.compiled.getState(input.runId);
      finalState = snapshot.values as Record<string, unknown>;
    } catch {
      finalState = { ...input.initialState };
    }
    const serialized = serializeError(nodeError);
    error = {
      code: serialized.code || 'run_failed',
      message: sanitizeErrorMessage(serialized.message || '运行失败'),
      ...(serialized.retryable !== undefined ? { retryable: serialized.retryable } : {}),
    };
    }
  }
  return {
    finalState,
    status,
    ...(error !== undefined ? { error } : {}),
    ...(interrupt !== undefined ? { interrupt } : {}),
  };
}
