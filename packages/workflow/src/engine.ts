import fs from 'node:fs';
import { isGraphInterrupt } from '@langchain/langgraph';
import { AsyncLocalStorageProviderSingleton } from '@langchain/core/singletons';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  BUILTIN_STATE_KEYS,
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
import { SqliteNodeContextStore } from './context.js';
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
  CappedBudget,
  DeletionApprovalService,
  RunLockConflictError,
  RunLockService,
  SharedBudgetLedger,
  startRunLockHeartbeat,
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
  emitEphemeralRunEvent,
  generateRunId,
  indexRunRecord,
  readJsonFileSafe,
  readStateSnapshotSafe,
  RunRecordSchema,
  writeJsonAtomic,
  writeRunRecord,
  type RunRecord,
} from './records.js';
import {
  StagingError,
  VersionStore,
  sha256Buffer,
  type SeededVersionSpec,
} from './staging.js';
import {
  createInitialState,
  resolveTerminalStatus,
  type RunStatus,
  type WorkflowState,
} from './state.js';
import type { PlanApprovalPolicy } from './plans.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import type { EphemeralWorkflowEventType, WorkflowEventType } from './event-types.js';
import { createRoleMemoryHooks, type RoleMemoryService } from './memory.js';
import {
  getLatestApprovedSpecRevision,
  getSpecRevision,
} from './spec-patches.js';
import { validateCliRoundRounds } from './rounds.js';
import { applySpecOverrides } from './spec-overrides.js';
import {
  RunControlError,
  sanitizeErrorMessage,
  sanitizeEventData,
  sanitizeRunError,
  type RunControlErrorCode,
  type RunWorkflowResult,
  type WorkflowHostBundle,
} from './engine-shared.js';
import { finalizeRun } from './engine-reporting.js';
import {
  collectWorkLogsForRun,
  evaluateCompiledRun,
  findInterrupt,
  loadRunSnapshotForControl,
  nestedGraphInterruptResult,
  verifyRunArtifacts,
} from './engine-control.js';
import {
  collectRunTreeIds,
  findLatestVersionLocation,
  listVersionLocationsForRunTree,
  normalizeFromVersionRequest,
  type RunVersionLocation,
} from './engine-versions.js';

/**
 * Workflow engine (Design §5.2/§5.3/§5.4): builds the runtime host, compiles
 * the Spec to a LangGraph StateGraph with checkpointer, runs nodes through the
 * NodeRuntime, persists run records/events/state/worklogs, and maps failures
 * to terminal statuses (cancelled > failed > budget_exhausted > interrupted).
 */

export { RunControlError };
export type { RunControlErrorCode, RunWorkflowResult, WorkflowHostBundle };
export { findLatestVersionLocation, listVersionLocationsForRunTree };
export type { RunVersionLocation };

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
  readonly previousRunId?: string;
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
  /** Optional sink for live-only activity events (defaults to in-process fan-out). */
  readonly emitEphemeralEvent?: (
    type: EphemeralWorkflowEventType,
    data?: unknown,
  ) => void;
  readonly now?: () => Date;
}

const defaultApprovalProvider: UserApprovalProvider = () => ({
  decision: 'deny',
  reason: 'no_approval_provider',
  actor: 'system',
});

/**
 * Sums already-settled child budget consumption from persisted work logs.
 * An `interrupted` record never settles its node execution (the reservation
 * stays held for the resumed attempt), but completed LLM/tool steps before the
 * interrupt were already settled, so their tokens/tool rounds are counted when
 * no finalized record exists for that attempt. A finalized record already
 * includes the whole attempt, so the interrupted record is skipped to avoid
 * double counting. Node execution idempotency keys are restored alongside the
 * totals so a replayed attempt cannot charge the same settled execution twice.
 */
