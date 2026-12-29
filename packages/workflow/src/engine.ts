import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  parseWorkflowSpec,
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
  RunRecordSchema,
  writeJsonAtomic,
  writeRunRecord,
  writeStateSnapshot,
  type RunRecord,
  type WorkLogRecord,
} from './records.js';
import { VersionStore, sha256Buffer, type VersionRow } from './staging.js';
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

/**
 * Workflow engine (Design §5.2/§5.3/§5.4): builds the runtime host, compiles
 * the Spec to a LangGraph StateGraph with checkpointer, runs nodes through the
 * NodeRuntime, persists run records/events/state/worklogs, and maps failures
 * to terminal statuses (cancelled > failed > budget_exhausted > interrupted).
 */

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
  readonly memoryHooks?: MemoryNodeHooks;
  /** Role memory service; when provided and memoryHooks is absent, hooks are derived automatically. */
  readonly roleMemory?: RoleMemoryService;
  readonly toolOverrides?: Readonly<Record<string, NonNullable<ToolDefinition['execute']>>>;
  readonly disableExec?: boolean;
  readonly projectId?: string;
  readonly defaultModelRef?: string;
  readonly contextTokenBudget?: number;
  readonly signal?: AbortSignal;
  readonly testHooks?: RuntimeTestHooks;
  readonly resolveRole?: (roleId: string) => RoleSpec | undefined;
  readonly resolveTemplate?: (id: string) => WorkflowSpec | undefined;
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
  const executeChildRun =
    options.executeChildRun ??
    (async (request: ChildRunRequest): Promise<ChildRunResult> => {
      const childRunId = request.runId ?? generateRunId(now());
      const childRunDir = path.join(options.runsRoot, childRunId);
      const existingRun = readJsonFileSafe<unknown>(path.join(childRunDir, 'run.json'));
      if (existingRun.ok) {
        const parsedExisting = RunRecordSchema.safeParse(existingRun.data);
        if (parsedExisting.success) {
          const existingState = readJsonFileSafe<{ state?: Record<string, unknown> }>(
            path.join(childRunDir, 'state.json'),
          );
          const record = parsedExisting.data;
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
        ...(hostHolder.current?.resolveTemplate !== undefined
          ? { resolveTemplate: hostHolder.current!.resolveTemplate }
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
    ...(memoryHooks !== undefined ? { memoryHooks } : {}),
    ...(options.toolOverrides !== undefined ? { toolOverrides: options.toolOverrides } : {}),
    ...(options.disableExec !== undefined ? { disableExec: options.disableExec } : {}),
    ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
    ...(options.defaultModelRef !== undefined ? { defaultModelRef: options.defaultModelRef } : {}),
    ...(options.contextTokenBudget !== undefined
      ? { contextTokenBudget: options.contextTokenBudget }
      : {}),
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

export interface RunWorkflowOptions extends Omit<WorkflowHostOptions, 'runId' | 'runDir' | 'spec' | 'specHash'> {
  readonly spec: WorkflowSpec | unknown;
  readonly runId?: string;
  readonly kind?: string;
  readonly specRevision?: string;
  readonly input?: Record<string, unknown>;
  readonly startedAt?: string;
  readonly lockOwnerId?: string;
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
  const finalState: Record<string, unknown> = {
    ...input.state,
    status: input.status,
    error:
      input.error !== undefined
        ? input.error
        : (input.state.error ?? null),
  };
  const validated = finalState as WorkflowState;
  writeStateSnapshot(input.runDir, finalState, { specHash: input.specHash });
  const workLogs: WorkLogRecord[] = listIndexedWorkLogs(input.owner, input.runId)
    .map((row) => {
      try {
        return parseWorkLogRecord(JSON.parse(row.recordJson));
      } catch {
        return undefined;
      }
    })
    .filter((record): record is WorkLogRecord => record !== undefined);
  const usage = usageFromWorkLogs(workLogs) ?? usageFromState(finalState);
  const cacheLogs = [...workLogs, ...listDescendantWorkLogs(input.owner, input.runId)];
  const cache = cacheFromWorkLogs(cacheLogs);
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
  const spec = parseWorkflowSpec(options.spec);
  const specHash = computeSpecHash(spec);
  const input = options.input ?? {};
  // Early input validation before creating run records.
  createInitialState(spec, input);
  const runsRoot = path.resolve(options.runsRoot);
  const runId = options.runId ?? generateRunId(now());
  const runDir = path.join(runsRoot, runId);
  if (fs.existsSync(path.join(runDir, 'run.json'))) {
    throw new Error(`run ${runId} 已存在（${path.join(runDir, 'run.json')}），请使用新的 runId 或 resumeWorkflow`);
  }
  fs.mkdirSync(runDir, { recursive: true });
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
  const spec = parseWorkflowSpec(specRead.data);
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
      interactionMode: options.interactionMode ?? record.interactionMode ?? 'non_interactive',
      now,
    });
    const compiled = compileWorkflow(spec, {
      checkpointer: createSqliteCheckpointer(options.owner),
      executors: createNodeExecutors(hostBundle.host) as unknown as Record<string, NodeExecutor>,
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
    locks.release(options.runId, lockOwnerId);
  }
}

