import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  parseWorkflowSpec,
  resolveStateDeclarations,
  type RoleSpec,
  type WorkflowSpec,
} from './spec.js';
import {
  compileWorkflow,
  computeSpecHash,
  type NodeExecutor,
} from './compiler.js';
import { createSqliteCheckpointer } from './checkpoint.js';
import { SqliteNodeContextStore, type NodeContextStore } from './context.js';
import {
  CrashSignalError,
  NodeExecutionError,
  classifyError,
} from './contracts.js';
import type { CoreRuntimePort, ToolDefinition } from './core-port.js';
import { getBuiltinTemplate } from './templates.js';
import {
  ApprovalService,
  AttemptService,
  DeletionApprovalService,
  RunLockConflictError,
  RunLockService,
  SharedBudgetLedger,
  StepJournalService,
  serializeError,
  type BudgetPort,
} from './persistence.js';
import {
  createNodeExecutors,
  type ChildRunRequest,
  type ChildRunResult,
  type MemoryNodeHooks,
  type NodeRuntimeHost,
  type RuntimeTestHooks,
  type UserApprovalProvider,
} from './runtime.js';
import {
  appendRunEvent,
  createRunRecord,
  generateRunId,
  indexRunRecord,
  listIndexedWorkLogs,
  parseWorkLogRecord,
  readJsonFileSafe,
  readStateSnapshotSafe,
  RunRecordSchema,
  writeJsonAtomic,
  writeRunRecord,
  writeStateSnapshot,
  type RunRecord,
  type WorkLogRecord,
} from './records.js';
import {
  StagingError,
  VersionStore,
  sha256Buffer,
  type SeededVersionSpec,
  type VersionRow,
} from './staging.js';
import {
  createInitialState,
  resolveTerminalStatus,
  type RunStatus,
  type WorkflowState,
} from './state.js';
import type { PlanApprovalPolicy } from './plans.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import type { WorkflowEventType } from './event-types.js';
import { createRoleMemoryHooks, type RoleMemoryService } from './memory.js';
import {
  getLatestApprovedSpecRevision,
  getSpecRevision,
} from './spec-patches.js';
import { validateCliRoundRounds } from './rounds.js';

/**
 * Workflow engine (Design §5.2/§5.3/§5.4): builds the runtime host, compiles
 * the Spec to a LangGraph StateGraph with checkpointer, runs nodes through the
 * NodeRuntime, persists run records/events/state/worklogs, and maps failures
 * to terminal statuses (cancelled > failed > budget_exhausted > interrupted).
 */

export type RunControlErrorCode =
  | 'conflict'
  | 'not_found'
  | 'invalid_state'
  | 'hash_mismatch'
  | 'invalid_version'
  | 'invalid_options';

/** Typed run-control failure (conflict/lock/hash/version) for continue/restart. */
export class RunControlError extends Error {
  readonly code: RunControlErrorCode;
  constructor(code: RunControlErrorCode, message: string) {
    super(message);
    this.name = 'RunControlError';
    this.code = code;
  }
}

export interface WorkflowHostOptions {
  readonly owner: SqliteConnectionOwner;
  readonly core: CoreRuntimePort;
  readonly runId: string;
  readonly runDir: string;
  readonly runsRoot: string;
  readonly spec: WorkflowSpec;
  readonly specHash: string;
  readonly sessionId?: string;
  readonly parentRunId?: string;
  readonly parentSpecHash?: string;
  readonly planRecordId?: string;
  readonly depth?: number;
  readonly budget?: BudgetPort;
  readonly interactionMode?: 'interactive' | 'non_interactive';
  readonly approvalProvider?: UserApprovalProvider;
  readonly planApprovalPolicy?: PlanApprovalPolicy;
  readonly autoApprovePlans?: boolean;
  readonly autoApproveApprovals?: boolean;
  readonly specPatchApprovalPolicy?: PlanApprovalPolicy;
  readonly autoApproveSpecPatches?: boolean;
  readonly memoryHooks?: MemoryNodeHooks;
  /** Role memory service; when provided and memoryHooks is absent, hooks are derived automatically. */
  readonly roleMemory?: RoleMemoryService;
  readonly toolOverrides?: Readonly<Record<string, NonNullable<ToolDefinition['execute']>>>;
  readonly disableExec?: boolean;
  readonly projectId?: string;
  readonly defaultModelRef?: string;
  /** Fallback thinking selector when neither node config nor role specifies one. */
  readonly defaultThinking?: string;
  /** Fallback permission mode for roles without explicit permissions. */
  readonly defaultPermissionMode?: 'ask' | 'auto' | 'full';
  /** Fallback compaction threshold for nodes without an explicit threshold. */
  readonly defaultCompactionThreshold?: number;
  /** Fallback run_command timeout when a tool call does not set timeoutMs. */
  readonly defaultCommandTimeoutMs?: number;
  readonly contextTokenBudget?: number;
  readonly signal?: AbortSignal;
  readonly testHooks?: RuntimeTestHooks;
  readonly resolveRole?: (roleId: string) => RoleSpec | undefined;
  readonly resolveTemplate?: (id: string) => WorkflowSpec | undefined;
  /** Registered templates snapshot (builtins + custom) used for spec-patch validation. */
  readonly knownTemplates?: Readonly<Record<string, WorkflowSpec>>;
  readonly executeChildRun?: (request: ChildRunRequest) => Promise<ChildRunResult>;
  readonly emitEvent?: (type: WorkflowEventType, data?: unknown) => void;
  readonly now?: () => Date;
}

export interface WorkflowHostBundle {
  readonly host: NodeRuntimeHost;
  readonly controller: AbortController;
  readonly contextStore: NodeContextStore;
  readonly versions: VersionStore;
  readonly attempts: AttemptService;
  readonly journal: StepJournalService;
  readonly approvals: ApprovalService;
  readonly deletionApprovals: DeletionApprovalService;
  readonly budget: BudgetPort;
  getFirstError(): NodeExecutionError | undefined;
  isBudgetExhausted(): boolean;
  dispose(): void;
}

const defaultApprovalProvider: UserApprovalProvider = () => ({
  decision: 'deny',
  reason: 'no_approval_provider',
  actor: 'system',
});

/**
 * Keeps an exclusive run lock fresh during long executions so a healthy run is
 * never mistaken for a stale (>30 min heartbeat) lock and preempted.
 */
function startLockHeartbeat(
  locks: RunLockService,
  runId: string,
  lockOwnerId: string,
): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    try {
      locks.renew(runId, lockOwnerId);
    } catch {
      // Renewal failures are surfaced when the lock is next needed/released.
    }
  }, 60_000);
  const handle = timer as { unref?: () => void };
  handle.unref?.();
  return timer;
}