function childRunConsumedBudget(
  owner: SqliteConnectionOwner,
  runId: string,
): {
  tokens: number;
  toolRounds: number;
  nodeExecutions: number;
  idempotencyKeys: string[];
} {
  let tokens = 0;
  let toolRounds = 0;
  let nodeExecutions = 0;
  const idempotencyKeys: string[] = [];
  const logs = collectWorkLogsForRun(owner, runId);
  const finalizedAttempts = new Set<string>();
  for (const log of logs) {
    if (log.outcome !== 'interrupted') finalizedAttempts.add(log.attemptKey);
  }
  for (const log of logs) {
    if (log.outcome === 'interrupted') {
      if (finalizedAttempts.has(log.attemptKey)) continue;
      tokens += log.budgetDelta.spentTokens ?? 0;
      toolRounds += log.budgetDelta.toolRounds ?? 0;
      continue;
    }
    tokens += log.budgetDelta.spentTokens ?? 0;
    toolRounds += log.budgetDelta.toolRounds ?? 0;
    nodeExecutions += log.budgetDelta.nodeExecutions ?? 0;
    if ((log.budgetDelta.nodeExecutions ?? 0) > 0) {
      idempotencyKeys.push(`node:${log.runId}:${log.attemptKey}`);
    }
  }
  return { tokens, toolRounds, nodeExecutions, idempotencyKeys };
}

/**
 * Runs a child graph invocation without the parent graph's ambient LangChain
 * config so LangGraph treats it as a root run (its own interrupts/checkpoints).
 */
function runIsolatedGraphCall<T>(operation: () => Promise<T>): Promise<T> {
  return AsyncLocalStorageProviderSingleton.runWithConfig(undefined, operation);
}