export function createWorkflowHost(options: WorkflowHostOptions): WorkflowHostBundle {
  const now = options.now ?? (() => new Date());
  const contextStore = new SqliteNodeContextStore(options.owner);
  const versions = new VersionStore({
    runDir: options.runDir,
    runId: options.runId,
    owner: options.owner,
    now,
  });
  const attempts = new AttemptService(options.owner, now);
  const journal = new StepJournalService(options.owner, now);
  const approvals = new ApprovalService(options.owner, now);
  const deletionApprovals = new DeletionApprovalService(options.owner, now);
  const budget: BudgetPort =
    options.budget ??
    new SharedBudgetLedger(
      options.owner,
      options.runId,
      {
        ...(options.spec.limits.maxTotalTokens !== undefined
          ? { maxTokens: options.spec.limits.maxTotalTokens }
          : {}),
        ...(options.spec.limits.maxToolRounds !== undefined
          ? { maxToolRounds: options.spec.limits.maxToolRounds }
          : {}),
        ...(options.spec.limits.maxNodeExecutions !== undefined
          ? { maxNodeExecutions: options.spec.limits.maxNodeExecutions }
          : {}),
      },
      now,
    );
  const controller = new AbortController();
  const memoryHooks: MemoryNodeHooks | undefined =
    options.memoryHooks ??
    (options.roleMemory !== undefined ? createRoleMemoryHooks(options.roleMemory) : undefined);
  let firstError: NodeExecutionError | undefined;
  let budgetExhausted = false;
  const emitEvent =
    options.emitEvent ??
    ((type: WorkflowEventType, data?: unknown) => {
      appendRunEvent(options.owner, {
        runDir: options.runDir,
        runId: options.runId,
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        type,
        ...(data !== undefined ? { data } : {}),
      });
    });
  const signal =
    options.signal !== undefined
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
  const resolveRole =
    options.resolveRole ?? ((roleId: string) => options.spec.roles.find((role) => role.id === roleId));
  const resolveTemplate =
    options.resolveTemplate ?? ((id: string) => getBuiltinTemplate(id));
  const hostHolder: { current?: NodeRuntimeHost } = {};
  const inheritedChildRunOptions = (): Omit<ContinueWorkflowOptions, 'runId'> => {
    const current = hostHolder.current;
    return {
      owner: options.owner,
      core: options.core,
      runsRoot: options.runsRoot,
      ...(current?.interactionMode !== undefined
        ? { interactionMode: current.interactionMode }
        : options.interactionMode !== undefined
          ? { interactionMode: options.interactionMode }
          : {}),
      ...(current?.approvalProvider !== undefined ? { approvalProvider: current.approvalProvider } : {}),
      ...(current?.planApprovalPolicy !== undefined ? { planApprovalPolicy: current.planApprovalPolicy } : {}),
      ...(current?.autoApprovePlans !== undefined ? { autoApprovePlans: current.autoApprovePlans } : {}),
      ...(current?.autoApproveApprovals !== undefined
        ? { autoApproveApprovals: current.autoApproveApprovals }
        : {}),
      ...(current?.specPatchApprovalPolicy !== undefined
        ? { specPatchApprovalPolicy: current.specPatchApprovalPolicy }
        : {}),
      ...(current?.autoApproveSpecPatches !== undefined
        ? { autoApproveSpecPatches: current.autoApproveSpecPatches }
        : {}),
      ...(current?.memoryHooks !== undefined ? { memoryHooks: current.memoryHooks } : {}),
      ...(current?.toolOverrides !== undefined ? { toolOverrides: current.toolOverrides } : {}),
      ...(current?.disableExec !== undefined ? { disableExec: current.disableExec } : {}),
      ...(current?.projectId !== undefined ? { projectId: current.projectId } : {}),
      ...(current?.defaultModelRef !== undefined ? { defaultModelRef: current.defaultModelRef } : {}),
      ...(current?.defaultThinking !== undefined ? { defaultThinking: current.defaultThinking } : {}),
      ...(current?.defaultPermissionMode !== undefined
        ? { defaultPermissionMode: current.defaultPermissionMode }
        : {}),
      ...(current?.defaultCompactionThreshold !== undefined
        ? { defaultCompactionThreshold: current.defaultCompactionThreshold }
        : {}),
      ...(current?.defaultCommandTimeoutMs !== undefined
        ? { defaultCommandTimeoutMs: current.defaultCommandTimeoutMs }
        : {}),
      ...(options.contextTokenBudget !== undefined
        ? { contextTokenBudget: options.contextTokenBudget }
        : {}),
      ...(current?.resolveTemplate !== undefined ? { resolveTemplate: current.resolveTemplate } : {}),
      ...(current?.resolveRole !== undefined ? { resolveRole: current.resolveRole } : {}),
      ...(current?.knownTemplates !== undefined ? { knownTemplates: current.knownTemplates } : {}),
    };
  };
  const executeChildRun =
    options.executeChildRun ??
    (async (request: ChildRunRequest): Promise<ChildRunResult> => {
      const childRunId = request.runId ?? generateRunId(now());
      const childRunDir = path.join(options.runsRoot, childRunId);
      const existingRun = readJsonFileSafe<unknown>(path.join(childRunDir, 'run.json'));
      if (existingRun.ok) {
        const parsedExisting = RunRecordSchema.safeParse(existingRun.data);
        if (parsedExisting.success) {
          const record = parsedExisting.data;
          if (record.status === 'running' || record.status === 'interrupted') {
            // Crash recovery: finish the interrupted child attempt instead of
            // abandoning it or re-creating side effects in a fresh child run.
            const recovered = await continueWorkflow({
              ...inheritedChildRunOptions(),
              runId: childRunId,
              ...(request.input !== undefined ? { input: request.input } : {}),
              ...(request.signal !== undefined ? { signal: request.signal } : {}),
            });
            return {
              runId: recovered.runId,
              status: recovered.status,
              state: recovered.state as Record<string, unknown>,
              specHash: recovered.specHash,
              ...(recovered.error !== undefined
                ? {
                    error: {
                      code: recovered.error.code,
                      message: recovered.error.message,
                      ...(recovered.error.retryable !== undefined
                        ? { retryable: recovered.error.retryable }
                        : {}),
                    },
                  }
                : {}),
            };
          }
          const existingState = readJsonFileSafe<{ state?: Record<string, unknown> }>(
            path.join(childRunDir, 'state.json'),
          );
          return {
            runId: childRunId,
            status: record.status,
            state:
              existingState.ok && existingState.data !== null && typeof existingState.data === 'object' &&
              existingState.data.state !== undefined
                ? existingState.data.state
                : {},
            specHash: record.specHash,
            ...(record.error !== undefined
              ? {
                  error: {
                    code: record.error.code,
                    message: record.error.message,
                    ...(record.error.retryable !== undefined
                      ? { retryable: record.error.retryable }
                      : {}),
                  },
                }
              : {}),
          };
        }
      }
      const result = await runWorkflow({
        spec: request.spec,
        owner: options.owner,
        core: options.core,
        runsRoot: options.runsRoot,
        runId: childRunId,
        ...(request.input !== undefined ? { input: request.input } : {}),
        parentRunId: request.parentRunId,
        ...(request.provenance?.parentSpecHash !== undefined
          ? { parentSpecHash: request.provenance.parentSpecHash }
          : hostHolder.current?.specHash !== undefined
            ? { parentSpecHash: hostHolder.current!.specHash }
            : {}),
        ...(request.provenance?.planRecordId !== undefined
          ? { planRecordId: request.provenance.planRecordId }
          : {}),
        ...(request.provenance !== undefined ? { depth: request.depth } : { depth: request.depth }),
        kind: request.kind,
        budget: request.budget,
        ...(request.seedVersions !== undefined && request.seedVersions.length > 0
          ? { seedVersions: request.seedVersions }
          : {}),
        ...(hostHolder.current?.sessionId !== undefined
          ? { sessionId: hostHolder.current.sessionId }
          : {}),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
        ...(hostHolder.current?.interactionMode !== undefined
          ? { interactionMode: hostHolder.current!.interactionMode }
          : {}),
        ...(hostHolder.current?.approvalProvider !== undefined
          ? { approvalProvider: hostHolder.current!.approvalProvider }
          : {}),
        ...(hostHolder.current?.planApprovalPolicy !== undefined
          ? { planApprovalPolicy: hostHolder.current!.planApprovalPolicy }
          : {}),
        ...(hostHolder.current?.autoApprovePlans !== undefined
          ? { autoApprovePlans: hostHolder.current!.autoApprovePlans }
          : {}),
        ...(hostHolder.current?.autoApproveApprovals !== undefined
          ? { autoApproveApprovals: hostHolder.current!.autoApproveApprovals }
          : {}),
        ...(hostHolder.current?.specPatchApprovalPolicy !== undefined
          ? { specPatchApprovalPolicy: hostHolder.current!.specPatchApprovalPolicy }
          : {}),
        ...(hostHolder.current?.autoApproveSpecPatches !== undefined
          ? { autoApproveSpecPatches: hostHolder.current!.autoApproveSpecPatches }
          : {}),
        ...(memoryHooks !== undefined ? { memoryHooks } : {}),
        ...(options.contextTokenBudget !== undefined
          ? { contextTokenBudget: options.contextTokenBudget }
          : {}),
        ...(hostHolder.current?.toolOverrides !== undefined
          ? { toolOverrides: hostHolder.current!.toolOverrides }
          : {}),
        ...(hostHolder.current?.disableExec !== undefined
          ? { disableExec: hostHolder.current!.disableExec }
          : {}),
        ...(hostHolder.current?.projectId !== undefined
          ? { projectId: hostHolder.current!.projectId }
          : {}),
        ...(hostHolder.current?.defaultModelRef !== undefined
          ? { defaultModelRef: hostHolder.current!.defaultModelRef }
          : {}),
        ...(hostHolder.current?.defaultThinking !== undefined
          ? { defaultThinking: hostHolder.current!.defaultThinking }
          : {}),
        ...(hostHolder.current?.defaultPermissionMode !== undefined
          ? { defaultPermissionMode: hostHolder.current!.defaultPermissionMode }
          : {}),
        ...(hostHolder.current?.defaultCompactionThreshold !== undefined
          ? { defaultCompactionThreshold: hostHolder.current!.defaultCompactionThreshold }
          : {}),
        ...(hostHolder.current?.defaultCommandTimeoutMs !== undefined
          ? { defaultCommandTimeoutMs: hostHolder.current!.defaultCommandTimeoutMs }
          : {}),
        ...(hostHolder.current?.resolveTemplate !== undefined
          ? { resolveTemplate: hostHolder.current!.resolveTemplate }
          : {}),
        ...(hostHolder.current?.knownTemplates !== undefined
          ? { knownTemplates: hostHolder.current!.knownTemplates }
          : {}),
      });
      return {
        runId: result.runId,
        status: result.status,
        state: result.state as Record<string, unknown>,
        specHash: result.specHash,
        ...(result.error !== undefined
          ? {
              error: {
                code: result.error.code,
                message: result.error.message,
                ...(result.error.retryable !== undefined
                  ? { retryable: result.error.retryable }
                  : {}),
              },
            }
          : {}),
      };
    });
  const host: NodeRuntimeHost = {
    runId: options.runId,
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    runDir: options.runDir,
    runsRoot: options.runsRoot,
    spec: options.spec,
    specHash: options.specHash,
    depth: options.depth ?? 0,
    ...(options.parentRunId !== undefined ? { parentRunId: options.parentRunId } : {}),
    ...(options.parentSpecHash !== undefined ? { parentSpecHash: options.parentSpecHash } : {}),
    core: options.core,
    owner: options.owner,
    contextStore,
    versions,
    attempts,
    journal,
    approvals,
    deletionApprovals,
    budget,
    interactionMode: options.interactionMode ?? 'non_interactive',
    approvalProvider: options.approvalProvider ?? defaultApprovalProvider,
    planApprovalPolicy: options.planApprovalPolicy ?? 'explicit',
    ...(options.autoApprovePlans !== undefined ? { autoApprovePlans: options.autoApprovePlans } : {}),
    ...(options.autoApproveApprovals !== undefined
      ? { autoApproveApprovals: options.autoApproveApprovals }
      : {}),
    ...(options.specPatchApprovalPolicy !== undefined
      ? { specPatchApprovalPolicy: options.specPatchApprovalPolicy }
      : {}),
    ...(options.autoApproveSpecPatches !== undefined
      ? { autoApproveSpecPatches: options.autoApproveSpecPatches }
      : {}),
    ...(memoryHooks !== undefined ? { memoryHooks } : {}),
    ...(options.toolOverrides !== undefined ? { toolOverrides: options.toolOverrides } : {}),
    ...(options.disableExec !== undefined ? { disableExec: options.disableExec } : {}),
    ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
    ...(options.defaultModelRef !== undefined ? { defaultModelRef: options.defaultModelRef } : {}),
    ...(options.defaultThinking !== undefined ? { defaultThinking: options.defaultThinking } : {}),
    ...(options.defaultPermissionMode !== undefined
      ? { defaultPermissionMode: options.defaultPermissionMode }
      : {}),
    ...(options.defaultCompactionThreshold !== undefined
      ? { defaultCompactionThreshold: options.defaultCompactionThreshold }
      : {}),
    ...(options.defaultCommandTimeoutMs !== undefined
      ? { defaultCommandTimeoutMs: options.defaultCommandTimeoutMs }
      : {}),
    ...(options.contextTokenBudget !== undefined
      ? { contextTokenBudget: options.contextTokenBudget }
      : {}),
    ...(options.knownTemplates !== undefined ? { knownTemplates: options.knownTemplates } : {}),
    signal,
    ...(options.testHooks !== undefined ? { testHooks: options.testHooks } : {}),
    resolveRole,
    resolveTemplate,
    executeChildRun,
    emitEvent,
    onBudgetExhausted: (error) => {
      budgetExhausted = true;
      if (firstError === undefined) firstError = error;
      if (!controller.signal.aborted) controller.abort(error);
    },
    recordFatalError: (error) => {
      if (firstError === undefined) firstError = error;
      if (error.category === 'budget') budgetExhausted = true;
    },
  };
  hostHolder.current = host;
  return {
    host,
    controller,
    contextStore,
    versions,
    attempts,
    journal,
    approvals,
    deletionApprovals,
    budget,
    getFirstError: () => firstError,
    isBudgetExhausted: () => budgetExhausted,
    dispose: () => {
      if (!controller.signal.aborted) controller.abort();
    },
  };
}