function normalizeChildResumeValue(
  value: unknown,
): 'approve' | 'deny' | { readonly decision: 'approve' | 'deny'; readonly reason?: string } {
  if (value === 'approve' || value === 'deny') return value;
  if (value !== null && typeof value === 'object') {
    const record = value as { readonly decision?: unknown; readonly reason?: unknown };
    if (record.decision === 'approve' || record.decision === 'deny') {
      return {
        decision: record.decision,
        ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
      };
    }
  }
  throw new NodeExecutionError(
    'contract',
    'invalid_resume_value',
    `子 run 恢复值无效：期望 approve/deny 或 {decision}，收到 ${JSON.stringify(value)}`,
  );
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
  const rawEmitEvent: (type: WorkflowEventType, data?: unknown) => void =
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
  // Redact secret-looking strings in every engine event payload at the boundary.
  const emitEvent = (type: WorkflowEventType, data?: unknown): void => {
    rawEmitEvent(type, data === undefined ? undefined : sanitizeEventData(data));
  };
  const rawEmitEphemeralEvent: (
    type: EphemeralWorkflowEventType,
    data?: unknown,
  ) => void =
    options.emitEphemeralEvent ??
    ((type, data) => {
      emitEphemeralRunEvent({
        runId: options.runId,
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        type,
        ...(data !== undefined ? { data } : {}),
      });
    });
  const emitEphemeralEvent = (
    type: EphemeralWorkflowEventType,
    data?: unknown,
  ): void => {
    rawEmitEphemeralEvent(type, data === undefined ? undefined : sanitizeEventData(data));
  };
  const signal =
    options.signal !== undefined
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
  const resolveRole =
    options.resolveRole ?? ((roleId: string) => options.spec.roles.find((role) => role.id === roleId));
  const resolveTemplate =
    options.resolveTemplate ??
    ((id: string) => options.knownTemplates?.[id] ?? getBuiltinTemplate(id));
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
      ...(current?.testHooks !== undefined ? { testHooks: current.testHooks } : {}),
      ...(current?.knownTemplates !== undefined ? { knownTemplates: current.knownTemplates } : {}),
      budget: current?.budget ?? options.budget ?? budget,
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
          const requestSpecHash = computeSpecHash(request.spec);
          if (record.specHash !== requestSpecHash) {
            throw new NodeExecutionError(
              'fatal',
              'child_run_spec_mismatch',
              `子 run ${childRunId} 的 specHash 与请求不一致：记录 ${record.specHash}，请求 ${requestSpecHash}`,
            );
          }
          if (record.parentRunId !== undefined && record.parentRunId !== request.parentRunId) {
            throw new NodeExecutionError(
              'fatal',
              'child_run_provenance_mismatch',
              `子 run ${childRunId} 的 parentRunId 不一致：记录 ${record.parentRunId}，请求 ${request.parentRunId}`,
            );
          }
          const expectedParentHash =
            request.provenance?.parentSpecHash ?? hostHolder.current?.specHash;
          if (
            record.parentSpecHash !== undefined &&
            expectedParentHash !== undefined &&
            record.parentSpecHash !== expectedParentHash
          ) {
            throw new NodeExecutionError(
              'fatal',
              'child_run_provenance_mismatch',
              `子 run ${childRunId} 的 parentSpecHash 不一致：记录 ${record.parentSpecHash}，请求 ${expectedParentHash}`,
            );
          }
          if (
            request.provenance?.planRecordId !== undefined &&
            record.planRecordId !== undefined &&
            record.planRecordId !== request.provenance.planRecordId
          ) {
            throw new NodeExecutionError(
              'fatal',
              'child_run_provenance_mismatch',
              `子 run ${childRunId} 的 planRecordId 不一致：记录 ${record.planRecordId}，请求 ${request.provenance.planRecordId}`,
            );
          }
          if (record.depth !== undefined && record.depth !== request.depth) {
            throw new NodeExecutionError(
              'fatal',
              'child_run_provenance_mismatch',
              `子 run ${childRunId} 的 depth 不一致：记录 ${record.depth}，请求 ${request.depth}`,
            );
          }
          if (record.status === 'interrupted' && request.resume !== undefined) {
            // Approval resume: replay the child's pending human_approval with
            // the parent-supplied decision (same deterministic child run).
            if (request.budget instanceof CappedBudget) {
              request.budget.restoreConsumed(childRunConsumedBudget(options.owner, childRunId));
            }
            const resumed = await runIsolatedGraphCall(() =>
              resumeWorkflow({
                ...inheritedChildRunOptions(),
                runId: childRunId,
                budget: request.budget,
                resumeValue: normalizeChildResumeValue(request.resume),
                ...(request.signal !== undefined ? { signal: request.signal } : {}),
              }),
            );
            return {
              runId: resumed.runId,
              status: resumed.status,
              state: resumed.state as Record<string, unknown>,
              specHash: resumed.specHash,
              ...(resumed.error !== undefined
                ? {
                    error: {
                      code: resumed.error.code,
                      message: resumed.error.message,
                      ...(resumed.error.retryable !== undefined
                        ? { retryable: resumed.error.retryable }
                        : {}),
                    },
                  }
                : {}),
              ...(resumed.interrupt !== undefined ? { interrupt: resumed.interrupt } : {}),
            };
          }
          if (record.status === 'running' || record.status === 'interrupted') {
            // Crash recovery: finish the interrupted child attempt instead of
            // abandoning it or re-creating side effects in a fresh child run.
            if (request.budget instanceof CappedBudget) {
              request.budget.restoreConsumed(childRunConsumedBudget(options.owner, childRunId));
            }
            const recovered = await runIsolatedGraphCall(() =>
              continueWorkflow({
                ...inheritedChildRunOptions(),
                runId: childRunId,
                budget: request.budget,
                ...(request.input !== undefined ? { input: request.input } : {}),
                ...(request.signal !== undefined ? { signal: request.signal } : {}),
              }),
            );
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
              ...(recovered.interrupt !== undefined ? { interrupt: recovered.interrupt } : {}),
            };
          }
          const snapshotRead = readStateSnapshotSafe(childRunDir);
          if (!snapshotRead.ok || snapshotRead.data === undefined) {
            throw new NodeExecutionError(
              'fatal',
              'child_run_state_invalid',
              `子 run ${childRunId} 的状态快照无效：${
                snapshotRead.missing ? '缺失' : snapshotRead.error ?? '损坏'
              }`,
            );
          }
          if (
            snapshotRead.data.specHash !== undefined &&
            snapshotRead.data.specHash !== record.specHash
          ) {
            throw new NodeExecutionError(
              'fatal',
              'child_run_state_mismatch',
              `子 run ${childRunId} 的 state 快照 specHash 不一致：记录 ${record.specHash}，快照 ${snapshotRead.data.specHash}`,
            );
          }
          return {
            runId: childRunId,
            status: record.status,
            state: snapshotRead.data.state,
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
      const result = await runIsolatedGraphCall(() =>
        runWorkflow({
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
        ...(hostHolder.current?.testHooks !== undefined
          ? { testHooks: hostHolder.current!.testHooks }
          : {}),
        ...(hostHolder.current?.knownTemplates !== undefined
          ? { knownTemplates: hostHolder.current!.knownTemplates }
          : {}),
        }),
      );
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
        ...(result.interrupt !== undefined ? { interrupt: result.interrupt } : {}),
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
    emitEphemeralEvent,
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
  const startedAt = options.startedAt ?? now().toISOString();
  const kind = options.kind ?? 'run';
  const lockOwnerId =
    options.lockOwnerId ?? `engine-${process.pid}-${randomBytes(4).toString('hex')}`;
  const locks = new RunLockService(options.owner, now);
  locks.acquire(runId, lockOwnerId);
  const lockHeartbeat = startRunLockHeartbeat(locks, runId, lockOwnerId);
  try {
    // Re-check under the exclusive lock: another process may have created the
    // same runId between the early check and lock acquisition.
    if (fs.existsSync(path.join(runDir, 'run.json'))) {
      throw new Error(`run ${runId} 已存在（${path.join(runDir, 'run.json')}），请使用新的 runId 或 resumeWorkflow`);
    }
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
    const initialRecord = createRunRecord({
      id: runId,
      kind,
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      ...(options.parentRunId !== undefined ? { parentRunId: options.parentRunId } : {}),
      ...(options.previousRunId !== undefined ? { previousRunId: options.previousRunId } : {}),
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
          error = sanitizeRunError(serializeError(winner));
        } else {
          status = 'completed';
        }
      }
    } catch (caught) {
      if (caught instanceof CrashSignalError) throw caught;
      if (isGraphInterrupt(caught)) {
        const nested = await nestedGraphInterruptResult(compiled, runId);
        if (nested === undefined) throw caught;
        finalState = nested.finalState;
        if (nested.interrupt !== undefined) interrupt = nested.interrupt;
        status = 'interrupted';
      } else {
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
        message: sanitizeErrorMessage(serialized.message || '运行失败'),
        ...(serialized.retryable !== undefined ? { retryable: serialized.retryable } : {}),
      };
      }
    }
    hostBundle.dispose();
    const result = finalizeRun({
      hostBundle,
      owner: options.owner,
      runDir,
      runId,
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      ...(options.parentRunId !== undefined ? { parentRunId: options.parentRunId } : {}),
      ...(options.previousRunId !== undefined ? { previousRunId: options.previousRunId } : {}),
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
  const locks = new RunLockService(options.owner, now);
  const lockOwnerId =
    options.lockOwnerId ?? `resume-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    locks.acquire(options.runId, lockOwnerId);
  } catch (error) {
    if (error instanceof RunLockConflictError) {
      throw new RunControlError('conflict', error.message);
    }
    throw error;
  }
  const lockHeartbeat = startRunLockHeartbeat(locks, options.runId, lockOwnerId);
  try {
    // Re-read and re-validate under the exclusive lock: a concurrent resume may
    // have completed the run while we waited for the lock.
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
    const effectiveDisableExec = options.disableExec ?? record.disableExec ?? false;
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
      ...(record.previousRunId !== undefined ? { previousRunId: record.previousRunId } : {}),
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
          error = sanitizeRunError(serializeError(winner));
        } else {
          status = 'completed';
        }
      }
    } catch (caught) {
      if (caught instanceof CrashSignalError) throw caught;
      if (isGraphInterrupt(caught)) {
        const nested = await nestedGraphInterruptResult(compiled, options.runId);
        if (nested === undefined) throw caught;
        finalState = nested.finalState;
        if (nested.interrupt !== undefined) interrupt = nested.interrupt;
        status = 'interrupted';
      } else {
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
        message: sanitizeErrorMessage(serialized.message || '运行失败'),
        ...(serialized.retryable !== undefined ? { retryable: serialized.retryable } : {}),
      };
      }
    }
    hostBundle.dispose();
    return finalizeRun({
      hostBundle,
      owner: options.owner,
      runDir,
      runId: options.runId,
      ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
      ...(record.parentRunId !== undefined ? { parentRunId: record.parentRunId } : {}),
      ...(record.previousRunId !== undefined ? { previousRunId: record.previousRunId } : {}),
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
  const lockHeartbeat = startRunLockHeartbeat(locks, options.runId, lockOwnerId);
  try {
    // Re-read state/spec/hashes under the exclusive lock so concurrent callers
    // cannot double-execute a run that changed status before we acquired it.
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
    const effectiveDisableExec = options.disableExec ?? record.disableExec ?? false;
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
      ...(record.previousRunId !== undefined ? { previousRunId: record.previousRunId } : {}),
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
        ...(record.previousRunId !== undefined ? { previousRunId: record.previousRunId } : {}),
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
      ...(record.previousRunId !== undefined ? { previousRunId: record.previousRunId } : {}),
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

export interface RestartFromVersionOptions
  extends Omit<
    RunWorkflowOptions,
    'spec' | 'runId' | 'input' | 'parentRunId' | 'previousRunId' | 'parentSpecHash' | 'seedVersions' | 'sessionId'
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
  /** Explicit model override applied to restarted roles/agent nodes and run.modelRef. */
  readonly modelRef?: string;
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
    modelRef: modelRefOption,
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
  const isParallelSpec = (spec: WorkflowSpec): boolean =>
    spec.metadata?.templateOf === 'parallel-review' || spec.id === 'parallel-review';
  if (parallelReviewOption === true && !isParallelSpec(nextSpec)) {
    if (specRevision !== undefined) {
      throw new RunControlError(
        'conflict',
        `Spec 修订 ${specRevision} 不是并行审查模板，不能与 parallelReview=true 同时使用`,
      );
    }
    const parallelTemplate = getBuiltinTemplate('parallel-review');
    if (parallelTemplate === undefined) {
      throw new RunControlError('invalid_state', '缺少内置 parallel-review 模板');
    }
    nextSpec = parallelTemplate;
  }
  // Report the actual parallel-review flavour of the spec being restarted.
  const parallelReview = isParallelSpec(nextSpec);
  // --no-exec is never inherited: executable tools return to the safe default.
  const disableExec = options.disableExec === true;

  if (
    modelRefOption !== undefined ||
    thinkingOption !== undefined ||
    permissionModeOption !== undefined
  ) {
    // The approved revision hash no longer matches once role/node overrides apply.
    specRevision = undefined;
    let overridden: WorkflowSpec;
    try {
      overridden = applySpecOverrides(nextSpec, {
        ...(modelRefOption !== undefined ? { modelRef: modelRefOption } : {}),
        ...(thinkingOption !== undefined ? { thinking: thinkingOption } : {}),
        ...(permissionModeOption !== undefined ? { permissionMode: permissionModeOption } : {}),
      });
    } catch (error) {
      throw new RunControlError(
        'invalid_options',
        `应用重启覆盖后 Spec 无效：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    nextSpec = parseWorkflowSpec(
      overridden,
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
    const allowedControlInputs = new Set(['maxIterations', 'roundsMode', 'severeOnly']);
    for (const [key, value] of Object.entries(inputOption)) {
      if ((BUILTIN_STATE_KEYS as readonly string[]).includes(key)) {
        if (!allowedControlInputs.has(key)) {
          throw new RunControlError('invalid_options', `input 不能覆盖内置控制键：${key}`);
        }
        if (key === 'maxIterations') {
          try {
            validateCliRoundRounds(value);
          } catch (error) {
            throw new RunControlError(
              'invalid_options',
              error instanceof Error ? error.message : String(error),
            );
          }
        } else if (key === 'roundsMode') {
          if (value !== 'up-to' && value !== 'exact') {
            throw new RunControlError(
              'invalid_options',
              `无效的 roundsMode：${JSON.stringify(value)}（只支持 up-to 或 exact）`,
            );
          }
        } else if (typeof value !== 'boolean') {
          throw new RunControlError('invalid_options', 'input.severeOnly 必须是布尔值');
        }
      } else if (!declarations.has(key)) {
        throw new RunControlError('invalid_options', `input 包含未在目标 Spec 声明的 state key "${key}"`);
      }
      input[key] = value;
    }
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
    ...(modelRefOption !== undefined ? { defaultModelRef: modelRefOption } : {}),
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