export interface SeedFileVersion {
  readonly targetName: string;
  readonly files: readonly {
    readonly path: string;
    readonly content: Buffer | string;
  }[];
}

export interface RunWorkflowOptions extends Omit<WorkflowHostOptions, 'runId' | 'runDir' | 'spec' | 'specHash'> {
  readonly spec: WorkflowSpec | unknown;
  readonly runId?: string;
  readonly kind?: string;
  readonly specRevision?: string;
  readonly input?: Record<string, unknown>;
  readonly startedAt?: string;
  readonly lockOwnerId?: string;
  /** Versions seeded into the new run workspace (session/restart continuity). */
  readonly seedVersions?: readonly SeededVersionSpec[];
  /** Initial version built from in-memory files (CLI `-f` / session initial code). */
  readonly seedFiles?: readonly SeedFileVersion[];
}

export interface RunWorkflowResult {
  readonly runId: string;
  readonly status: RunStatus;
  readonly state: WorkflowState;
  readonly error?: { readonly code: string; readonly message: string; readonly retryable?: boolean; readonly category?: string };
  readonly runDir: string;
  readonly specHash: string;
  readonly versions: readonly VersionRow[];
  readonly interrupt?: { readonly nodeId: string; readonly value: unknown };
  readonly workLogs: readonly WorkLogRecord[];
}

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
  for (let depth = 0; depth < 8 && frontier.length > 0; depth += 1) {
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

function finalizeRun(input: {
  readonly hostBundle: WorkflowHostBundle;
  readonly owner: SqliteConnectionOwner;
  readonly runDir: string;
  readonly runId: string;
  readonly sessionId?: string;
  readonly parentRunId?: string;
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
      input.error !== undefined
        ? input.error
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
    ...(input.error !== undefined ? { error: input.error } : {}),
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
      ...(input.error !== undefined ? { error: input.error } : {}),
      ...(usage !== undefined ? { usage } : {}),
      ...(cache !== undefined ? { cache } : {}),
      budget,
    },
  });
  return {
    runId: input.runId,
    status: input.status,
    state: validated,
    ...(input.error !== undefined
      ? {
          error: {
            ...input.error,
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

function findInterrupt(snapshot: { readonly interrupts: ReadonlyArray<{ readonly nodeId: string; readonly value: unknown }> }):
  | { readonly nodeId: string; readonly value: unknown }
  | undefined {
  return snapshot.interrupts[0];
}

/**
 * Runs a workflow end to end: writes the Spec snapshot/run record, compiles
 * with the SQLite checkpointer, runs nodes via NodeRuntime, and persists
 * state/events/worklogs. Returns the terminal status and final state.
 */
export async function runWorkflow(options: RunWorkflowOptions): Promise<RunWorkflowResult> {
  const now = options.now ?? (() => new Date());
  const spec = parseWorkflowSpec(
    options.spec,
    options.knownTemplates !== undefined ? { knownTemplates: options.knownTemplates } : {},
  );
  const specHash = computeSpecHash(spec);
  if (options.specRevision !== undefined) {
    const revision = getSpecRevision(options.owner, options.specRevision);
    if (revision === undefined) {
      throw new RunControlError('not_found', `Spec 修订不存在：${options.specRevision}`);
    }
    if (revision.status !== 'approved') {
      throw new RunControlError(
        'conflict',
        `Spec 修订 ${options.specRevision} 状态为 ${revision.status}，只能使用 approved 修订`,
      );
    }
    if (revision.specHash !== specHash) {
      throw new RunControlError(
        'hash_mismatch',
        `Spec 修订 ${options.specRevision} 的 specHash 与提供的 Spec 不一致`,
      );
    }
  }
  const input = options.input ?? {};
  // Early input validation before creating run records.
  createInitialState(spec, input);
  const runsRoot = path.resolve(options.runsRoot);
  const runId = options.runId ?? generateRunId(now());
  const runDir = path.join(runsRoot, runId);
  if (fs.existsSync(path.join(runDir, 'run.json'))) {
    throw new Error(`run ${runId} 已存在（${path.join(runDir, 'run.json')}），请使用新的 runId 或 resumeWorkflow`);
  }
  const runDirExisted = fs.existsSync(runDir);
  fs.mkdirSync(runDir, { recursive: true });
  if (
    (options.seedVersions !== undefined && options.seedVersions.length > 0) ||
    (options.seedFiles !== undefined && options.seedFiles.length > 0)
  ) {
    const seedStore = new VersionStore({ runDir, runId, owner: options.owner, now });
    const seededNames: string[] = [];
    try {
      for (const seed of options.seedVersions ?? []) {
        seedStore.seedVersionFromDir(seed);
        seededNames.push(seed.targetName);
      }
      for (const seed of options.seedFiles ?? []) {
        seedStore.seedVersionFromEntries({
          targetName: seed.targetName,
          entries: seed.files.map((file) => ({
            path: file.path,
            content: typeof file.content === 'string' ? Buffer.from(file.content, 'utf8') : file.content,
          })),
          idempotencyKey: `seed-files|${seed.targetName}|${seed.files.map((file) => file.path).join(',')}`,
        });
        seededNames.push(seed.targetName);
      }
    } catch (error) {
      for (const versionName of new Set(seededNames)) {
        try {
          options.owner
            .prepare('DELETE FROM code_versions WHERE run_id = ? AND version_name = ?')
            .run(runId, versionName);
        } catch {
          // Best-effort cleanup of partial seed index rows.
        }
      }
      if (!runDirExisted) {
        try {
          fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 });
        } catch {
          // Best-effort cleanup of the partially seeded run directory.
        }
      }
      const stageCode = error instanceof StagingError ? error.code : undefined;
      const controlCode =
        stageCode === 'version_conflict'
          ? 'conflict'
          : stageCode === 'limit_exceeded' ||
              stageCode === 'path_invalid' ||
              stageCode === 'binary_file' ||
              stageCode === 'manifest_invalid'
            ? 'invalid_options'
            : 'hash_mismatch';
      throw new RunControlError(
        controlCode,
        `种子版本校验失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const specPath = path.join(runDir, 'spec.json');
  writeJsonAtomic(specPath, spec);
  const specSnapshotRef: RunRecord['specSnapshotRef'] = {
    kind: 'file',
    ref: 'spec.json',
    sha256: sha256Buffer(fs.readFileSync(specPath)),
  };
  const startedAt = options.startedAt ?? now().toISOString();
  const kind = options.kind ?? 'run';
  const lockOwnerId =
    options.lockOwnerId ?? `engine-${process.pid}-${randomBytes(4).toString('hex')}`;
  const locks = new RunLockService(options.owner, now);
  locks.acquire(runId, lockOwnerId);
  const lockHeartbeat = startLockHeartbeat(locks, runId, lockOwnerId);
  try {
    const initialRecord = createRunRecord({
      id: runId,
      kind,
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      ...(options.parentRunId !== undefined ? { parentRunId: options.parentRunId } : {}),
      ...(options.parentSpecHash !== undefined ? { parentSpecHash: options.parentSpecHash } : {}),
      ...(options.planRecordId !== undefined ? { planRecordId: options.planRecordId } : {}),
      ...(options.depth !== undefined ? { depth: options.depth } : {}),
      ...(options.interactionMode !== undefined ? { interactionMode: options.interactionMode } : {}),
      ...(options.disableExec !== undefined ? { disableExec: options.disableExec } : {}),
      status: 'running',
      specId: spec.id,
      ...(options.specRevision !== undefined ? { specRevision: options.specRevision } : {}),
      specHash,
      ...(options.defaultModelRef !== undefined ? { modelRef: options.defaultModelRef } : {}),
      startedAt,
      specSnapshotRef,
    });
    writeRunRecord(runDir, initialRecord);
    indexRunRecord(options.owner, initialRecord);
    appendRunEvent(options.owner, {
      runDir,
      runId,
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      type: 'run.started',
      data: { specId: spec.id, specHash, kind },
    });
    const hostBundle = createWorkflowHost({
      ...options,
      spec,
      specHash,
      runId,
      runDir,
      runsRoot,
      now,
    });
    const compiled = compileWorkflow(spec, {
      checkpointer: createSqliteCheckpointer(options.owner),
      executors: createNodeExecutors(hostBundle.host) as unknown as Record<string, NodeExecutor>,
      ...(options.knownTemplates !== undefined ? { knownTemplates: options.knownTemplates } : {}),
    });
    let finalState: Record<string, unknown>;
    let status: RunStatus;
    let error: RunWorkflowResult['error'];
    let interrupt: RunWorkflowResult['interrupt'];
    try {
      const result = await compiled.invoke(input, {
        threadId: runId,
        signal: hostBundle.host.signal,
      });
      const snapshot = await compiled.getState(runId);
      if (snapshot.interrupted) {
        finalState = snapshot.values as Record<string, unknown>;
        const found = findInterrupt(snapshot);
        interrupt = found;
        status = 'interrupted';
      } else {
        finalState = result as Record<string, unknown>;
        const latched = hostBundle.getFirstError();
        if (latched !== undefined || hostBundle.isBudgetExhausted()) {
          const winner =
            latched ??
            new NodeExecutionError('budget', 'budget_exhausted', '预算耗尽');
          const candidateStatuses: RunStatus[] = [];
          if (winner.category === 'budget' || hostBundle.isBudgetExhausted()) {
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
          error = serializeError(winner);
        } else {
          status = 'completed';
        }
      }
    } catch (caught) {
      if (caught instanceof CrashSignalError) throw caught;
      const externalAbort = options.signal?.aborted === true;
      const nodeError = hostBundle.getFirstError() ?? classifyError(caught);
      const candidateStatuses: RunStatus[] = [];
      if (externalAbort) candidateStatuses.push('cancelled');
      if (nodeError.category === 'cancelled') candidateStatuses.push('cancelled');
      if (hostBundle.isBudgetExhausted() || nodeError.category === 'budget') {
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
      let snapshotState: Record<string, unknown>;
      try {
        const snapshot = await compiled.getState(runId);
        snapshotState = snapshot.values as Record<string, unknown>;
      } catch {
        snapshotState = createInitialState(spec, input) as Record<string, unknown>;
      }
      finalState = snapshotState;
      const serialized = serializeError(nodeError);
      error = {
        code: serialized.code || 'run_failed',
        message: serialized.message || '运行失败',
        ...(serialized.retryable !== undefined ? { retryable: serialized.retryable } : {}),
      };
    }
    hostBundle.dispose();
    const result = finalizeRun({
      hostBundle,
      owner: options.owner,
      runDir,
      runId,
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      ...(options.parentRunId !== undefined ? { parentRunId: options.parentRunId } : {}),
      ...(options.parentSpecHash !== undefined ? { parentSpecHash: options.parentSpecHash } : {}),
      ...(options.planRecordId !== undefined ? { planRecordId: options.planRecordId } : {}),
      ...(options.depth !== undefined ? { depth: options.depth } : {}),
      ...(options.interactionMode !== undefined ? { interactionMode: options.interactionMode } : {}),
      ...(options.disableExec !== undefined ? { disableExec: options.disableExec } : {}),
      spec,
      specHash,
      kind,
      ...(options.specRevision !== undefined ? { specRevision: options.specRevision } : {}),
      ...(options.defaultModelRef !== undefined ? { modelRef: options.defaultModelRef } : {}),
      startedAt,
      specSnapshotRef,
      status,
      state: finalState,
      ...(error !== undefined ? { error } : {}),
      ...(interrupt !== undefined ? { interrupt } : {}),
      now,
    });
    return result;
  } finally {
    clearInterval(lockHeartbeat);
    locks.release(runId, lockOwnerId);
  }
}

export interface ResumeWorkflowOptions extends Omit<RunWorkflowOptions, 'spec' | 'runId' | 'input'> {
  readonly runId: string;
  readonly resumeValue: 'approve' | 'deny' | { readonly decision: 'approve' | 'deny'; readonly reason?: string };
}

/**
 * Resumes an interrupted workflow run (e.g. human_approval interrupt) on the
 * same checkpoint thread, reusing the persisted Spec snapshot and run record.
 */
export async function resumeWorkflow(options: ResumeWorkflowOptions): Promise<RunWorkflowResult> {
  const now = options.now ?? (() => new Date());
  const runsRoot = path.resolve(options.runsRoot);
  const runDir = path.join(runsRoot, options.runId);
  const recordRead = readJsonFileSafe<unknown>(path.join(runDir, 'run.json'));
  if (!recordRead.ok) {
    throw new Error(`无法读取 run 记录：${recordRead.missing ? '缺失' : recordRead.error ?? '损坏'}`);
  }
  const parsedRecord = RunRecordSchema.safeParse(recordRead.data);
  if (!parsedRecord.success) throw new Error('run.json 记录损坏');
  const record = parsedRecord.data;
  const specRead = readJsonFileSafe<unknown>(path.join(runDir, 'spec.json'));
  if (!specRead.ok) throw new Error('无法读取 spec.json 快照');
  const spec = parseWorkflowSpec(
    specRead.data,
    options.knownTemplates !== undefined ? { knownTemplates: options.knownTemplates } : {},
  );
  const specHash = computeSpecHash(spec);
  if (record.specHash !== specHash) {
    throw new Error(`run 快照 specHash 不一致：记录 ${record.specHash}，重算 ${specHash}`);
  }
  if (record.status !== 'interrupted') {
    throw new Error(`run ${options.runId} 状态为 ${record.status}，只有 interrupted 的 run 才能 resume`);
  }
  if (options.resumeValue === undefined) {
    throw new Error('resumeWorkflow 需要显式 resumeValue（不允许默认批准）');
  }
  const versionStore = new VersionStore({ runDir, runId: options.runId, owner: options.owner });
  try {
    versionStore.syncVersionIndexFromDisk();
    for (const versionRow of versionStore.listVersions()) {
      if (versionRow.versionNo !== null) versionStore.readVersion(versionRow.versionName);
    }
  } catch (error) {
    throw new Error(
      `续跑前产物哈希校验失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const locks = new RunLockService(options.owner, now);
  const lockOwnerId =
    options.lockOwnerId ?? `resume-${process.pid}-${randomBytes(4).toString('hex')}`;
  locks.acquire(options.runId, lockOwnerId);
  const lockHeartbeat = startLockHeartbeat(locks, options.runId, lockOwnerId);
  const effectiveDisableExec = options.disableExec ?? record.disableExec ?? false;
  try {
    appendRunEvent(options.owner, {
      runDir,
      runId: options.runId,
      ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
      type: 'run.continued',
      data: { specHash },
    });
    const hostBundle = createWorkflowHost({
      ...options,
      disableExec: effectiveDisableExec,
      spec,
      specHash,
      runId: options.runId,
      runDir,
      runsRoot,
      ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
      ...(record.parentRunId !== undefined ? { parentRunId: record.parentRunId } : {}),
      ...(record.parentSpecHash !== undefined ? { parentSpecHash: record.parentSpecHash } : {}),
      ...(record.planRecordId !== undefined ? { planRecordId: record.planRecordId } : {}),
      ...(record.depth !== undefined ? { depth: record.depth } : {}),
      interactionMode:
        options.interactionMode === 'non_interactive'
          ? 'non_interactive'
          : record.interactionMode ?? options.interactionMode ?? 'non_interactive',
      now,
    });
    const compiled = compileWorkflow(spec, {
      checkpointer: createSqliteCheckpointer(options.owner),
      executors: createNodeExecutors(hostBundle.host) as unknown as Record<string, NodeExecutor>,
      ...(options.knownTemplates !== undefined ? { knownTemplates: options.knownTemplates } : {}),
    });
    let finalState: Record<string, unknown>;
    let status: RunStatus;
    let error: RunWorkflowResult['error'];
    let interrupt: RunWorkflowResult['interrupt'];
    try {
      const result = await compiled.resume(options.runId, options.resumeValue!, {
        signal: hostBundle.host.signal,
      });
      const snapshot = await compiled.getState(options.runId);
      if (snapshot.interrupted) {
        finalState = snapshot.values as Record<string, unknown>;
        interrupt = findInterrupt(snapshot);
        status = 'interrupted';
      } else {
        finalState = result as Record<string, unknown>;
        const latched = hostBundle.getFirstError();
        if (latched !== undefined || hostBundle.isBudgetExhausted()) {
          const winner =
            latched ?? new NodeExecutionError('budget', 'budget_exhausted', '预算耗尽');
          const candidateStatuses: RunStatus[] = [];
          if (winner.category === 'budget' || hostBundle.isBudgetExhausted()) {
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
          error = serializeError(winner);
        } else {
          status = 'completed';
        }
      }
    } catch (caught) {
      if (caught instanceof CrashSignalError) throw caught;
      const nodeError = hostBundle.getFirstError() ?? classifyError(caught);
      const candidateStatuses: RunStatus[] = [];
      if (options.signal?.aborted === true) candidateStatuses.push('cancelled');
      if (nodeError.category === 'cancelled') candidateStatuses.push('cancelled');
      if (hostBundle.isBudgetExhausted() || nodeError.category === 'budget') {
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
        const snapshot = await compiled.getState(options.runId);
        finalState = snapshot.values as Record<string, unknown>;
      } catch {
        finalState = {};
      }
      const serialized = serializeError(nodeError);
      error = {
        code: serialized.code || 'run_failed',
        message: serialized.message || '运行失败',
        ...(serialized.retryable !== undefined ? { retryable: serialized.retryable } : {}),
      };
    }
    hostBundle.dispose();
    return finalizeRun({
      hostBundle,
      owner: options.owner,
      runDir,
      runId: options.runId,
      ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
      ...(record.parentRunId !== undefined ? { parentRunId: record.parentRunId } : {}),
      ...(record.parentSpecHash !== undefined ? { parentSpecHash: record.parentSpecHash } : {}),
      ...(record.planRecordId !== undefined ? { planRecordId: record.planRecordId } : {}),
      ...(record.depth !== undefined ? { depth: record.depth } : {}),
      ...(record.interactionMode !== undefined
        ? { interactionMode: record.interactionMode }
        : options.interactionMode !== undefined
          ? { interactionMode: options.interactionMode }
          : {}),
      disableExec: effectiveDisableExec,
      spec,
      specHash,
      kind: record.kind,
      ...(record.specRevision !== undefined ? { specRevision: record.specRevision } : {}),
      ...(record.modelRef !== undefined ? { modelRef: record.modelRef } : {}),
      startedAt: record.startedAt,
      ...(record.specSnapshotRef !== undefined ? { specSnapshotRef: record.specSnapshotRef } : {}),
      status,
      state: finalState,
      ...(error !== undefined ? { error } : {}),
      ...(interrupt !== undefined ? { interrupt } : {}),
      now,
    });
  } finally {
    clearInterval(lockHeartbeat);
    locks.release(options.runId, lockOwnerId);
  }
}

// ---------------------------------------------------------------------------
// Run continuation, artifact verification and restart-from-version (M4)
// ---------------------------------------------------------------------------

interface RunSnapshotForControl {
  readonly record: RunRecord;
  readonly spec: WorkflowSpec;
  readonly specHash: string;
  readonly runDir: string;
}

function loadRunSnapshotForControl(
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
function verifyRunArtifacts(input: {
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

function collectWorkLogsForRun(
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

async function evaluateCompiledRun(input: {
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
        error = serializeError(winner);
      } else {
        status = 'completed';
      }
    }
  } catch (caught) {
    if (caught instanceof CrashSignalError || caught instanceof RunControlError) throw caught;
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
      message: serialized.message || '运行失败',
      ...(serialized.retryable !== undefined ? { retryable: serialized.retryable } : {}),
    };
  }
  return {
    finalState,
    status,
    ...(error !== undefined ? { error } : {}),
    ...(interrupt !== undefined ? { interrupt } : {}),
  };
}

export interface ContinueWorkflowOptions
  extends Omit<RunWorkflowOptions, 'spec' | 'runId' | 'input' | 'seedVersions'> {
  readonly runId: string;
  /** Optional fallback initial input when the run crashed before any checkpoint. */
  readonly input?: Record<string, unknown>;
  readonly lockOwnerId?: string;
}

export interface ContinueWorkflowResult extends RunWorkflowResult {
  readonly resumed: boolean;
  readonly interrupted: boolean;
}

/**
 * Continues an interrupted or crashed run on the same thread (Design §5.5):
 * acquires the exclusive run lock, verifies checkpoint/step journal and
 * artifact hashes, and resumes without repeating completed side effects or
 * messages. Pending approvals stay pending (the run remains interrupted with
 * resumed=false); use `resumeWorkflow` with an explicit approval decision to
 * resolve them.
 */
export async function continueWorkflow(
  options: ContinueWorkflowOptions,
): Promise<ContinueWorkflowResult> {
  const now = options.now ?? (() => new Date());
  const runsRoot = path.resolve(options.runsRoot);
  const { record, spec, specHash, runDir } = loadRunSnapshotForControl(
    runsRoot,
    options.runId,
    options.knownTemplates,
  );
  if (record.status !== 'interrupted' && record.status !== 'running') {
    throw new RunControlError(
      'conflict',
      `run ${options.runId} 状态为 ${record.status}，只有 interrupted 或可恢复的 running 才能 continue`,
    );
  }
  verifyRunArtifacts({ owner: options.owner, runDir, runId: options.runId, now });
  const locks = new RunLockService(options.owner, now);
  const lockOwnerId =
    options.lockOwnerId ?? `continue-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    locks.acquire(options.runId, lockOwnerId);
  } catch (error) {
    if (error instanceof RunLockConflictError) {
      throw new RunControlError('conflict', error.message);
    }
    throw error;
  }
  const lockHeartbeat = startLockHeartbeat(locks, options.runId, lockOwnerId);
  const effectiveDisableExec = options.disableExec ?? record.disableExec ?? false;
  try {
    const effectiveInteractionMode =
      options.interactionMode === 'non_interactive'
        ? 'non_interactive'
        : record.interactionMode ?? options.interactionMode ?? 'non_interactive';
    const hostBundle = createWorkflowHost({
      ...options,
      disableExec: effectiveDisableExec,
      spec,
      specHash,
      runId: options.runId,
      runDir,
      runsRoot,
      ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
      ...(record.parentRunId !== undefined ? { parentRunId: record.parentRunId } : {}),
      ...(record.parentSpecHash !== undefined ? { parentSpecHash: record.parentSpecHash } : {}),
      ...(record.planRecordId !== undefined ? { planRecordId: record.planRecordId } : {}),
      ...(record.depth !== undefined ? { depth: record.depth } : {}),
      interactionMode: effectiveInteractionMode,
      now,
    });
    const compiled = compileWorkflow(spec, {
      checkpointer: createSqliteCheckpointer(options.owner),
      executors: createNodeExecutors(hostBundle.host) as unknown as Record<string, NodeExecutor>,
      ...(options.knownTemplates !== undefined ? { knownTemplates: options.knownTemplates } : {}),
    });
    const snapshot = await compiled.getState(options.runId);
    if (snapshot.interrupted) {
      const found = findInterrupt(snapshot);
      appendRunEvent(options.owner, {
        runDir,
        runId: options.runId,
        ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
        type: 'run.continued',
        data: {
          specHash,
          resumed: false,
          pendingApproval: true,
          ...(found !== undefined ? { nodeId: found.nodeId } : {}),
        },
      });
      if (record.status === 'interrupted') {
        hostBundle.dispose();
        const workLogs = collectWorkLogsForRun(options.owner, options.runId);
        return {
          runId: options.runId,
          status: 'interrupted',
          state: snapshot.values as WorkflowState,
          runDir,
          specHash,
          versions: hostBundle.versions.listVersions(),
          ...(found !== undefined ? { interrupt: found } : {}),
          workLogs,
          resumed: false,
          interrupted: true,
        };
      }
      // A crashed `running` run whose interruption checkpoint was persisted
      // must be finalized to `interrupted` (never left stale as running).
      const finalized = finalizeRun({
        hostBundle,
        owner: options.owner,
        runDir,
        runId: options.runId,
        ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
        ...(record.parentRunId !== undefined ? { parentRunId: record.parentRunId } : {}),
        ...(record.parentSpecHash !== undefined ? { parentSpecHash: record.parentSpecHash } : {}),
        ...(record.planRecordId !== undefined ? { planRecordId: record.planRecordId } : {}),
        ...(record.depth !== undefined ? { depth: record.depth } : {}),
        interactionMode: effectiveInteractionMode,
        disableExec: effectiveDisableExec,
        spec,
        specHash,
        kind: record.kind,
        ...(record.specRevision !== undefined ? { specRevision: record.specRevision } : {}),
        ...(record.modelRef !== undefined ? { modelRef: record.modelRef } : {}),
        startedAt: record.startedAt,
        ...(record.specSnapshotRef !== undefined ? { specSnapshotRef: record.specSnapshotRef } : {}),
        status: 'interrupted',
        state: snapshot.values as Record<string, unknown>,
        ...(found !== undefined ? { interrupt: found } : {}),
        now,
      });
      hostBundle.dispose();
      return { ...finalized, resumed: false, interrupted: true };
    }
    const hasCheckpointState = Object.keys(snapshot.values).length > 0;
    if (!hasCheckpointState && options.input === undefined) {
      hostBundle.dispose();
      throw new RunControlError('invalid_state', `run ${options.runId} 缺少可续跑的检查点状态`);
    }
    appendRunEvent(options.owner, {
      runDir,
      runId: options.runId,
      ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
      type: 'run.continued',
      data: { specHash, resumed: true },
    });
    const outcome = await evaluateCompiledRun({
      hostBundle,
      compiled,
      runId: options.runId,
      spec,
      initialState: hasCheckpointState
        ? (snapshot.values as Record<string, unknown>)
        : (options.input ?? {}),
      invoke: () => {
        if (hasCheckpointState) {
          return compiled.continue(options.runId, { signal: hostBundle.host.signal });
        }
        return compiled.invoke(options.input ?? {}, {
          threadId: options.runId,
          signal: hostBundle.host.signal,
        });
      },
      externalAborted: options.signal?.aborted === true,
    });
    hostBundle.dispose();
    const final = finalizeRun({
      hostBundle,
      owner: options.owner,
      runDir,
      runId: options.runId,
      ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
      ...(record.parentRunId !== undefined ? { parentRunId: record.parentRunId } : {}),
      ...(record.parentSpecHash !== undefined ? { parentSpecHash: record.parentSpecHash } : {}),
      ...(record.planRecordId !== undefined ? { planRecordId: record.planRecordId } : {}),
      ...(record.depth !== undefined ? { depth: record.depth } : {}),
      interactionMode: effectiveInteractionMode,
      disableExec: effectiveDisableExec,
      spec,
      specHash,
      kind: record.kind,
      ...(record.specRevision !== undefined ? { specRevision: record.specRevision } : {}),
      ...(record.modelRef !== undefined ? { modelRef: record.modelRef } : {}),
      startedAt: record.startedAt,
      ...(record.specSnapshotRef !== undefined ? { specSnapshotRef: record.specSnapshotRef } : {}),
      status: outcome.status,
      state: outcome.finalState,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      ...(outcome.interrupt !== undefined ? { interrupt: outcome.interrupt } : {}),
      now,
    });
    return {
      ...final,
      resumed: true,
      interrupted: outcome.status === 'interrupted',
    };
  } finally {
    clearInterval(lockHeartbeat);
    locks.release(options.runId, lockOwnerId);
  }
}

export interface RunVersionLocation {
  readonly runId: string;
  readonly runDir: string;
  readonly versionName: string;
  readonly versionNo: number | null;
  readonly fingerprint: string;
  readonly createdAt: string;
}

function collectRunTreeIds(owner: SqliteConnectionOwner, rootRunId: string): string[] {
  const visited = new Set<string>([rootRunId]);
  const ordered: string[] = [rootRunId];
  let frontier = [rootRunId];
  for (let depth = 0; depth < 8 && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const parentId of frontier) {
      const rows = owner
        .prepare('SELECT id FROM runs WHERE parent_run_id = ? ORDER BY id ASC')
        .all(parentId) as Array<{ id: string }>;
      for (const row of rows) {
        if (visited.has(row.id)) continue;
        visited.add(row.id);
        ordered.push(row.id);
        next.push(row.id);
      }
    }
    frontier = next;
  }
  return ordered;
}

/** Lists every code version across a run and its descendant child runs. */
export function listVersionLocationsForRunTree(
  owner: SqliteConnectionOwner,
  runsRoot: string,
  rootRunId: string,
): RunVersionLocation[] {
  const locations: RunVersionLocation[] = [];
  for (const runId of collectRunTreeIds(owner, rootRunId)) {
    const rows = owner
      .prepare(
        `SELECT version_name, version_no, fingerprint, created_at FROM code_versions
         WHERE run_id = ? ORDER BY COALESCE(version_no, 0) ASC, version_name ASC`,
      )
      .all(runId) as Array<{
      version_name: string;
      version_no: number | null;
      fingerprint: string;
      created_at: string;
    }>;
    for (const row of rows) {
      locations.push({
        runId,
        runDir: path.join(path.resolve(runsRoot), runId),
        versionName: row.version_name,
        versionNo: row.version_no,
        fingerprint: row.fingerprint,
        createdAt: row.created_at,
      });
    }
  }
  return locations;
}

/** Returns the latest numeric `code_vN` version location across a run tree. */
export function findLatestVersionLocation(
  owner: SqliteConnectionOwner,
  runsRoot: string,
  rootRunId: string,
): RunVersionLocation | undefined {
  const numeric = listVersionLocationsForRunTree(owner, runsRoot, rootRunId).filter(
    (location) => location.versionNo !== null,
  );
  numeric.sort((left, right) => {
    const diff = (right.versionNo ?? 0) - (left.versionNo ?? 0);
    if (diff !== 0) return diff;
    return left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : 0;
  });
  return numeric[0];
}

function normalizeFromVersionRequest(
  raw: unknown,
  locations: readonly RunVersionLocation[],
  parentRunId: string,
): RunVersionLocation | undefined {
  if (raw === undefined) {
    const numeric = locations.filter((location) => location.versionNo !== null);
    numeric.sort((left, right) => {
      const diff = (right.versionNo ?? 0) - (left.versionNo ?? 0);
      if (diff !== 0) return diff;
      return left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : 0;
    });
    return numeric[0];
  }
  let text: string;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) {
    text = `code_v${raw}`;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) text = `code_v${trimmed}`;
    else if (/^v\d+$/.test(trimmed)) text = `code_${trimmed}`;
    else if (/^code_v\d+$/.test(trimmed)) text = trimmed;
    else {
      throw new RunControlError(
        'invalid_version',
        `无效的 fromVersion：${JSON.stringify(raw)}（期望 code_vN / vN / N）`,
      );
    }
  } else {
    throw new RunControlError(
      'invalid_version',
      `无效的 fromVersion：${JSON.stringify(raw)}（期望 code_vN / vN / N）`,
    );
  }
  const location = locations.find((candidate) => candidate.versionName === text);
  if (location === undefined) {
    throw new RunControlError(
      'invalid_version',
      `run ${parentRunId} 中不存在版本 ${JSON.stringify(text)}`,
    );
  }
  return location;
}

export interface RestartFromVersionOptions
  extends Omit<
    RunWorkflowOptions,
    'spec' | 'runId' | 'input' | 'parentRunId' | 'parentSpecHash' | 'seedVersions' | 'sessionId'
  > {
  /** Parent run to restart from (new run id is generated or passed as newRunId). */
  readonly parentRunId: string;
  readonly fromVersion?: string | number;
  readonly newRunId?: string;
  readonly maxIterations?: number;
  readonly roundsMode?: 'up-to' | 'exact';
  readonly severeOnly?: boolean;
  readonly parallelReview?: boolean;
  /** Use an approved Spec revision (or the latest approved one) for the new run. */
  readonly revisionId?: string;
  readonly latestRevision?: boolean;
  readonly input?: Record<string, unknown>;
  /** Apply CLI/settings overrides to the restarted Spec (roles/nodes). */
  readonly thinking?: string;
  readonly permissionMode?: 'ask' | 'auto' | 'full';
}

export interface RestartFromVersionResult {
  readonly run: RunWorkflowResult;
  readonly newRunId: string;
  readonly parentRunId: string;
  readonly fromVersion?: string;
  readonly specRevision?: string;
  readonly inherited: {
    readonly maxIterations: number;
    readonly roundsMode: 'up-to' | 'exact';
    readonly severeOnly: boolean;
    readonly parallelReview: boolean;
    readonly disableExec: boolean;
  };
}

/**
 * Creates a new run from the latest or explicit version of an existing run
 * (Design §5.5): fresh context (new runId), `parent_run_id`, seeded version
 * numbering, inherited round/severe-only/parallel-review settings (explicit
 * options override; severe-only is ORed), and `--no-exec` never inherited.
 * Artifact hashes are verified before the new run starts.
 */
export async function restartFromVersion(
  options: RestartFromVersionOptions,
): Promise<RestartFromVersionResult> {
  const now = options.now ?? (() => new Date());
  const runsRoot = path.resolve(options.runsRoot);
  const {
    parentRunId,
    fromVersion,
    newRunId,
    maxIterations: maxIterationsOption,
    roundsMode: roundsModeOption,
    severeOnly: severeOnlyOption,
    parallelReview: parallelReviewOption,
    revisionId,
    latestRevision,
    input: inputOption,
    thinking: thinkingOption,
    permissionMode: permissionModeOption,
    specRevision: _ignoredSpecRevision,
    ...rest
  } = options;
  void _ignoredSpecRevision;
  const parent = loadRunSnapshotForControl(runsRoot, parentRunId, options.knownTemplates);
  // Verify artifact hashes for the parent run and every child run in its tree.
  for (const runId of collectRunTreeIds(options.owner, parentRunId)) {
    const runDir = path.join(runsRoot, runId);
    if (fs.existsSync(runDir)) {
      verifyRunArtifacts({ owner: options.owner, runDir, runId, now });
    }
  }
  const locations = listVersionLocationsForRunTree(options.owner, runsRoot, parentRunId);
  const location = normalizeFromVersionRequest(fromVersion, locations, parentRunId);
  if (location !== undefined) {
    // Verify the chosen version through the source store before seeding.
    try {
      const sourceStore = new VersionStore({
        runDir: location.runDir,
        runId: location.runId,
        owner: options.owner,
        now,
      });
      const read = sourceStore.readVersion(location.versionName);
      if (read === undefined) {
        throw new Error(`版本 ${location.versionName} 目录缺失`);
      }
      if (read.manifest.fingerprint !== location.fingerprint) {
        throw new Error(
          `版本 ${location.versionName} 指纹不一致：索引 ${location.fingerprint}，磁盘 ${read.manifest.fingerprint}`,
        );
      }
    } catch (error) {
      throw new RunControlError(
        'hash_mismatch',
        `fromVersion 哈希校验失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const parentStateRead = readStateSnapshotSafe(parent.runDir);
  if (!parentStateRead.ok || parentStateRead.data === undefined) {
    throw new RunControlError(
      'invalid_state',
      `run ${parentRunId} 缺少可读的状态快照，无法安全继承轮次/设置`,
    );
  }
  const parentState = parentStateRead.data.state as Record<string, unknown>;

  let nextSpec = parent.spec;
  let specRevision: string | undefined;
  if (revisionId !== undefined) {
    const revision = getSpecRevision(options.owner, revisionId);
    if (revision === undefined) {
      throw new RunControlError('not_found', `Spec 修订不存在：${revisionId}`);
    }
    if (revision.workflowId !== parent.spec.id) {
      throw new RunControlError(
        'conflict',
        `Spec 修订 ${revisionId} 属于工作流 ${revision.workflowId}，与父 run 工作流 ${parent.spec.id} 不一致`,
      );
    }
    if (revision.status !== 'approved') {
      throw new RunControlError(
        'conflict',
        `Spec 修订 ${revisionId} 状态为 ${revision.status}，只有 approved 修订可用于重启`,
      );
    }
    try {
      nextSpec = parseWorkflowSpec(
        revision.spec,
        options.knownTemplates !== undefined ? { knownTemplates: options.knownTemplates } : {},
      );
    } catch (error) {
      throw new RunControlError(
        'invalid_state',
        `Spec 修订 ${revisionId} 无法解析：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    specRevision = revision.id;
  } else if (latestRevision === true) {
    const revision = getLatestApprovedSpecRevision(options.owner, parent.spec.id);
    if (revision !== undefined) {
      try {
        nextSpec = parseWorkflowSpec(
        revision.spec,
        options.knownTemplates !== undefined ? { knownTemplates: options.knownTemplates } : {},
      );
      } catch (error) {
        throw new RunControlError(
          'invalid_state',
          `Spec 修订 ${revision.id} 无法解析：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      specRevision = revision.id;
    }
  }

  const inheritedMaxIterations =
    typeof parentState.maxIterations === 'number' ? parentState.maxIterations : undefined;
  let maxIterations: number;
  if (maxIterationsOption !== undefined) {
    try {
      maxIterations = validateCliRoundRounds(maxIterationsOption);
    } catch (error) {
      throw new RunControlError(
        'invalid_options',
        error instanceof Error ? error.message : String(error),
      );
    }
  } else {
    maxIterations = inheritedMaxIterations ?? 3;
  }
  if (roundsModeOption !== undefined && roundsModeOption !== 'up-to' && roundsModeOption !== 'exact') {
    throw new RunControlError('invalid_options', `无效的 roundsMode：${JSON.stringify(roundsModeOption)}`);
  }
  const inheritedRoundsMode: 'up-to' | 'exact' =
    parentState.roundsMode === 'exact' ? 'exact' : 'up-to';
  const roundsMode = roundsModeOption ?? inheritedRoundsMode;
  const severeOnly = severeOnlyOption === true || parentState.severeOnly === true;
  const parentParallel =
    parent.spec.metadata?.templateOf === 'parallel-review' || parent.spec.id === 'parallel-review';
  const parallelReview = parallelReviewOption ?? parentParallel;
  if (parallelReviewOption === true && !parentParallel) {
    const parallelTemplate = getBuiltinTemplate('parallel-review');
    if (parallelTemplate !== undefined) {
      nextSpec = parallelTemplate;
      specRevision = undefined;
    }
  }
  // --no-exec is never inherited: executable tools return to the safe default.
  const disableExec = options.disableExec === true;

  if (thinkingOption !== undefined || permissionModeOption !== undefined) {
    // The approved revision hash no longer matches once role/node overrides apply.
    specRevision = undefined;
    const cloned = JSON.parse(JSON.stringify(nextSpec)) as WorkflowSpec;
    for (const role of cloned.roles) {
      if (thinkingOption !== undefined) role.thinking = thinkingOption;
      if (permissionModeOption !== undefined) role.permissions = permissionModeOption;
    }
    for (const node of cloned.nodes) {
      if (node.type !== 'agent') continue;
      const config = { ...(node.config ?? {}) };
      if (thinkingOption !== undefined) config.thinking = thinkingOption;
      if (Object.keys(config).length > 0) node.config = config;
    }
    nextSpec = parseWorkflowSpec(
      cloned,
      options.knownTemplates !== undefined ? { knownTemplates: options.knownTemplates } : {},
    );
  }
  const declarations = resolveStateDeclarations(nextSpec);
  const input: Record<string, unknown> = {};
  const setIfDeclared = (key: string, value: unknown): void => {
    if (declarations.has(key) && value !== undefined) input[key] = value;
  };
  setIfDeclared('maxIterations', maxIterations);
  setIfDeclared('roundsMode', roundsMode);
  setIfDeclared('severeOnly', severeOnly);
  if (typeof parentState.requirement === 'string') {
    setIfDeclared('requirement', parentState.requirement);
  }
  if (typeof parentState.user_message === 'string') {
    setIfDeclared('user_message', parentState.user_message);
  }
  if (parentState.round_context !== undefined) {
    setIfDeclared('round_context', parentState.round_context);
  }
  if (location !== undefined) {
    setIfDeclared('input_kind', 'existing');
    setIfDeclared('code_ref', {
      kind: 'version',
      ref: location.versionName,
      sha256: location.fingerprint,
    });
  } else if (typeof parentState.input_kind === 'string') {
    setIfDeclared('input_kind', parentState.input_kind);
  }
  if (inputOption !== undefined) {
    for (const [key, value] of Object.entries(inputOption)) input[key] = value;
  }

  const seedVersions: SeededVersionSpec[] = [];
  if (location !== undefined) {
    seedVersions.push({
      sourceRunDir: location.runDir,
      sourceVersion: location.versionName,
      targetName: location.versionName,
    });
    if (location.versionName !== 'code_base') {
      seedVersions.push({
        sourceRunDir: location.runDir,
        sourceVersion: location.versionName,
        targetName: 'code_base',
      });
    }
  }
  const nextRunId = newRunId ?? generateRunId(now());
  const run = await runWorkflow({
    ...rest,
    spec: nextSpec,
    runId: nextRunId,
    kind: options.kind ?? 'restart',
    parentRunId,
    parentSpecHash: parent.record.specHash,
    input,
    ...(specRevision !== undefined ? { specRevision } : {}),
    ...(seedVersions.length > 0 ? { seedVersions } : {}),
    disableExec,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.interactionMode !== undefined
      ? { interactionMode: options.interactionMode }
      : parent.record.interactionMode !== undefined
        ? { interactionMode: parent.record.interactionMode }
        : {}),
  });
  try {
    appendRunEvent(options.owner, {
      runDir: parent.runDir,
      runId: parentRunId,
      ...(parent.record.sessionId !== undefined ? { sessionId: parent.record.sessionId } : {}),
      type: 'run.restarted',
      data: {
        runId: run.runId,
        parentRunId,
        ...(location !== undefined ? { fromVersion: location.versionName } : {}),
        ...(specRevision !== undefined ? { specRevision } : {}),
        status: run.status,
        specHash: run.specHash,
      },
    });
  } catch {
    // Parent event projection is best-effort; the new run record is authoritative.
  }
  return {
    run,
    newRunId: run.runId,
    parentRunId,
    ...(location !== undefined ? { fromVersion: location.versionName } : {}),
    ...(specRevision !== undefined ? { specRevision } : {}),
    inherited: {
      maxIterations,
      roundsMode,
      severeOnly,
      parallelReview,
      disableExec,
    },
  };
}

