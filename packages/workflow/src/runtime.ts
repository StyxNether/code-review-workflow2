import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { interrupt as interruptHumanApproval, isGraphInterrupt } from '@langchain/langgraph';
import { canonicalJson } from '@cra2/protocol';
import {
  BUILTIN_ROLE_IDS,
  BUILTIN_ROLE_TOOLS,
  resolveStateDeclarations,
  type NodeSpec,
  type RoleSpec,
  type WorkflowSpec,
} from './spec.js';
import {
  BUILTIN_TOOL_REGISTRY,
  EXEC_TOOL_NAME,
  MAX_COMMAND_TIMEOUT_MS,
  MEMORY_TOOL_NAMES,
  getToolParamsSchema,
  type RegisteredToolDefinition,
} from './tools.js';
import {
  makeAttemptKey,
  makeExecutionKey,
  type ContextBinding,
  type PromptState,
} from './context.js';
import {
  canonicalMessageRecord,
  canonicalToolSchemas,
  sha256CanonicalJson,
} from './fingerprints.js';
import { formatRoleMemoryInjection } from './memory.js';
import {
  RoleMemoryCandidateSchema,
  looksLikeCompleteCode,
  roleMayUseMemoryTool,
} from './memory-schema.js';
import {
  BudgetExhaustedError,
  CancelledError,
  ContractError,
  CrashSignalError,
  NodeExecutionError,
  RetryableNodeError,
  classifyError,
  computeBlockingCount,
  extractJsonFence,
  resolveRetryPolicy,
  shouldRetryAttempt,
  type ResolvedRetryPolicy,
} from './contracts.js';
import {
  normalizeCallUsage,
  type ApprovalHandler,
  type ChatMessage,
  type ChatModelPort,
  type ChatModelResponse,
  type CoreEvent,
  type PermissionEngine,
  type PermissionMode,
  type ToolDefinition,
  type ToolResult,
} from './core-port.js';
import {
  CappedBudget,
  resolveEffectiveLimits,
  serializeError,
  stepIdempotencyKey,
  type BudgetPort,
} from './persistence.js';
import {
  OrchestratorPlanSchema,
  OrchestratorRouteSchema,
  type OrchestratorRoute,
} from './plans.js';
import { proposeSpecPatch, SpecPatchError } from './spec-patches.js';
import {
  appendWorkLogProjection,
  createWorkLogModelOutput,
  createWorkLogRecord,
  indexWorkLog,
  sanitizeArgsSummary,
  type WorkLogOutcome,
  type WorkLogRecord,
  type WorkLogUsageEntry,
} from './records.js';
import {
  AttemptWorkspace,
  VersionStore,
  computeManifestFromEntries,
  parseVersionManifest,
  sha256Buffer,
  type StagingFileHashPlan,
  type VersionManifest,
} from './staging.js';
import {
  createReducer,
  mergeFixesStates,
  mergeFindingsStates,
  mergeUsageStates,
  sumUsageReducer,
  validateStateValue,
  type ArtifactRef,
  type FindingsState,
  type JsonValue,
  type UsageTotals,
  type WorkflowState,
} from './state.js';
import { evaluateConditionSource, type ConditionState } from './conditions.js';

import {
  createChildInterruptState,
  handleChildInterrupt,
  normalizeApprovalResumeValue,
} from './runtime-child.js';
import { parseAgentResult, validateContractRaw } from './runtime-contracts.js';
import {
  appendAttemptMessageRow,
  appendToolMessageIfMissing,
  decodeMessageRow,
  estimateWithCore,
  maybeCompactContext,
  prepareAttemptTailMessages,
  prepareNodeContext,
  promptStateFor,
  readAttemptHistory,
  refreshContextProgress,
  syncToolMessagesFromRequest,
  verifyPromptStateMatchesEpoch,
} from './runtime-context.js';
import {
  assignAgentOutputs,
  findFindingsInput,
  isRecord,
  readVersionRef,
  stateTypeOf,
  type ChildRunResult,
  type NodeAttemptContext,
  type NodeRuntimeHost,
} from './runtime-host.js';
import {
  applyPlanChildUsage,
  degradeOrchestratorOutput,
  deriveChildSeedVersions,
  executePlanForOrchestrator,
  orchestratorRouteDelta,
  planOutputValues,
  resolveOrchestratorRounds,
} from './runtime-orchestrator.js';
import {
  memoryReadAllowed,
  memoryWriteAllowed,
  resolveHookMemoryScope,
  selectAgentTools,
  suppressedMemoryTools,
  toJsonSchema,
  toolSchemaHashOf,
} from './runtime-tools.js';

export type {
  ChildRunRequest,
  ChildRunResult,
  MemoryNodeHooks,
  MemoryRecallEntry,
  NodeAttemptContext,
  NodeRuntimeHost,
  RuntimeTestHooks,
  UserApprovalDecision,
  UserApprovalProvider,
  UserApprovalRequest,
} from './runtime-host.js';

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sha256Canonical(value: unknown): string {
  return `sha256:${sha256Hex(canonicalJson(value as JsonValue))}`;
}

const DEFAULT_ROLE_PROMPTS: Record<string, string> = {
  encoder:
    '你是编码工程师。按需求在 staging 工作根实现代码，只能通过文件工具写入 staging；最终回答给出唯一 ```json 围栏，符合 code_result 契约（files 为 [{path}] 对象数组）。',
  reviewer:
    '你是代码审查员。使用只读工具检查当前代码版本，只报告可定位的问题；最终回答给出唯一 ```json 围栏，符合 review_result 契约（findings 可为空数组，但空时必须说明检查过什么）。',
  fixer:
    '你是修复工程师。根据审查 findings 修改 staging 工作根代码；最终回答给出唯一 ```json 围栏，符合 fix_result 契约（fixes 覆盖所需 finding_id：up-to 至少覆盖全部阻断 findings，exact 覆盖全部 findings）。',
  orchestrator:
    '你是会话编排器。不调用任何工具，只输出结构化路由或受限计划；最终回答给出唯一 ```json 围栏。',
};

/** Copyable JSON examples attached to the task prompt for built-in contracts. */
const CONTRACT_OUTPUT_EXAMPLES: Record<string, string> = {
  review_result:
    '{"findings":[{"severity":"严重","location":"src/app.ts:1","issue":"问题描述","suggestion":"修复建议","uncertain":false}],"summary":"本次审查结论"}',
  fix_result: '{"fixes":[{"finding_id":"f-1","status":"fixed","note":"修复说明"}]}',
  code_result: '{"files":[{"path":"src/app.ts"}],"summary":"实现说明"}',
};

function defaultRoleSpec(roleId: string): RoleSpec {
  if ((BUILTIN_ROLE_IDS as readonly string[]).includes(roleId)) {
    const isOrchestrator = roleId === 'orchestrator';
    return {
      id: roleId,
      prompt: DEFAULT_ROLE_PROMPTS[roleId] ?? `你是角色 ${roleId}。`,
      tools: isOrchestrator ? [] : [...BUILTIN_ROLE_TOOLS[roleId as keyof typeof BUILTIN_ROLE_TOOLS]],
      permissions: isOrchestrator ? 'ask' : 'auto',
    };
  }
  return {
    id: roleId,
    prompt: `你是工作流角色 ${roleId}；最终回答给出唯一 \`\`\`json 围栏。`,
    tools: [...BUILTIN_TOOL_REGISTRY.keys()],
    permissions: 'ask',
  };
}

function resolveRoleSpec(host: NodeRuntimeHost, roleId: string): RoleSpec {
  const resolved = host.resolveRole(roleId) ?? host.spec.roles.find((role) => role.id === roleId);
  return resolved ?? defaultRoleSpec(roleId);
}

function rolePromptText(role: RoleSpec): string {
  return role.prompt ?? role.promptRef ?? `你是工作流角色 ${role.id}；只能基于工具与输入完成任务。`;
}

function rolePromptHashOf(role: RoleSpec, prompt: string): string {
  return sha256Canonical({ roleId: role.id, prompt, version: role.promptVersion ?? null });
}

interface ResolvedPermission {
  readonly mode: PermissionMode;
  readonly allow?: readonly string[];
  readonly deny?: readonly string[];
}

function resolvePermission(
  role: RoleSpec,
  defaultMode?: 'ask' | 'auto' | 'full',
): ResolvedPermission {
  const permissions = role.permissions;
  if (permissions === undefined) {
    return {
      mode:
        defaultMode ??
        (role.id === 'orchestrator' ? 'ask' : 'auto'),
    };
  }
  if (typeof permissions === 'string') return { mode: permissions };
  return {
    mode: permissions.mode ?? 'ask',
    ...(permissions.allow !== undefined ? { allow: permissions.allow } : {}),
    ...(permissions.deny !== undefined ? { deny: permissions.deny } : {}),
  };
}

function emptyUsageTotals(): UsageTotals {
  return { calls: 0, inputTokens: 0, outputTokens: 0 };
}

function addUsage(entries: readonly WorkLogUsageEntry[]): UsageTotals {
  const totals = emptyUsageTotals();
  const byModel: Record<string, { calls: number; inputTokens: number; outputTokens: number; cachedTokens?: number }> = {};
  for (const entry of entries) {
    totals.calls += 1;
    totals.inputTokens += entry.input;
    totals.outputTokens += entry.output;
    if (entry.cachedTokens !== undefined) {
      totals.cachedTokens = (totals.cachedTokens ?? 0) + entry.cachedTokens;
    }
    const model = byModel[entry.model] ?? { calls: 0, inputTokens: 0, outputTokens: 0 };
    model.calls += 1;
    model.inputTokens += entry.input;
    model.outputTokens += entry.output;
    if (entry.cachedTokens !== undefined) {
      model.cachedTokens = (model.cachedTokens ?? 0) + entry.cachedTokens;
    }
    byModel[entry.model] = model;
  }
  if (totals.cachedTokens !== undefined && totals.inputTokens > 0) {
    totals.cacheHitRate = Math.min(1, totals.cachedTokens / totals.inputTokens);
  }
  if (Object.keys(byModel).length > 0) totals.byModel = byModel;
  return totals;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Runtime state/reducer validation (Design §5.3)
// ---------------------------------------------------------------------------

/**
 * Runtime validation of node output deltas against declared state keys,
 * value types and reducers. Compile-time checks exist too; this catches
 * dynamic values produced by agents/tools before they reach the graph state.
 */
export function validateRuntimeDelta(
  spec: WorkflowSpec,
  state: WorkflowState,
  delta: Record<string, unknown>,
  nodeId: string,
): void {
  const declarations = resolveStateDeclarations(spec);
  for (const [key, value] of Object.entries(delta)) {
    const declaration = declarations.get(key);
    if (declaration === undefined) {
      throw new ContractError(`节点 "${nodeId}" 写入了未声明的 state key "${key}"`);
    }
    try {
      validateStateValue(declaration.type, value, `state.${key}`);
      const reducer = createReducer(declaration.reducer);
      const next = reducer(state[key] ?? null, value);
      validateStateValue(declaration.type, next, `state.${key}`);
    } catch (error) {
      throw new ContractError(
        `节点 "${nodeId}" 输出 "${key}" 与声明的 reducer/type 不兼容：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Attempt orchestration
// ---------------------------------------------------------------------------

interface AttemptPlan {
  readonly executionNo: number;
  readonly startAttemptNo: number;
}

function retryPolicyOf(node: NodeSpec): ResolvedRetryPolicy {
  return resolveRetryPolicy({ retry: 'retry' in node ? node.retry : undefined });
}

function computeAttemptPlan(
  host: NodeRuntimeHost,
  node: NodeSpec,
  state: WorkflowState,
  contextKey: string,
): AttemptPlan {
  const started = host.attempts.findStartedAttempt(host.runId, node.id, host.specHash);
  if (started !== undefined) {
    return { executionNo: started.executionNo, startAttemptNo: started.attemptNo };
  }
  const executions = Array.isArray(state._nodeExecutions) ? state._nodeExecutions : [];
  const stateCount = executions.filter((entry) => entry === node.id).length;
  // Session node contexts persist across runs/rounds: offset execution numbers
  // by earlier rounds so attempt keys stay unique within the shared context.
  const priorRoundOffset = host.attempts.maxExecutionNoInEarlierRuns(
    contextKey,
    node.id,
    host.runId,
  );
  const executionNo = stateCount + 1 + priorRoundOffset;
  const executionKey = makeExecutionKey(node.id, executionNo);
  const existing = host.attempts.listAttempts(host.runId, node.id).filter((row) => row.executionKey === executionKey);
  const last = existing[existing.length - 1];
  if (last === undefined) return { executionNo, startAttemptNo: 1 };
  if (last.status === 'completed') return { executionNo, startAttemptNo: last.attemptNo };
  if (last.status === 'started') return { executionNo, startAttemptNo: last.attemptNo };
  return { executionNo, startAttemptNo: last.attemptNo + 1 };
}

interface AttemptOutcome {
  readonly delta: Record<string, unknown>;
  readonly outputRefs?: WorkLogRecord['outputRefs'];
  readonly outcome?: WorkLogOutcome;
  readonly decisions?: WorkLogRecord['decisions'];
}

type AttemptRunner = (ctx: NodeAttemptContext) => Promise<AttemptOutcome>;

function mapErrorOutcome(error: NodeExecutionError, willRetry: boolean): WorkLogOutcome {
  if (willRetry) return 'abandoned';
  switch (error.category) {
    case 'budget':
      return 'budget_exhausted';
    case 'cancelled':
      return 'cancelled';
    case 'denied':
      return 'denied';
    default:
      return 'failed';
  }
}

function writeAttemptWorkLog(
  host: NodeRuntimeHost,
  node: NodeSpec,
  ctx: NodeAttemptContext,
  outcome: WorkLogOutcome,
  error?: unknown,
  durationMs?: number,
  recordIdOverride?: string,
): void {
  const recordId =
    recordIdOverride ?? `wl_${sha256Hex(`${host.runId}|${ctx.attemptKey}`).slice(0, 20)}`;
  const existing = host.owner
    .prepare('SELECT id FROM work_logs WHERE record_id = ?')
    .get(recordId) as { id: number } | undefined;
  if (existing !== undefined) return;
  const record = createWorkLogRecord({
    recordId,
    ts: new Date().toISOString(),
    ...(host.sessionId !== undefined ? { sessionId: host.sessionId } : {}),
    runId: host.runId,
    nodeId: node.id,
    nodeType: node.type,
    ...(ctx.role !== undefined ? { role: ctx.role } : {}),
    contextKey: ctx.contextKey,
    executionKey: ctx.executionKey,
    attemptKey: ctx.attemptKey,
    attempt: ctx.attemptNo,
    specHash: host.specHash,
    ...(ctx.rolePromptVersion !== undefined ? { rolePromptVersion: ctx.rolePromptVersion } : {}),
    rolePromptHash: ctx.rolePromptHash,
    rolePrefixFingerprint: ctx.rolePrefixFingerprint,
    inputRefs: ctx.inputRefs,
    outputRefs: ctx.outputRefs,
    ...(ctx.lastModelText !== undefined || ctx.lastModelReasoning !== undefined
      ? {
          modelOutput: createWorkLogModelOutput({
            ...(ctx.lastModelText !== undefined ? { text: ctx.lastModelText } : {}),
            ...(ctx.lastModelReasoning !== undefined
              ? { reasoning: ctx.lastModelReasoning }
              : {}),
          }),
        }
      : {}),
    decisions: ctx.decisions,
    toolEvents: ctx.toolEvents.map((event) => ({
      callId: event.callId,
      name: event.name,
      argsSummary: sanitizeArgsSummary(event.args),
      status:
        event.status === 'ok'
          ? 'ok'
          : event.status === 'denied'
            ? 'denied'
            : event.status === 'cancelled'
              ? 'cancelled'
              : 'error',
      durationMs: event.durationMs,
    })),
    approvalIds: [...ctx.approvalIds],
    memory: {
      recalledIds: [...ctx.memoryRecalledIds],
      committedIds: [...ctx.memoryCommittedIds],
    },
    usage: [...ctx.usageEntries],
    budgetDelta: {
      spentTokens: ctx.usageEntries.reduce((sum, entry) => sum + entry.input + entry.output, 0),
      nodeExecutions: 1,
      toolRounds: ctx.toolEvents.length,
    },
    durationMs: durationMs ?? Math.max(0, Date.now() - ctx.startedAtMs),
    outcome,
    ...(error !== undefined ? { error: serializeError(error) } : {}),
  });
  indexWorkLog(host.owner, record);
  appendWorkLogProjection(host.runDir, record);
}

function upsertAttemptWorkLog(
  host: NodeRuntimeHost,
  node: NodeSpec,
  ctx: NodeAttemptContext,
  outcome: WorkLogOutcome,
  error?: unknown,
): void {
  const durationMs = Math.max(0, Date.now() - ctx.startedAtMs);
  writeAttemptWorkLog(host, node, ctx, outcome, error, durationMs);
}

async function commitPendingMemoryCandidates(
  host: NodeRuntimeHost,
  ctx: NodeAttemptContext,
): Promise<void> {
  if (host.memoryHooks === undefined || ctx.role === undefined) {
    ctx.pendingMemoryCandidates.length = 0;
    return;
  }
  const candidates = ctx.pendingMemoryCandidates.splice(0, ctx.pendingMemoryCandidates.length);
  if (candidates.length === 0) return;
  const roleSpec = resolveRoleSpec(host, ctx.role);
  const scopeFields = resolveHookMemoryScope(host, roleSpec);
  if (scopeFields === undefined) {
    ctx.decisions.push({
      kind: 'memory.remember',
      detail: 'scope unavailable',
      outcome: 'rejected',
      reason: 'scope_required',
    });
    return;
  }
  for (const candidate of candidates) {
    try {
      const outcome = await host.memoryHooks.remember({
        role: ctx.role,
        candidate,
        runId: host.runId,
        nodeId: ctx.node.id,
        executionKey: ctx.executionKey,
        attemptKey: ctx.attemptKey,
        ...scopeFields,
      });
      if (outcome.accepted && outcome.id !== undefined && !ctx.memoryCommittedIds.includes(outcome.id)) {
        ctx.memoryCommittedIds.push(outcome.id);
      }
      ctx.decisions.push({
        kind: 'memory.remember',
        detail: `candidate key=${String(candidate.key ?? '')}${
          outcome.action !== undefined ? ` action=${outcome.action}` : ''
        }`,
        outcome: outcome.accepted ? 'accepted' : 'rejected',
        ...(!outcome.accepted && outcome.reason !== undefined ? { reason: outcome.reason } : {}),
      });
      if (outcome.accepted && outcome.action !== 'duplicate' && outcome.action !== 'equivalent') {
        host.emitEvent('memory.updated', {
          role: ctx.role,
          nodeId: ctx.node.id,
          runId: host.runId,
          source: 'node_extraction',
          ...(outcome.id !== undefined ? { entryId: outcome.id } : {}),
          ...(outcome.action !== undefined ? { action: outcome.action } : {}),
        });
      }
    } catch (error) {
      ctx.decisions.push({
        kind: 'memory.remember',
        detail: `candidate key=${String(candidate.key ?? '')}`,
        outcome: 'error',
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

async function runNodeWithAttempts(
  host: NodeRuntimeHost,
  node: NodeSpec,
  state: WorkflowState,
  prepared: {
    readonly rolePromptHash: string;
    readonly rolePrefixFingerprint: string;
    readonly contextKey: string;
    readonly epochNo: number;
    readonly binding: ContextBinding;
    readonly role?: string;
    readonly rolePromptVersion?: string;
    readonly inputRefs?: WorkLogRecord['inputRefs'];
    readonly policyOverride?: ResolvedRetryPolicy;
  },
  runner: AttemptRunner,
): Promise<Record<string, unknown>> {
  const policy = prepared.policyOverride ?? retryPolicyOf(node);
  const plan = computeAttemptPlan(host, node, state, prepared.contextKey);
  let attemptNo = plan.startAttemptNo;
  let lastError: NodeExecutionError | undefined;
  let priorErrorFeedback: string | undefined;
  for (;;) {
    if (host.signal.aborted && !(host.signal.reason instanceof BudgetExhaustedError)) {
      throw new CancelledError('运行已取消');
    }
    if (attemptNo > policy.maxAttempts) {
      throw lastError ?? new NodeExecutionError('fatal', 'attempts_exhausted', `节点 "${node.id}" 尝试次数已耗尽`);
    }
    const executionKey = makeExecutionKey(node.id, plan.executionNo);
    const attemptKey = makeAttemptKey(executionKey, attemptNo);
    const begin = host.attempts.beginAttempt({
      runId: host.runId,
      contextKey: prepared.contextKey,
      executionKey,
      attemptKey,
      executionNo: plan.executionNo,
      attemptNo,
      nodeId: node.id,
      nodeType: node.type,
      specHash: host.specHash,
    });
    if (begin.status === 'completed' && begin.reused === true) {
      return begin.result !== undefined && begin.result !== null && typeof begin.result === 'object'
        ? (begin.result as Record<string, unknown>)
        : {};
    }
    const startedAtMs = Date.now();
    // Compaction in a previous failed attempt may have opened a newer epoch.
    const currentContextRow = host.contextStore.getContext(prepared.contextKey);
    const ctx: NodeAttemptContext = {
      host,
      node,
      state,
      contextKey: prepared.contextKey,
      epochNo: currentContextRow?.currentEpoch ?? prepared.epochNo,
      binding: prepared.binding,
      executionKey,
      executionNo: plan.executionNo,
      attemptKey,
      attemptNo,
      startedAtMs,
      stepSeq: 0,
      externalSideEffectExecuted: false,
      usageEntries: [],
      toolEvents: [],
      decisions: [],
      approvalIds: [],
      memoryRecalledIds: [],
      memoryCommittedIds: [],
      pendingMemoryCandidates: [],
      ...(prepared.role !== undefined ? { role: prepared.role } : {}),
      ...(prepared.rolePromptVersion !== undefined
        ? { rolePromptVersion: prepared.rolePromptVersion }
        : {}),
      rolePromptHash: prepared.rolePromptHash,
      rolePrefixFingerprint: prepared.rolePrefixFingerprint,
      inputRefs: prepared.inputRefs ?? [],
      outputRefs: [],
      ...(priorErrorFeedback !== undefined ? { priorErrorFeedback } : {}),
    };
    let reservation: ReturnType<BudgetPort['reserve']> | undefined;
    try {
      reservation = host.budget.reserve({
        kind: 'node_executions',
        amount: 1,
        idempotencyKey: `node:${host.runId}:${attemptKey}`,
      });
      host.emitEvent('node.started', {
        nodeId: node.id,
        nodeType: node.type,
        executionKey,
        attemptKey,
        attempt: attemptNo,
      });
      const outcome = await runner(ctx);
      const delta: Record<string, unknown> = { ...outcome.delta };
      if (ctx.usageEntries.length > 0) {
        const ownUsage = addUsage(ctx.usageEntries);
        delta.usage =
          delta.usage === undefined ? ownUsage : sumUsageReducer(delta.usage, ownUsage);
      }
      const effectiveOutcome = outcome.outcome ?? 'completed';
      validateRuntimeDelta(host.spec, state, delta, node.id);
      try {
        host.budget.settle(reservation.id, 1);
      } catch (error) {
        if (error instanceof BudgetExhaustedError) {
          host.onBudgetExhausted(error);
          throw error;
        }
        throw error;
      }
      if (host.signal.aborted) {
        if (host.signal.reason instanceof BudgetExhaustedError) throw host.signal.reason;
        throw new CancelledError('运行已取消');
      }
      // Memory candidates staged during the attempt commit only after success,
      // budget settlement and cancellation checks.
      await commitPendingMemoryCandidates(host, ctx);
      const recordCtx: NodeAttemptContext = {
        ...ctx,
        outputRefs: [...ctx.outputRefs, ...(outcome.outputRefs ?? [])],
        decisions: [...ctx.decisions, ...(outcome.decisions ?? [])],
      };
      // WorkLog is written before marking the attempt completed so a crash in
      // between cannot leave a completed attempt without its record.
      upsertAttemptWorkLog(host, node, recordCtx, effectiveOutcome);
      host.testHooks?.afterAttemptWorkLog?.({
        nodeId: node.id,
        attemptKey: ctx.attemptKey,
        outcome: effectiveOutcome,
      });
      host.attempts.completeAttempt(host.runId, attemptKey, delta);
      host.emitEvent('node.completed', {
        nodeId: node.id,
        executionKey,
        attemptKey,
        outcome: effectiveOutcome,
      });
      if (ctx.usageEntries.length > 0) {
        host.emitEvent('usage.updated', {
          nodeId: node.id,
          attemptKey,
          usage: addUsage(ctx.usageEntries),
        });
      }
      return delta;
    } catch (error) {
      if (isGraphInterrupt(error)) {
        // LangGraph interrupt bubbles to the checkpointer; keep the attempt
        // 'started' so resume continues the same execution without replays.
        // Record an immutable interrupted WorkLog now; resume appends the
        // final outcome record for the same attempt (distinct recordId).
        try {
          const interruptRecordId = `wl_${sha256Hex(`${host.runId}|${ctx.attemptKey}|interrupted`).slice(0, 20)}`;
          writeAttemptWorkLog(
            host,
            node,
            ctx,
            'interrupted',
            undefined,
            Math.max(0, Date.now() - ctx.startedAtMs),
            interruptRecordId,
          );
        } catch {
          // Interrupt must propagate even if the audit record cannot be written.
        }
        throw error;
      }
      if (error instanceof CrashSignalError) {
        throw error;
      }
      let nodeError = classifyError(error);
      if (host.signal.aborted && host.signal.reason instanceof BudgetExhaustedError) {
        if (nodeError.category !== 'budget') {
          nodeError = host.signal.reason;
        }
      }
      if (host.signal.aborted && !(host.signal.reason instanceof BudgetExhaustedError) && nodeError.category === 'fatal') {
        nodeError = new CancelledError('运行已取消');
      }
      let willRetry =
        nodeError.category !== 'budget' &&
        nodeError.category !== 'cancelled' &&
        shouldRetryAttempt(policy, nodeError.category, attemptNo);
      if (
        willRetry &&
        ctx.externalSideEffectExecuted &&
        nodeError.category !== 'budget' &&
        nodeError.category !== 'cancelled'
      ) {
        // Re-running a node that already executed an external side-effect tool
        // (e.g. run_command) could duplicate side effects; fail instead of retrying.
        willRetry = false;
        ctx.decisions.push({
          kind: 'retry.blocked',
          detail: 'external_side_effect',
          outcome: 'failed',
          reason: nodeError.code,
        });
      }
      if (nodeError.category === 'budget') {
        host.onBudgetExhausted(nodeError as BudgetExhaustedError);
      }
      // Failed/cancelled attempts never auto-commit staged memory candidates.
      ctx.pendingMemoryCandidates.length = 0;
      try {
        host.contextStore.markAttemptAbandoned(
          ctx.contextKey,
          ctx.epochNo,
          attemptKey,
        );
        // Abandoned rows leave the logical prompt; keep the epoch prefix in sync.
        refreshContextProgress(host, ctx);
      } catch {
        // Context might not exist for interrupted/simple nodes; safe to ignore.
      }
      try {
        host.versions.discardStaging(executionKey, attemptKey);
      } catch {
        // best-effort staging discard
      }
      if (reservation !== undefined) {
        try {
          host.budget.settle(reservation.id, 1);
        } catch (settleError) {
          if (settleError instanceof BudgetExhaustedError) {
            host.onBudgetExhausted(settleError);
            if (!willRetry) nodeError = settleError;
          }
        }
      }
      host.attempts.failAttempt(
        host.runId,
        attemptKey,
        nodeError.category === 'cancelled' ? 'cancelled' : willRetry ? 'abandoned' : 'failed',
        serializeError(nodeError),
      );
      upsertAttemptWorkLog(host, node, ctx, mapErrorOutcome(nodeError, willRetry), nodeError);
      if (willRetry) {
        host.emitEvent('node.retried', {
          nodeId: node.id,
          executionKey,
          attemptKey,
          error: serializeError(nodeError),
          nextAttempt: attemptNo + 1,
        });
      } else {
        host.emitEvent('node.failed', {
          nodeId: node.id,
          executionKey,
          attemptKey,
          error: serializeError(nodeError),
        });
      }
      lastError = nodeError;
      if (!willRetry) {
        host.recordFatalError(nodeError);
        throw nodeError;
      }
      priorErrorFeedback = `${nodeError.code}: ${nodeError.message}`;
      if (policy.backoffMs > 0) await sleep(policy.backoffMs);
      attemptNo += 1;
    }
  }
}

// ---------------------------------------------------------------------------
// Version, state & staging helpers
// ---------------------------------------------------------------------------

function truncateText(text: string, max = 20000): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n...(已截断)`;
}

const READ_FILE_MAX_CHARS = 20_000;
// UTF-8 uses at most 4 bytes per code point; +4 guarantees more than 20k chars
// so truncateText always sees and reports the cut.
const READ_FILE_MAX_BYTES = READ_FILE_MAX_CHARS * 4 + 4;

function resolveBaseVersion(host: NodeRuntimeHost, node: NodeSpec, state: WorkflowState): string | undefined {
  if (node.type === 'agent' && node.config?.baseVersion !== undefined) {
    const key = node.config.baseVersion;
    const explicit = readVersionRef(state[key]);
    if (explicit === undefined) {
      throw new ContractError(
        `节点 "${node.id}" 的 config.baseVersion state.${key} 未提供版本引用`,
      );
    }
    return explicit;
  }
  const refs: string[] = [];
  const inputs = 'inputs' in node && node.inputs !== undefined ? node.inputs : [];
  for (const key of inputs) {
    const ref = readVersionRef(state[key]);
    if (ref !== undefined) refs.push(ref);
  }
  if (refs.length > 0) {
    const numeric = refs
      .map((ref) => ({ ref, match: /^code_v(\d+)$/.exec(ref) }))
      .filter((entry): entry is { ref: string; match: RegExpExecArray } => entry.match !== null)
      .sort((a, b) => Number(b.match[1]) - Number(a.match[1]));
    return numeric[0]?.ref ?? refs[refs.length - 1]!;
  }
  for (const key of ['code_v1', 'code_ref', 'code_version', 'code_input']) {
    const ref = readVersionRef(state[key]);
    if (ref !== undefined) return ref;
  }
  if (node.type === 'agent' && (node.role === 'reviewer' || node.role === 'fixer')) {
    return host.versions.latestVersion()?.versionName;
  }
  return undefined;
}


function verifyBaseVersionStateRef(
  host: NodeRuntimeHost,
  node: NodeSpec,
  state: WorkflowState,
  baseVersion: string | undefined,
): void {
  if (baseVersion === undefined) return;
  const inputs = 'inputs' in node && node.inputs !== undefined ? node.inputs : [];
  const keys = [...inputs];
  if (
    node.type === 'agent' &&
    node.config?.baseVersion !== undefined &&
    !keys.includes(node.config.baseVersion)
  ) {
    keys.push(node.config.baseVersion);
  }
  for (const key of keys) {
    const value = state[key];
    if (!isRecord(value) || value.kind !== 'version' || value.ref !== baseVersion) continue;
    let row: ReturnType<VersionStore['getVersionRow']>;
    let disk: ReturnType<VersionStore['readVersion']>;
    try {
      row = host.versions.getVersionRow(baseVersion);
      disk = host.versions.readVersion(baseVersion);
    } catch (error) {
      throw new ContractError(
        `state.${key} 引用的版本 ${baseVersion} 校验失败：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const fingerprint = row?.fingerprint ?? disk?.manifest.fingerprint;
    if (fingerprint === undefined) continue;
    if (typeof value.sha256 === 'string' && value.sha256.length > 0) {
      if (value.sha256 !== fingerprint) {
        throw new ContractError(
          `state.${key} 引用的版本 ${baseVersion} sha256 与磁盘 manifest 不一致（${value.sha256} != ${fingerprint}）`,
        );
      }
    } else {
      // Without a state-provided sha256, still verify the version's DB row
      // fingerprint matches the on-disk manifest (no silent skip).
      if (row !== undefined && disk === undefined) {
        throw new ContractError(
          `state.${key} 引用的版本 ${baseVersion} 在磁盘缺少版本目录（索引指纹 ${row.fingerprint}）`,
        );
      }
      if (row !== undefined && disk !== undefined && row.fingerprint !== disk.manifest.fingerprint) {
        throw new ContractError(
          `state.${key} 引用的版本 ${baseVersion} 索引指纹与磁盘 manifest 不一致（${row.fingerprint} != ${disk.manifest.fingerprint}）`,
        );
      }
    }
  }
}

/**
 * Copies a child version referenced by subworkflow output into the parent run
 * workspace so downstream parent nodes can resolve it. Reuses an existing
 * parent version with the same name/fingerprint, otherwise allocates the next
 * free code_vN name.
 */
function materializeChildVersionOutput(
  host: NodeRuntimeHost,
  child: ChildRunResult,
  value: unknown,
): unknown {
  if (!isRecord(value) || value.kind !== 'version' || typeof value.ref !== 'string') return value;
  const sourceVersion = value.ref;
  const expectedSha = typeof value.sha256 === 'string' ? value.sha256 : undefined;
  const hasParentVersion = (name: string): boolean => {
    if (host.versions.getVersionRow(name) !== undefined) return true;
    try {
      return host.versions.readVersion(name) !== undefined;
    } catch {
      return false;
    }
  };
  const existingParent = (() => {
    try {
      return host.versions.readVersion(sourceVersion);
    } catch {
      return undefined;
    }
  })();
  if (existingParent !== undefined) {
    if (expectedSha === undefined || existingParent.manifest.fingerprint === expectedSha) {
      return { ...value, sha256: existingParent.manifest.fingerprint };
    }
  }
  // Crash replay after copying under another name: reuse any parent version with the same content.
  let sourceFingerprint = expectedSha;
  if (sourceFingerprint === undefined) {
    try {
      const sourceStore = new VersionStore({
        runDir: path.join(host.runsRoot, child.runId),
        runId: child.runId,
        owner: host.owner,
      });
      sourceFingerprint = sourceStore.readVersion(sourceVersion)?.manifest.fingerprint;
    } catch {
      sourceFingerprint = undefined;
    }
  }
  if (sourceFingerprint !== undefined) {
    const sameContent = host.versions
      .listVersions()
      .find((row) => row.fingerprint === sourceFingerprint);
    if (sameContent !== undefined) {
      return { ...value, ref: sameContent.versionName, sha256: sameContent.fingerprint };
    }
  }
  let targetName = sourceVersion;
  if (hasParentVersion(targetName)) {
    let max = 0;
    for (const row of host.versions.listVersions()) {
      if (row.versionNo !== null) max = Math.max(max, row.versionNo);
    }
    const numeric = /^code_v(\d+)$/.exec(sourceVersion);
    if (numeric !== null) max = Math.max(max, Number(numeric[1]));
    let next = max + 1;
    while (hasParentVersion(`code_v${next}`)) next += 1;
    targetName = `code_v${next}`;
  }
  try {
    const seeded = host.versions.seedVersionFromDir({
      sourceRunDir: path.join(host.runsRoot, child.runId),
      sourceVersion,
      targetName,
    });
    return { ...value, ref: seeded.versionName, sha256: seeded.fingerprint };
  } catch (error) {
    throw new NodeExecutionError(
      'fatal',
      'subworkflow_version_missing',
      `子工作流 ${child.runId} 的版本 ${sourceVersion} 无法复制到父 run：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Deterministic child run id per (parent run, node, execution, attempt) so
 * crash replay reuses the existing child run instead of duplicating side effects.
 */
function subworkflowChildRunId(
  host: NodeRuntimeHost,
  nodeId: string,
  executionNo: number,
  attemptNo: number,
): string {
  const dateMatch = /^r-(\d{8})-[a-f0-9]{4}$/.exec(host.runId);
  const date = dateMatch?.[1] ?? new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = sha256Hex(
    `subworkflow|${host.runId}|${nodeId}|${executionNo}|${attemptNo}`,
  ).slice(0, 4);
  return `r-${date}-${suffix}`;
}

function hashTextContent(content: string | undefined): string | null {
  return content === undefined ? null : sha256Buffer(Buffer.from(content, 'utf8'));
}

function planStagingToolReplay(
  workspace: AttemptWorkspace,
  toolName: string,
  args: Record<string, unknown>,
): readonly StagingFileHashPlan[] | undefined {
  try {
    if (toolName === 'edit_file') {
      const filePath = String(args.path);
      const current = workspace.read(filePath);
      const oldText = String(args.oldText);
      const newText = String(args.newText);
      if (!current.includes(oldText)) return undefined;
      const next =
        args.replaceAll === true
          ? current.split(oldText).join(newText)
          : current.replace(oldText, () => newText);
      return [
        {
          path: filePath,
          beforeHash: hashTextContent(current),
          afterHash: hashTextContent(next)!,
        },
      ];
    }
    if (toolName === 'apply_patch') {
      return workspace.planPatch(String(args.patch));
    }
  } catch {
    // Planning is best-effort: the real execution still reports the failure.
    return undefined;
  }
  return undefined;
}

function extractStagingReplayFiles(intent: unknown): readonly StagingFileHashPlan[] | undefined {
  if (!isRecord(intent)) return undefined;
  const raw = intent.stagingFiles;
  if (!Array.isArray(raw)) return undefined;
  const plans: StagingFileHashPlan[] = [];
  for (const entry of raw) {
    if (
      !isRecord(entry) ||
      typeof entry.path !== 'string' ||
      typeof entry.afterHash !== 'string' ||
      !(entry.beforeHash === null || typeof entry.beforeHash === 'string')
    ) {
      return undefined;
    }
    plans.push({
      path: entry.path,
      beforeHash: entry.beforeHash as string | null,
      afterHash: entry.afterHash,
    });
  }
  return plans;
}

function resolveCommandCwd(stagingDir: string, rawCwd: unknown): string {
  const root = path.resolve(stagingDir);
  if (rawCwd === undefined) return root;
  const text = String(rawCwd);
  if (text.trim().length === 0) throw new Error('run_command: cwd 不能为空');
  if (
    path.isAbsolute(text) ||
    /^[A-Za-z]:/.test(text) ||
    text.startsWith('/') ||
    text.startsWith('\\')
  ) {
    throw new Error('run_command: cwd 必须是 staging 工作根内的相对路径');
  }
  const resolved = path.resolve(root, text);
  const relative = path.relative(root, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('run_command: cwd 越出 staging 工作根');
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`run_command: cwd 目录不存在：${text}`);
  }
  if (!stat.isDirectory()) throw new Error(`run_command: cwd 不是目录：${text}`);
  try {
    const realRoot = fs.realpathSync(root);
    const realResolved = fs.realpathSync(resolved);
    const realRelative = path.relative(realRoot, realResolved);
    if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
      throw new Error('run_command: cwd 越出 staging 工作根');
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('越出 staging')) throw error;
  }
  return resolved;
}

const COMMAND_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ readonly exitCode: number; readonly output: string; readonly timedOut: boolean }> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve({ exitCode: 130, output: '命令已取消', timedOut: false });
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, {
        shell: true,
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        exitCode: 1,
        output: `命令启动失败：${error instanceof Error ? error.message : String(error)}`,
        timedOut: false,
      });
      return;
    }
    let output = '';
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const append = (chunk: Buffer | string): void => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (output.length >= COMMAND_MAX_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const remaining = COMMAND_MAX_OUTPUT_BYTES - output.length;
      if (text.length > remaining) {
        output += text.slice(0, remaining);
        truncated = true;
      } else {
        output += text;
      }
    };
    const finish = (exitCode: number, prefix?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      let text = prefix !== undefined ? `${prefix}\n${output}` : output;
      if (truncated) text = `${text}\n...(输出已截断)`;
      resolve({ exitCode, output: text, timedOut });
    };
    const onAbort = (): void => {
      try {
        child.kill();
      } catch {
        // best-effort kill on abort
      }
      finish(130, '命令已取消');
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // best-effort kill on timeout
      }
      finish(124, `命令执行超时（${timeoutMs}ms）`);
    }, timeoutMs);
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    signal.addEventListener('abort', onAbort, { once: true });
    child.on('error', (error) => {
      finish(1, `命令执行失败：${error.message}`);
    });
    child.on('close', (code) => {
      if (timedOut) {
        finish(124, `命令执行超时（${timeoutMs}ms）`);
      } else if (signal.aborted) {
        finish(130, '命令已取消');
      } else {
        finish(code ?? (output.length > 0 ? 1 : 0));
      }
    });
  });
}

async function executeStagingTool(
  host: NodeRuntimeHost,
  toolName: string,
  args: Record<string, unknown>,
  workspace: AttemptWorkspace,
  replayFiles?: readonly StagingFileHashPlan[],
  toolSignal?: AbortSignal,
): Promise<ToolResult> {
  switch (toolName) {
    case 'read_file': {
      const filePath = String(args.path);
      // Bound the read before truncating so oversized staging files (e.g. from
      // run_command) are never loaded fully into memory, including ranged reads.
      const bounded = workspace.readLimited(filePath, READ_FILE_MAX_BYTES);
      if (typeof args.startLine === 'number' || typeof args.endLine === 'number') {
        const lines = bounded.text.split('\n');
        const start = Math.max(1, typeof args.startLine === 'number' ? args.startLine : 1);
        const end = Math.min(
          lines.length,
          typeof args.endLine === 'number' ? args.endLine : lines.length,
        );
        const selected = start > lines.length || end < start ? '' : lines.slice(start - 1, end).join('\n');
        const suffix = bounded.truncated
          ? `\n...(文件过大，仅读取前 ${READ_FILE_MAX_BYTES} 字节；请用 grep 或缩小行号范围)`
          : '';
        return { ok: true, content: truncateText(`${selected}${suffix}`) };
      }
      return { ok: true, content: truncateText(bounded.text) };
    }
    case 'write_file': {
      const filePath = String(args.path);
      const existed = workspace.listFiles().includes(filePath.replace(/\\/g, '/'));
      workspace.write(filePath, String(args.content));
      return {
        ok: true,
        content: `已写入 ${filePath}`,
        metadata: { files: [{ path: filePath, kind: existed ? 'update' : 'create' }] },
      };
    }
    case 'edit_file': {
      const filePath = String(args.path);
      const oldText = String(args.oldText);
      const newText = String(args.newText);
      const replayPlan = replayFiles?.find((plan) => plan.path === filePath);
      let current: string | undefined;
      try {
        current = workspace.read(filePath);
      } catch {
        current = undefined;
      }
      if (replayPlan !== undefined) {
        const currentHash = hashTextContent(current);
        if (currentHash === replayPlan.afterHash) {
          return {
            ok: true,
            content: `已编辑 ${filePath}（检测到已应用）`,
            metadata: { files: [{ path: filePath, kind: 'update' }] },
          };
        }
        if (currentHash !== replayPlan.beforeHash) {
          throw new Error(`edit_file: 重放时文件内容与记录的修改前后哈希均不匹配（${filePath}）`);
        }
      }
      try {
        workspace.edit(filePath, oldText, newText, args.replaceAll === true);
      } catch (error) {
        // Legacy journal rows without recorded hashes still fall back to the
        // conservative "old text gone, new text present" heuristic.
        if (replayPlan === undefined) {
          let currentAfter: string | undefined;
          try {
            currentAfter = workspace.read(filePath);
          } catch {
            currentAfter = undefined;
          }
          if (
            currentAfter !== undefined &&
            !currentAfter.includes(oldText) &&
            (newText.length === 0 || currentAfter.includes(newText))
          ) {
            return {
              ok: true,
              content: `已编辑 ${filePath}（检测到已应用）`,
              metadata: { files: [{ path: filePath, kind: 'update' }] },
            };
          }
        }
        throw error;
      }
      return {
        ok: true,
        content: `已编辑 ${filePath}`,
        metadata: { files: [{ path: filePath, kind: 'update' }] },
      };
    }
    case 'apply_patch': {
      const patchText = String(args.patch);
      // Deletion capability is never exposed to agent patches; parsed diff
      // sections (not header text) decide whether a patch deletes a file.
      const touched = workspace.applyPatch(patchText, {
        allowDeletion: false,
        ...(replayFiles !== undefined ? { replay: replayFiles } : {}),
      });
      return {
        ok: true,
        content: `已应用补丁：${touched.join(', ')}`,
        metadata: { files: touched.map((filePath) => ({ path: filePath, kind: 'update' as const })) },
      };
    }
    case 'glob': {
      const pattern = typeof args.path === 'string' && args.path.length > 0
        ? `${args.path.replace(/\\/g, '/').replace(/\/$/, '')}/${String(args.pattern)}`
        : String(args.pattern);
      const matches = workspace.glob(pattern);
      return { ok: true, content: matches.join('\n') };
    }
    case 'grep': {
      const matches = workspace.grep(String(args.pattern), {
        ...(typeof args.path === 'string' ? { pathPrefix: args.path.replace(/\\/g, '/') } : {}),
        ...(typeof args.glob === 'string' ? { glob: args.glob } : {}),
        ...(typeof args.maxResults === 'number' ? { maxResults: args.maxResults } : {}),
      });
      return {
        ok: true,
        content: truncateText(matches.map((m) => `${m.path}:${m.line}: ${m.text}`).join('\n')),
      };
    }
    case 'run_command': {
      if (host.disableExec === true) {
        return { ok: false, content: '错误：run_command 在当前运行中被禁用（--no-exec）' };
      }
      workspace.ensure();
      const command = String(args.command);
      const cwd = resolveCommandCwd(workspace.stagingDir, args.cwd);
      const requestedTimeout =
        typeof args.timeoutMs === 'number'
          ? args.timeoutMs
          : host.defaultCommandTimeoutMs ?? 30_000;
      const boundedTimeout = Number.isFinite(requestedTimeout)
        ? Math.floor(requestedTimeout)
        : 30_000;
      const timeoutMs = Math.min(MAX_COMMAND_TIMEOUT_MS, Math.max(1, boundedTimeout));
      const signals = [host.signal, ...(toolSignal !== undefined ? [toolSignal] : [])];
      const effectiveSignal =
        signals.length > 1 ? AbortSignal.any(signals) : (signals[0] ?? new AbortController().signal);
      const result = await runShellCommand(command, cwd, timeoutMs, effectiveSignal);
      return {
        ok: result.exitCode === 0 && !result.timedOut,
        content: truncateText(
          result.output.length > 0 ? result.output : `exitCode=${result.exitCode}`,
        ),
        metadata: { exitCode: result.exitCode },
      };
    }
    case 'memory_search': {
      return { ok: false, content: '错误：memory_search 当前不可用（角色记忆钩子未配置）' };
    }
    case 'remember': {
      return { ok: false, content: '错误：remember 当前不可用（角色记忆钩子未配置）' };
    }
    default:
      return { ok: false, content: `错误：工具 "${toolName}" 不支持在 agent 节点中直接调用` };
  }
}

async function proposeSpecPatchTool(
  host: NodeRuntimeHost,
  node: NodeSpec,
  ctx: NodeAttemptContext,
  args: Record<string, unknown>,
): Promise<{ readonly result: ToolResult; readonly details: Record<string, unknown> }> {
  const baseRevisionId = String(args.baseRevisionId);
  try {
    const proposal = await proposeSpecPatch(
      host.owner,
      {
        workflowId: host.spec.id,
        baseRevisionId,
        patch: args.patch,
        rationale: String(args.rationale),
        actor: ctx.role ?? node.id,
        runId: host.runId,
        nodeId: node.id,
      },
      {
        approvalPolicy: host.specPatchApprovalPolicy ?? 'explicit',
        autoApprove: host.autoApproveSpecPatches === true,
        interactionMode: host.interactionMode,
        approvalProvider: async (request) => {
          const provided = await host.approvalProvider({
            kind: 'spec_patch',
            runId: host.runId,
            nodeId: node.id,
            prompt: request.prompt,
            payload: request,
          });
          return {
            decision: provided.decision,
            ...(provided.reason !== undefined ? { reason: provided.reason } : {}),
            ...(provided.actor !== undefined ? { actor: provided.actor } : {}),
            ...(provided.preserveRevision === true ? { preserveRevision: true } : {}),
          };
        },
        emitEvent: (type, data) => host.emitEvent(type, data),
        ...(host.knownTemplates !== undefined ? { knownTemplates: host.knownTemplates } : {}),
      },
    );
    const details: Record<string, unknown> = {
      ok: proposal.ok,
      status: proposal.status,
      revisionId: proposal.revisionId,
      ...(proposal.diff !== undefined ? { diff: proposal.diff } : {}),
      ...(proposal.reason !== undefined ? { reason: proposal.reason } : {}),
      ...(proposal.errors !== undefined ? { errors: proposal.errors } : {}),
    };
    ctx.decisions.push({
      kind: 'spec.patch',
      detail: `revision=${proposal.revisionId} base=${baseRevisionId} status=${proposal.status}`,
      outcome: proposal.status,
      ...(proposal.reason !== undefined ? { reason: proposal.reason } : {}),
    });
    const content = JSON.stringify(details);
    if (proposal.status === 'rejected') {
      return {
        result: {
          ok: false,
          content: `错误：Spec 补丁被拒绝：${proposal.reason ?? 'unknown'}\n${content}`,
          metadata: { details },
        },
        details,
      };
    }
    return {
      result: {
        ok: true,
        content:
          proposal.status === 'proposed'
            ? `Spec 补丁已提交，等待审批：${content}`
            : `Spec 补丁已批准：${content}`,
        metadata: { details },
      },
      details,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof SpecPatchError ? error.code : 'spec_patch_error';
    ctx.decisions.push({
      kind: 'spec.patch',
      detail: `base=${baseRevisionId}`,
      outcome: 'error',
      reason: message,
    });
    return {
      result: {
        ok: false,
        content: `错误：Spec 补丁提案失败（${code}）：${message}`,
      },
      details: { ok: false, status: 'error', code, errors: [message] },
    };
  }
}

function preflightStagingToolCall(
  workspace: AttemptWorkspace,
  toolName: string,
  args: Record<string, unknown>,
): string | undefined {
  try {
    if (toolName === 'write_file') {
      workspace.checkWrite(String(args.path), String(args.content));
    } else if (toolName === 'edit_file') {
      if (String(args.oldText).length === 0) return '错误：edit_file: oldText 不能为空';
      const bytes = Buffer.byteLength(String(args.newText), 'utf8');
      if (bytes > workspace.store.limits.maxFileBytes) {
        return `错误：文件大小 ${bytes} 超过单文件限额 ${workspace.store.limits.maxFileBytes}`;
      }
    }
  } catch (error) {
    return `错误：${error instanceof Error ? error.message : String(error)}`;
  }
  return undefined;
}

function createAttemptToolHandler(
  host: NodeRuntimeHost,
  node: NodeSpec,
  ctx: NodeAttemptContext,
  workspace: AttemptWorkspace,
  definition: RegisteredToolDefinition,
  role: RoleSpec,
): NonNullable<ToolDefinition['execute']> {
  const override = host.toolOverrides?.[definition.name];
  const replayFilesByCallId = new Map<string, readonly StagingFileHashPlan[]>();
  const baseHandler: NonNullable<ToolDefinition['execute']> = override
    ? async (args, toolCtx) => override(args, toolCtx)
    : async (args, toolCtx) => {
        if ((MEMORY_TOOL_NAMES as readonly string[]).includes(definition.name)) {
          if (host.memoryHooks === undefined) {
            return { ok: false, content: `错误：${definition.name} 需要角色记忆钩子` };
          }
          const scopeFields = resolveHookMemoryScope(host, role);
          if (definition.name === 'memory_search') {
            if (
              !roleMayUseMemoryTool(role.id, 'memory_search') ||
              !memoryReadAllowed(host, node, role)
            ) {
              return { ok: false, content: '错误：当前角色/节点未开启角色记忆读取（memory.read !== role）' };
            }
            if (scopeFields === undefined) {
              return { ok: false, content: '错误：缺少角色记忆作用域（sessionId/projectId）' };
            }
            const entries = await host.memoryHooks.search({
              role: role.id,
              query: String(args.query),
              ...(typeof args.topK === 'number' ? { topK: args.topK } : {}),
              runId: host.runId,
              nodeId: node.id,
              ...scopeFields,
            });
            for (const entry of entries) {
              if (!ctx.memoryRecalledIds.includes(entry.id)) ctx.memoryRecalledIds.push(entry.id);
            }
            ctx.decisions.push({
              kind: 'memory.search',
              detail: `hits=${entries.length} query=${String(args.query).slice(0, 120)}`,
              outcome: 'ok',
            });
            return { ok: true, content: JSON.stringify(entries) };
          }
          if (
            !roleMayUseMemoryTool(role.id, 'remember') ||
            !memoryWriteAllowed(host, node, role)
          ) {
            return { ok: false, content: '错误：当前节点未开启记忆写入（memory.write !== role）' };
          }
          if (scopeFields === undefined) {
            return { ok: false, content: '错误：缺少角色记忆作用域（sessionId/projectId）' };
          }
          const parsedCandidate = RoleMemoryCandidateSchema.safeParse(args);
          if (!parsedCandidate.success) {
            return {
              ok: false,
              content: `记忆候选被拒绝：${parsedCandidate.error.issues
                .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
                .join('; ')}`,
            };
          }
          if (looksLikeCompleteCode(parsedCandidate.data.content)) {
            return { ok: false, content: '记忆候选被拒绝：contains_code' };
          }
          // Stage the candidate; only a successful attempt commits it.
          ctx.pendingMemoryCandidates.push({ ...args });
          return {
            ok: true,
            content: '记忆候选已暂存，将在节点成功后提交',
          };
        }
        if (definition.name === 'propose_spec_patch') {
          const handled = await proposeSpecPatchTool(host, node, ctx, args);
          return handled.result;
        }
        return executeStagingTool(
          host,
          definition.name,
          args,
          workspace,
          replayFilesByCallId.get(toolCtx.callId),
          toolCtx.signal,
        );
      };
  return async (args, toolCtx) => {
    const parsedParams = definition.params.safeParse(args);
    if (!parsedParams.success) {
      const content = `错误：工具 "${definition.name}" 参数校验失败：${parsedParams.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`;
      appendToolMessageIfMissing(host, ctx, {
        role: 'tool',
        content,
        toolCallId: toolCtx.callId,
        name: definition.name,
      });
      return { ok: false, content };
    }
    const validatedArgs = parsedParams.data as Record<string, unknown>;
    // Reject over-limit staging writes before the write-ahead step intent
    // persists the full arguments (staging content/limits check is pure).
    if (override === undefined) {
      const preflight = preflightStagingToolCall(workspace, definition.name, validatedArgs);
      if (preflight !== undefined) {
        appendToolMessageIfMissing(host, ctx, {
          role: 'tool',
          content: preflight,
          toolCallId: toolCtx.callId,
          name: definition.name,
        });
        return { ok: false, content: preflight };
      }
    }
    const stepSeq = (ctx.stepSeq += 1);
    const callId = toolCtx.callId;
    const identity = {
      runId: host.runId,
      contextKey: ctx.contextKey,
      executionKey: ctx.executionKey,
      attemptKey: ctx.attemptKey,
      stepKind: 'tool',
      stepSeq,
      callId,
    };
    const requestFingerprint = sha256Canonical({ tool: definition.name, args: validatedArgs });
    const replayPlan =
      override === undefined
        ? planStagingToolReplay(workspace, definition.name, validatedArgs)
        : undefined;
    const { row, existing } = host.journal.recordIntent(identity, requestFingerprint, {
      tool: definition.name,
      args: validatedArgs,
      ...(replayPlan !== undefined ? { stagingFiles: replayPlan } : {}),
    });
    if (row.status === 'completed') {
      if (definition.sideEffect === 'external') ctx.externalSideEffectExecuted = true;
      if (definition.name === 'remember' && memoryWriteAllowed(host, node, role)) {
        const intent = row.intent as { readonly args?: Record<string, unknown> } | undefined;
        const candidate = intent?.args;
        if (
          candidate !== undefined &&
          !ctx.pendingMemoryCandidates.some(
            (existing) => canonicalJson(existing as JsonValue) === canonicalJson(candidate as JsonValue),
          )
        ) {
          ctx.pendingMemoryCandidates.push({ ...candidate });
        }
      }
      if (definition.name === 'memory_search') {
        const cached = row.result as ToolResult;
        try {
          const entries = JSON.parse(cached.content) as Array<{ id?: unknown }>;
          if (Array.isArray(entries)) {
            for (const entry of entries) {
              if (typeof entry.id === 'string' && !ctx.memoryRecalledIds.includes(entry.id)) {
                ctx.memoryRecalledIds.push(entry.id);
              }
            }
            ctx.decisions.push({
              kind: 'memory.search',
              detail: `hits=${entries.length} (replay)`,
              outcome: 'ok',
            });
          }
        } catch {
          // cached content is not a recall entry list; ignore
        }
      }
      if (definition.name === 'propose_spec_patch') {
        const cached = row.result as ToolResult;
        const details = cached.metadata?.details;
        if (isRecord(details)) {
          ctx.decisions.push({
            kind: 'spec.patch',
            detail: `revision=${String(details.revisionId ?? '')} status=${String(details.status ?? '')} (replay)`,
            outcome: String(details.status ?? 'replay'),
            ...(typeof details.reason === 'string' ? { reason: details.reason } : {}),
          });
        }
      }
      return row.result as ToolResult;
    }
    if (row.status === 'interrupted') {
      throw new NodeExecutionError(
        'fatal',
        'tool_interrupted',
        `工具 "${definition.name}" 的上一步意图未完成（interrupted），不自动重放`,
      );
    }
    if (row.status === 'failed') {
      throw new NodeExecutionError(
        'fatal',
        'tool_intent_failed',
        `工具 "${definition.name}" 的意图记录已失败，需显式重试`,
      );
    }
    if (existing && definition.sideEffect === 'external') {
      host.journal.markInterrupted(row.idempotencyKey, {
        code: 'tool_intent_interrupted',
        tool: definition.name,
      });
      throw new NodeExecutionError(
        'fatal',
        'tool_interrupted',
        `未完成的外部命令 "${definition.name}" 不自动重放，需要显式重试`,
      );
    }
    host.emitEvent('tool.started', {
      nodeId: node.id,
      attemptKey: ctx.attemptKey,
      callId,
      name: definition.name,
    });
    let toolReservation: ReturnType<BudgetPort['reserve']>;
    try {
      toolReservation = host.budget.reserve({
        kind: 'tool_rounds',
        amount: 1,
        idempotencyKey: `${row.idempotencyKey}:tool_round`,
      });
    } catch (error) {
      if (error instanceof BudgetExhaustedError) host.onBudgetExhausted(error);
      host.journal.markFailed(row.idempotencyKey, serializeError(error));
      throw error;
    }
    if (definition.sideEffect === 'external') {
      ctx.externalSideEffectExecuted = true;
    }
    const intentReplayFiles = existing
      ? extractStagingReplayFiles(row.intent) ?? replayPlan
      : replayPlan;
    if (intentReplayFiles !== undefined) {
      replayFilesByCallId.set(callId, intentReplayFiles);
    }
    let result: ToolResult;
    try {
      result = await baseHandler(validatedArgs, toolCtx);
    } catch (error) {
      if (error instanceof CrashSignalError || isGraphInterrupt(error)) {
        if (toolReservation.status === 'held') {
          try {
            host.budget.release(toolReservation.id);
          } catch {
            // best-effort release before propagating a crash/interrupt
          }
        }
        throw error;
      }
      result = {
        ok: false,
        content: `错误：${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      replayFilesByCallId.delete(callId);
    }
    let toolBudgetError: BudgetExhaustedError | undefined;
    const toolMessage: ChatMessage = {
      role: 'tool',
      content: result.content,
      toolCallId: callId,
      name: definition.name,
    };
    host.owner.transaction(() => {
      if (toolReservation.status === 'held') {
        try {
          host.budget.settle(toolReservation.id, 1);
        } catch (error) {
          if (error instanceof BudgetExhaustedError) toolBudgetError = error;
          else throw error;
        }
      }
      host.journal.completeStep(row.idempotencyKey, result);
      appendAttemptMessageRow(host, ctx, toolMessage);
      refreshContextProgress(host, ctx);
    });
    host.emitEvent('tool.completed', {
      nodeId: node.id,
      attemptKey: ctx.attemptKey,
      callId,
      name: definition.name,
      status: result.ok ? 'ok' : 'error',
    });
    host.testHooks?.afterStep?.('tool', row.idempotencyKey);
    if (toolBudgetError !== undefined) {
      host.onBudgetExhausted(toolBudgetError);
      throw toolBudgetError;
    }
    return result;
  };
}

// ---------------------------------------------------------------------------
// Journaled LLM and approvals
// ---------------------------------------------------------------------------

interface CapturedPrefix {
  readonly rolePrefixFingerprint: string;
  readonly requestPrefixFingerprint: string;
  readonly epochNo: number;
  readonly tokenCount: number;
}

function extractCapturedPrefix(intent: unknown): CapturedPrefix | undefined {
  if (intent === null || typeof intent !== 'object') return undefined;
  const prefix = (intent as { prefix?: unknown }).prefix;
  if (prefix === null || typeof prefix !== 'object') return undefined;
  const record = prefix as Record<string, unknown>;
  if (
    typeof record.rolePrefixFingerprint !== 'string' ||
    typeof record.requestPrefixFingerprint !== 'string' ||
    typeof record.epochNo !== 'number' ||
    typeof record.tokenCount !== 'number'
  ) {
    return undefined;
  }
  return {
    rolePrefixFingerprint: record.rolePrefixFingerprint,
    requestPrefixFingerprint: record.requestPrefixFingerprint,
    epochNo: record.epochNo,
    tokenCount: record.tokenCount,
  };
}

function extractIntentMessageCount(intent: unknown): number | undefined {
  if (intent === null || typeof intent !== 'object') return undefined;
  const record = intent as { messageCount?: unknown; messages?: unknown };
  if (
    typeof record.messageCount === 'number' &&
    Number.isInteger(record.messageCount) &&
    record.messageCount > 0
  ) {
    return record.messageCount;
  }
  if (Array.isArray(record.messages) && record.messages.length > 0) {
    return record.messages.length;
  }
  return undefined;
}

function createJournaledChatModel(
  host: NodeRuntimeHost,
  base: ChatModelPort,
  ctx: NodeAttemptContext,
  options: {
    readonly systemPrompt: string;
    readonly tools: readonly ToolDefinition[];
    readonly model: string;
  },
): ChatModelPort {
  let callIndex = 0;
  const activeToolCallIds = new Set<string>();
  const trackResponseToolCalls = (response: ChatModelResponse): void => {
    for (const call of response.toolCalls ?? []) activeToolCallIds.add(call.id);
  };
  const captureModelOutput = (response: ChatModelResponse): void => {
    // The latest model response owns the WorkLog output excerpt; an empty
    // final content clears any earlier tool-call-round text.
    ctx.lastModelText = response.content.length > 0 ? response.content : undefined;
    ctx.lastModelReasoning =
      response.reasoning !== undefined && response.reasoning.length > 0
        ? response.reasoning
        : undefined;
  };

  interface PreparedCall {
    readonly row: { readonly idempotencyKey: string };
    readonly effectiveMessages: ChatMessage[];
    readonly effectivePrefix: CapturedPrefix;
    readonly recordUsage: (response: ChatModelResponse, prefix: CapturedPrefix) => void;
  }

  type PreparedCallResult =
    | { readonly kind: 'cached'; readonly response: ChatModelResponse }
    | ({
        readonly kind: 'call';
        readonly reservation: ReturnType<BudgetPort['reserve']>;
      } & PreparedCall);

  /**
   * Shared pre-call path for invoke/stream: compacts context, syncs tool
   * messages, records the write-ahead step intent and returns either a
   * journaled cached response (replay) or a reserved in-flight model call.
   */
  const prepareCall = (messages: readonly ChatMessage[]): PreparedCallResult => {
    // Compaction may open a fresh epoch before every model call.
    maybeCompactContext(host, ctx);
    syncToolMessagesFromRequest(host, ctx, messages, activeToolCallIds);
    const stepSeq = (ctx.stepSeq += 1);
    const callId = `llm:${stepSeq}`;
    const identity = {
      runId: host.runId,
      contextKey: ctx.contextKey,
      executionKey: ctx.executionKey,
      attemptKey: ctx.attemptKey,
      stepKind: 'llm',
      stepSeq,
      callId,
    };
    const buildPromptState = (): PromptState =>
      promptStateFor(host, ctx.contextKey, ctx.epochNo, ctx.rolePrefixFingerprint);
    const promptState = buildPromptState();
    verifyPromptStateMatchesEpoch(host, ctx, promptState);
    const effectivePrefix: CapturedPrefix = {
      rolePrefixFingerprint: ctx.rolePrefixFingerprint,
      requestPrefixFingerprint: promptState.requestPrefixFingerprint,
      epochNo: ctx.epochNo,
      tokenCount: promptState.tokenCount,
    };
    // On crash replay, later steps of the same attempt may already have appended
    // rows to the epoch; reconstruct the request prefix this step originally
    // sent (including system prompt) so legitimate replays keep the same
    // fingerprint while drift inside that prefix still fails loudly.
    const existingStep = host.journal.getByIdempotencyKey(stepIdempotencyKey(identity));
    const storedMessageCount = extractIntentMessageCount(existingStep?.intent);
    const promptRows =
      storedMessageCount !== undefined && storedMessageCount > 0
        ? promptState.messages.slice(0, Math.max(0, storedMessageCount - 1))
        : promptState.messages;
    const effectiveMessages: ChatMessage[] = [
      { role: 'system', content: options.systemPrompt },
      ...promptRows.map((messageRow) => decodeMessageRow(messageRow)),
    ];
    // Fingerprint the actually sent request (systemPrompt + tools + persisted
    // promptState messages), not the H1 runtime's raw messages argument.
    const requestFingerprint = sha256CanonicalJson({
      systemPrompt: options.systemPrompt,
      tools: canonicalToolSchemas(
        options.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        })),
      ),
      messages: effectiveMessages.map((message) => canonicalMessageRecord(message)),
    });
    const { row } = host.journal.recordIntent(identity, requestFingerprint, {
      messages: effectiveMessages.map((message) => canonicalMessageRecord(message)),
      messageCount: effectiveMessages.length,
      prefix: effectivePrefix,
    });
    const recordUsage = (
      response: ChatModelResponse,
      prefix: CapturedPrefix,
    ): void => {
      const usage = normalizeCallUsage(response.usage);
      const entry: WorkLogUsageEntry = {
        callIndex,
        model: options.model,
        input: usage.inputTokens,
        output: usage.outputTokens,
        ...(usage.cachedTokens !== undefined ? { cachedTokens: usage.cachedTokens } : {}),
        ...(usage.cacheHitRate !== undefined ? { cacheHitRate: usage.cacheHitRate } : {}),
        prefixFingerprint: prefix.requestPrefixFingerprint,
        contextKey: ctx.contextKey,
        executionKey: ctx.executionKey,
        attemptKey: ctx.attemptKey,
        epochNo: prefix.epochNo,
        ...(ctx.role !== undefined ? { role: ctx.role } : {}),
        rolePrefixFingerprint: prefix.rolePrefixFingerprint,
        requestPrefixFingerprint: prefix.requestPrefixFingerprint,
      };
      ctx.usageEntries.push(entry);
    };
    if (row.status === 'completed') {
      const cached = row.result as ChatModelResponse;
      trackResponseToolCalls(cached);
      const cachedPrefix = extractCapturedPrefix(row.intent) ?? effectivePrefix;
      recordUsage(cached, cachedPrefix);
      captureModelOutput(cached);
      callIndex += 1;
      return { kind: 'cached', response: cached };
    }
    if (row.status === 'failed' || row.status === 'interrupted') {
      throw new NodeExecutionError(
        'fatal',
        'replay_prefix_drift',
        `LLM 步骤 ${row.idempotencyKey} 状态为 ${row.status}，不能自动重放`,
      );
    }
    const estimate = Math.max(
      1,
      host.core.context.estimateTokens(
        effectiveMessages.map((message) => message.content).join('\n'),
      ) + 64,
    );
    const reservation = host.budget.reserve({
      kind: 'tokens',
      amount: estimate,
      idempotencyKey: `${row.idempotencyKey}:tokens`,
    });
    return {
      kind: 'call',
      row,
      effectiveMessages,
      effectivePrefix,
      recordUsage,
      reservation,
    };
  };

  const releaseReservation = (
    reservation: ReturnType<BudgetPort['reserve']>,
  ): void => {
    if (reservation.status === 'held') {
      try {
        host.budget.release(reservation.id);
      } catch {
        // best-effort release
      }
    }
  };

  /** Settles budget, completes the journal step and records the assistant message once. */
  const finishCall = (
    prepared: PreparedCall,
    reservation: ReturnType<BudgetPort['reserve']>,
    response: ChatModelResponse,
  ): ChatModelResponse => {
    const normalizedResponse: ChatModelResponse = {
      ...response,
      usage: normalizeCallUsage(response.usage),
    };
    const normalizedUsage = normalizedResponse.usage;
    const actual = (normalizedUsage?.inputTokens ?? 0) + (normalizedUsage?.outputTokens ?? 0);
    trackResponseToolCalls(normalizedResponse);
    captureModelOutput(normalizedResponse);
    let budgetError: BudgetExhaustedError | undefined;
    const assistantMessage: ChatMessage = {
      role: 'assistant',
      content: normalizedResponse.content,
      ...(normalizedResponse.toolCalls !== undefined && normalizedResponse.toolCalls.length > 0
        ? { toolCalls: normalizedResponse.toolCalls }
        : {}),
    };
    host.owner.transaction(() => {
      if (reservation.status === 'held') {
        try {
          host.budget.settle(reservation.id, actual);
        } catch (error) {
          if (error instanceof BudgetExhaustedError) budgetError = error;
          else throw error;
        }
      }
      host.journal.completeStep(prepared.row.idempotencyKey, normalizedResponse);
      appendAttemptMessageRow(host, ctx, assistantMessage);
      refreshContextProgress(host, ctx);
    });
    prepared.recordUsage(normalizedResponse, prepared.effectivePrefix);
    callIndex += 1;
    host.testHooks?.afterStep?.('llm', prepared.row.idempotencyKey);
    if (budgetError !== undefined) {
      host.onBudgetExhausted(budgetError);
      throw budgetError;
    }
    return normalizedResponse;
  };

  const invoke = async (
    messages: readonly ChatMessage[],
    invokeOptions: { readonly signal?: AbortSignal } = {},
  ): Promise<ChatModelResponse> => {
    const prepared = prepareCall(messages);
    if (prepared.kind === 'cached') return prepared.response;
    let response: ChatModelResponse;
    try {
      response = await base.invoke(prepared.effectiveMessages, invokeOptions);
    } catch (error) {
      releaseReservation(prepared.reservation);
      throw error;
    }
    return finishCall(prepared, prepared.reservation, response);
  };

  return {
    modelRef: base.modelRef,
    model: base.model,
    invoke,
    async *stream(messages, invokeOptions = {}) {
      const prepared = prepareCall(messages);
      if (prepared.kind === 'cached') {
        // Replayed step: no provider call and no replayed ephemeral deltas.
        yield { type: 'done', response: prepared.response };
        return;
      }
      let response: ChatModelResponse | undefined;
      let completed = false;
      let released = false;
      const releaseOnce = (): void => {
        if (released) return;
        released = true;
        releaseReservation(prepared.reservation);
      };
      try {
        for await (const event of base.stream(prepared.effectiveMessages, invokeOptions)) {
          if (event.type === 'done') {
            response = event.response;
          } else {
            yield event;
          }
        }
        if (response === undefined) {
          throw new NodeExecutionError('retryable', 'stream_incomplete', '模型流未返回最终响应');
        }
        completed = true;
      } catch (error) {
        releaseOnce();
        throw error;
      } finally {
        // Consumer cancelled the generator before the stream finished.
        if (!completed) releaseOnce();
      }
      yield { type: 'done', response: finishCall(prepared, prepared.reservation, response) };
    },
  };
}

function createAttemptApprovalHandler(
  host: NodeRuntimeHost,
  node: NodeSpec,
  ctx: NodeAttemptContext,
): ApprovalHandler {
  return async (request) => {
    const approval = host.approvals.getOrCreate({
      runId: host.runId,
      nodeId: node.id,
      executionNo: ctx.executionNo,
      attemptNo: ctx.attemptNo,
      toolCallId: request.toolCallId,
      kind: 'tool',
      payload: {
        tool: request.tool,
        args: request.args,
        ...(request.kind !== undefined ? { kind: request.kind } : {}),
        ...(request.risk !== undefined ? { risk: request.risk } : {}),
      },
    });
    if (!ctx.approvalIds.includes(approval.id)) ctx.approvalIds.push(approval.id);
    if (approval.status !== 'pending' && approval.decision !== undefined) {
      return {
        allow: approval.decision.decision === 'approve',
        ...(approval.decision.reason !== undefined ? { reason: approval.decision.reason } : {}),
        decidedBy: approval.decision.actor === 'system' ? 'non_interactive' : 'policy',
      };
    }
    host.emitEvent('approval.requested', {
      approvalId: approval.id,
      kind: 'tool',
      nodeId: node.id,
      tool: request.tool,
      callId: request.toolCallId,
    });
    let answer: { decision: 'approve' | 'deny'; reason?: string; actor?: string };
    if (host.interactionMode === 'non_interactive') {
      answer = { decision: 'deny', reason: 'non_interactive', actor: 'system' };
    } else if (host.autoApproveApprovals === true) {
      answer = { decision: 'approve', reason: 'auto_approved', actor: 'policy' };
    } else {
      const timeoutAnswer = (reason: unknown): { decision: 'deny'; reason: string; actor: string } => {
        let text = 'approval_timeout';
        if (isRecord(reason) && typeof reason.reason === 'string' && reason.reason.length > 0) {
          text = reason.reason;
        } else if (reason instanceof Error && reason.message.length > 0) {
          text = reason.message;
        } else if (typeof reason === 'string' && reason.length > 0) {
          text = reason;
        }
        return { decision: 'deny', reason: text, actor: 'system' };
      };
      const fromProvided = (provided: {
        readonly decision: 'approve' | 'deny';
        readonly reason?: string;
        readonly actor?: string;
      }): { decision: 'approve' | 'deny'; reason?: string; actor?: string } => ({
        decision: provided.decision,
        ...(provided.reason !== undefined ? { reason: provided.reason } : {}),
        ...(provided.actor !== undefined ? { actor: provided.actor } : {}),
      });
      const providerPromise = Promise.resolve().then(() =>
        host.approvalProvider({
          kind: 'tool',
          approvalId: approval.id,
          runId: host.runId,
          nodeId: node.id,
          prompt: `是否允许工具 ${request.tool}？`,
          payload: request,
          reason: request.purpose,
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        }),
      );
      const signal = request.signal;
      if (signal !== undefined && signal.aborted) {
        answer = timeoutAnswer(signal.reason);
      } else if (signal !== undefined) {
        let onAbort: (() => void) | undefined;
        const abortPromise = new Promise<{ readonly kind: 'abort' }>((resolve) => {
          onAbort = () => resolve({ kind: 'abort' });
          signal.addEventListener('abort', onAbort, { once: true });
        });
        try {
          const raced = await Promise.race([
            providerPromise.then(
              (value) => ({ kind: 'value' as const, value }),
              (error: unknown) => ({ kind: 'error' as const, error }),
            ),
            abortPromise,
          ]);
          if (raced.kind === 'abort') {
            answer = timeoutAnswer(signal.reason);
          } else if (raced.kind === 'error') {
            answer = {
              decision: 'deny',
              reason: `approval_error: ${
                raced.error instanceof Error ? raced.error.message : String(raced.error)
              }`,
              actor: 'system',
            };
          } else {
            answer = fromProvided(raced.value);
          }
        } finally {
          if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
        }
      } else {
        try {
          answer = fromProvided(await providerPromise);
        } catch (error) {
          answer = {
            decision: 'deny',
            reason: `approval_error: ${error instanceof Error ? error.message : String(error)}`,
            actor: 'system',
          };
        }
      }
    }
    const decided = host.approvals.decide(approval.id, answer);
    const row = decided.row;
    host.emitEvent('approval.resolved', {
      approvalId: approval.id,
      kind: 'tool',
      decision: row.decision?.decision ?? answer.decision,
      ...(row.decision?.reason !== undefined ? { reason: row.decision.reason } : {}),
    });
    ctx.decisions.push({
      kind: 'approval',
      detail: `tool:${request.tool}`,
      outcome: row.decision?.decision ?? answer.decision,
      ...(row.decision?.reason !== undefined ? { reason: row.decision.reason } : {}),
    });
    return {
      allow: (row.decision?.decision ?? answer.decision) === 'approve',
      ...(row.decision?.reason !== undefined ? { reason: row.decision.reason } : {}),
      decidedBy: row.decision?.actor === 'user' ? 'user' : 'non_interactive',
    };
  };
}

// ---------------------------------------------------------------------------
// Agent / orchestrator node execution
// ---------------------------------------------------------------------------

async function executeAgentNode(
  host: NodeRuntimeHost,
  node: Extract<NodeSpec, { type: 'agent' } | { type: 'orchestrator' }>,
  state: WorkflowState,
): Promise<Record<string, unknown>> {
  const role = resolveRoleSpec(host, node.role);
  const rolePrompt = rolePromptText(role);
  const rolePromptHash = rolePromptHashOf(role, rolePrompt);
  const selectedTools = selectAgentTools(host, node, role);
  const memoryToolsSuppressed = suppressedMemoryTools(host, node, role);
  const toolSchemaHash = toolSchemaHashOf(selectedTools);
  const toolDefinitionsSkeleton = selectedTools.map((tool) => ({
    name: tool.definition.name,
    description: tool.definition.description,
    parameters: toJsonSchema(tool.definition.params),
  }));
  const contextPreview = host.core.context.fingerprint({
    systemPrompt: rolePrompt,
    tools: toolDefinitionsSkeleton,
    history: [],
    epoch: 1,
    roleId: role.id,
    rolePromptVersion: role.promptVersion ?? null,
    rolePromptHash,
  });
  const preparedCtx = prepareNodeContext(
    host,
    node,
    rolePromptHash,
    toolSchemaHash,
    contextPreview.rolePrefixFingerprint,
  );
  const policy =
    node.type === 'agent'
      ? retryPolicyOf(node)
      : resolveRetryPolicy({ retry: { maxAttempts: 2, retryOn: ['retryable', 'contract'] } });
  const inputRefs: WorkLogRecord['inputRefs'] = ('inputs' in node && node.inputs !== undefined
    ? node.inputs
    : []
  ).map((key) => ({ kind: 'state', ref: key }));

  return runNodeWithAttempts(
    host,
    node,
    state,
    {
      rolePromptHash: preparedCtx.rolePromptHash,
      rolePrefixFingerprint: preparedCtx.rolePrefixFingerprint,
      contextKey: preparedCtx.contextKey,
      epochNo: preparedCtx.epochNo,
      binding: preparedCtx.binding,
      role: role.id,
      ...(role.promptVersion !== undefined ? { rolePromptVersion: role.promptVersion } : {}),
      inputRefs,
      policyOverride: policy,
    },
    async (ctx) => {
      if (memoryToolsSuppressed.length > 0) {
        ctx.decisions.push({
          kind: 'memory.tools',
          detail: `suppressed=${memoryToolsSuppressed.join(',')}`,
          outcome: 'filtered',
          reason: 'scope_required',
        });
      }
      const baseVersion = resolveBaseVersion(host, node, state);
      verifyBaseVersionStateRef(host, node, state, baseVersion);
      const workspace = new AttemptWorkspace(host.versions, ctx.executionKey, ctx.attemptKey, baseVersion);
      const permission = resolvePermission(role, host.defaultPermissionMode);
      const permissionEngine: PermissionEngine = host.core.permission.create({
        mode: permission.mode,
        ...(permission.allow !== undefined ? { allow: permission.allow } : {}),
        ...(permission.deny !== undefined ? { deny: permission.deny } : {}),
      });
      const taskTools: ToolDefinition[] = selectedTools.map((tool) => ({
        name: tool.definition.name,
        description: tool.definition.description,
        parameters: toJsonSchema(tool.definition.params),
        kind:
          tool.definition.category === 'memory'
            ? 'memory'
            : tool.definition.name === EXEC_TOOL_NAME
              ? 'execute'
              : tool.definition.sideEffect === 'staging'
                ? 'mutate'
                : tool.definition.category === 'workflow'
                  ? 'plan'
                  : 'read',
        sideEffect: tool.definition.sideEffect,
        execute: createAttemptToolHandler(host, node, ctx, workspace, tool.definition, role),
      }));

      let memoryBlock = '';
      const recallScopeFields = resolveHookMemoryScope(host, role);
      const recallHooks = host.memoryHooks;
      if (
        (node.type === 'agent' || node.type === 'orchestrator') &&
        recallHooks !== undefined &&
        memoryReadAllowed(host, node, role) &&
        recallScopeFields !== undefined
      ) {
        try {
          const queryText =
            node.type === 'agent' ? node.task : node.task ?? '会话编排路由';
          const stateHints: string[] = [];
          if (baseVersion !== undefined) stateHints.push(`version=${baseVersion}`);
          const findings = findFindingsInput(node, state);
          if (findings !== undefined && findings.findings.length > 0) {
            stateHints.push(
              `findings=${findings.findings
                .slice(0, 5)
                .map((finding) => finding.issue)
                .join(',')}`,
            );
          }
          const requirement = state.requirement;
          if (typeof requirement === 'string' && requirement.trim().length > 0) {
            stateHints.push(`requirement=${requirement.trim().slice(0, 200)}`);
          }
          const userMessage = state.user_message;
          if (typeof userMessage === 'string' && userMessage.trim().length > 0) {
            stateHints.push(`message=${userMessage.trim().slice(0, 200)}`);
          }
          const nodeTopK = node.type === 'agent' ? node.memory?.topK : undefined;
          const entries = await recallHooks.recall({
            runId: host.runId,
            nodeId: node.id,
            role: role.id,
            executionKey: ctx.executionKey,
            attemptKey: ctx.attemptKey,
            query: queryText,
            ...(stateHints.length > 0 ? { stateHints: stateHints.join(' ') } : {}),
            topK: nodeTopK ?? host.spec.memory?.topK ?? 6,
            ...recallScopeFields,
          });
          for (const entry of entries) {
            if (!ctx.memoryRecalledIds.includes(entry.id)) ctx.memoryRecalledIds.push(entry.id);
          }
          if (entries.length > 0) {
            const recalledTokens = entries.reduce(
              (sum, entry) => sum + estimateWithCore(host, entry.content),
              0,
            );
            ctx.decisions.push({
              kind: 'memory.recall',
              detail: `hits=${entries.length} tokens=${recalledTokens} ids=${entries
                .map((entry) => entry.id)
                .join(',')} query=${queryText.slice(0, 120)}`,
              outcome: 'recalled',
            });
          }
          memoryBlock = formatRoleMemoryInjection(entries);
        } catch (error) {
          ctx.decisions.push({
            kind: 'memory.recall',
            detail: `recall failed: ${error instanceof Error ? error.message : String(error)}`,
            outcome: 'ignored',
          });
        }
      }

      const budgetSnapshot = host.budget.snapshot();
      const statusPayload = JSON.stringify({
        nodeId: node.id,
        role: role.id,
        contextKey: ctx.contextKey,
        epochNo: ctx.epochNo,
        executionKey: ctx.executionKey,
        attemptKey: ctx.attemptKey,
        attempt: ctx.attemptNo,
        fixRounds: state.fixRounds,
        maxIterations: state.maxIterations,
        roundsMode: state.roundsMode,
        severeOnly: state.severeOnly,
        blockingCount: state.blockingCount,
        toolRoundsUsed: ctx.toolEvents.length,
        version: baseVersion ?? host.versions.latestVersion()?.versionName ?? null,
        budget: {
          spentTokens: budgetSnapshot.spentTokens,
          toolRounds: budgetSnapshot.toolRounds,
          nodeExecutions: budgetSnapshot.nodeExecutions,
        },
      });
      const statusBlock = `<agent_status>\n${statusPayload}\n</agent_status>`;
      const inputLines: string[] = [];
      if ('inputs' in node && node.inputs !== undefined) {
        for (const key of node.inputs) {
          let serialized: string;
          try {
            serialized = JSON.stringify(state[key] ?? null);
          } catch {
            serialized = String(state[key]);
          }
          inputLines.push(`输入 state.${key}: ${serialized ?? 'null'}`);
        }
      }
      let taskText: string;
      if (node.type === 'orchestrator') {
        const mode = node.config?.mode ?? 'route';
        const orchestratorFeedback =
          ctx.priorErrorFeedback !== undefined
            ? `<contract_errors>\n上一次尝试失败原因：${ctx.priorErrorFeedback}\n请修正输出格式后重试。\n</contract_errors>`
            : '';
        const orchestratorGuide =
          mode === 'plan'
            ? [
                '输出要求：最终回答只包含唯一一个 ```json 围栏，符合契约 orchestrator_plan（严格 JSON 对象，不要添加未列出的字段）：',
                '- run_template：{"kind":"run_template","template":"<白名单模板 id>","params":{"requirement":"<需求>"},"rationale":"<理由>"}；params 仅支持 requirement / maxIterations / roundsMode / severeOnly。',
                '- run_nodes：{"kind":"run_nodes","nodes":[{"ref":"<模板:节点>","id":"plan_node","type":"agent"}],"edges":[],"rationale":"<理由>"}；nodes[].ref 与 nodes[].type 必填，type 取允许的节点类型。',
                '- 直接回复：{"kind":"ask","reply":"<直接回答用户的内容>"} 或 {"kind":"finish","reply":"<结束语>"}',
                'reply 必须是字符串（例如 ask/finish 回复），不要用 {message: ...} 替代 reply。',
              ].join('\n')
            : [
                '输出要求：最终回答只包含唯一一个 ```json 围栏，符合契约 orchestrator_route（严格 JSON 对象，不要添加未列出的字段）：',
                '- intent 必填，只能是 code / review / review_fix / ask 之一。',
                '- reply 必填，必须是字符串：intent=ask 时是直接给用户的回答；其他 intent 时是简短说明。',
                '- round（0–10 整数）、rounds_mode（"up-to" 或 "exact"）、plan 均为可选，不需要时省略。',
                '- plan 仅在需要受限计划时提供，且必须是合法 OrchestratorPlan 对象，不能是 {message: ...} 之类结构。',
                'JSON 示例：{"intent":"ask","reply":"你好，请告诉我你想处理的代码或需求。"}',
                'JSON 示例：{"intent":"code","reply":"好的，我将编写代码。"}',
                'JSON 示例：{"intent":"review","reply":"好的，我将审查代码。"}',
                'JSON 示例：{"intent":"review_fix","reply":"好的，我将审查并修复代码。"}',
              ].join('\n');
        taskText = [
          node.task ?? (mode === 'plan' ? '根据会话状态生成受限编排计划' : '将会话消息路由为 code/review/review_fix/ask'),
          orchestratorGuide,
          orchestratorFeedback,
          ...inputLines,
        ]
          .filter((line) => line.length > 0)
          .join('\n');
      } else {
        const contractExample =
          node.contract !== undefined ? CONTRACT_OUTPUT_EXAMPLES[node.contract] : undefined;
        const contractNote =
          node.contract === 'review_result'
            ? '空 findings 时必须写出 "findings":[]，并在 summary 说明检查过什么；须先成功调用 read_file/glob/grep 等只读工具检查代码；severity 只能是 严重 / 一般 / 建议。'
            : node.contract === 'code_result'
              ? 'files 每项必须是 {"path":"..."} 对象，不能用字符串数组。'
              : node.contract === 'fix_result'
                ? 'fixes 必须覆盖所需 finding_id（含 status 与 note）；如需删除文件，可在 fix_result 中增加 "deleted":[{"path":"...","reason":"..."}]（删除需经独立审批）；修复声明必须与实际文件改动一致。'
                : '';
        const reviewAuthorityParts: string[] = [];
        if (typeof state.fixRounds === 'number') {
          reviewAuthorityParts.push(`iteration=${state.fixRounds}`);
        }
        if (baseVersion !== undefined) {
          reviewAuthorityParts.push(`code_version="${baseVersion}"`);
        }
        const reviewAuthorityLine =
          node.contract === 'review_result' && reviewAuthorityParts.length > 0
            ? `当前权威状态：${reviewAuthorityParts.join('，')}。iteration 与 code_version 为可选字段，建议省略；若填写必须与上述权威值完全一致。`
            : '';
        const contractLine =
          node.contract !== undefined
            ? [
                `输出要求：最终回答只包含唯一 \`\`\`json 围栏，符合契约 ${node.contract}。${contractNote}`,
                ...(contractExample !== undefined
                  ? [`JSON 示例（字段名与类型必须一致）：${contractExample}`]
                  : []),
                ...(reviewAuthorityLine.length > 0 ? [reviewAuthorityLine] : []),
              ].join('\n')
            : '输出要求：按任务完成并给出最终回答。';
        const polishLine =
          state.roundsMode === 'exact' && state.blockingCount === 0
            ? '当前为 exact 模式的打磨轮：findings 可能为空，可在不破坏功能的前提下做小幅改进。'
            : '';
        const feedbackBlock =
          ctx.priorErrorFeedback !== undefined
            ? `<contract_errors>\n上一次尝试失败原因：${ctx.priorErrorFeedback}\n请根据错误清单修正后重试。\n</contract_errors>`
            : '';
        taskText = [
          `任务：${node.task}`,
          contractLine,
          polishLine,
          feedbackBlock,
          ...inputLines,
        ]
          .filter((line) => line.length > 0)
          .join('\n');
      }

      // Context layout: [system] + committed history + tail(status, memory, task).
      maybeCompactContext(host, ctx);
      const tailMessages: ChatMessage[] = [{ role: 'user', content: statusBlock }];
      if (memoryBlock.length > 0) tailMessages.push({ role: 'user', content: memoryBlock });
      tailMessages.push({ role: 'user', content: taskText });
      const effectiveTailMessages = prepareAttemptTailMessages(host, ctx, tailMessages);
      const history = readAttemptHistory(host, ctx.contextKey, ctx.epochNo, ctx.attemptKey);

      const agentConfig = node.type === 'agent' ? node.config : undefined;
      const modelRef = role.model ?? agentConfig?.model ?? host.defaultModelRef ?? 'default';
      const effectiveThinking =
        agentConfig?.thinking ?? role.thinking ?? host.defaultThinking;
      const baseModel = host.core.llm.createModel({
        modelRef,
        model: modelRef,
        ...(effectiveThinking !== undefined ? { thinking: effectiveThinking } : {}),
      });
      const journaledModel = createJournaledChatModel(host, baseModel, ctx, {
        systemPrompt: rolePrompt,
        tools: taskTools,
        model: baseModel.model ?? modelRef,
      });
      const taskRuntime = host.core.createTaskRuntime({
        llm: journaledModel,
        tools: taskTools,
        permission: permissionEngine,
        context: host.core.context,
      });
      // Translates core streaming/tool events into live-only workflow events.
      // Plain text/reasoning deltas and tool previews only; never fabricated.
      const forwardCoreEvent = (event: CoreEvent): void => {
        const payload =
          event.data !== null && typeof event.data === 'object' && !Array.isArray(event.data)
            ? (event.data as Record<string, unknown>)
            : {};
        const common = {
          nodeId: node.id,
          nodeType: node.type,
          executionKey: ctx.executionKey,
          attemptKey: ctx.attemptKey,
          attempt: ctx.attemptNo,
        };
        const messageId =
          event.messageId ??
          (typeof payload.messageId === 'string' ? payload.messageId : undefined);
        if (event.type === 'message.delta' || event.type === 'reasoning.delta') {
          const delta = typeof payload.delta === 'string' ? payload.delta : '';
          if (delta.length === 0) return;
          host.emitEphemeralEvent(event.type, {
            ...common,
            ...(messageId !== undefined ? { messageId } : {}),
            delta,
          });
          return;
        }
        if (event.type === 'message.completed') {
          const role = typeof payload.role === 'string' ? payload.role : 'assistant';
          if (role !== 'assistant') return;
          const content = typeof payload.content === 'string' ? payload.content : '';
          if (content.length === 0) return;
          const limit = 8000;
          host.emitEphemeralEvent('message.completed', {
            ...common,
            ...(messageId !== undefined ? { messageId } : {}),
            role,
            content: content.slice(0, limit),
            ...(content.length > limit ? { truncated: true } : {}),
          });
          return;
        }
        if (event.type === 'tool.started') {
          const callId =
            (typeof payload.toolCallId === 'string' ? payload.toolCallId : undefined) ??
            event.toolCallId;
          const tool =
            (typeof payload.tool === 'string' ? payload.tool : undefined) ??
            (typeof payload.name === 'string' ? payload.name : undefined);
          if (callId === undefined || tool === undefined) return;
          const argsSummary =
            typeof payload.argsSummary === 'string'
              ? payload.argsSummary
              : JSON.stringify(payload.args ?? {}).slice(0, 400);
          host.emitEphemeralEvent('tool.started', {
            ...common,
            callId,
            tool,
            argsSummary: argsSummary.slice(0, 400),
          });
          return;
        }
        if (event.type === 'tool.completed') {
          const callId =
            (typeof payload.toolCallId === 'string' ? payload.toolCallId : undefined) ??
            event.toolCallId;
          if (callId === undefined) return;
          const tool =
            (typeof payload.tool === 'string' ? payload.tool : undefined) ??
            (typeof payload.name === 'string' ? payload.name : 'tool');
          const preview =
            typeof payload.preview === 'string'
              ? payload.preview.slice(0, 600)
              : typeof payload.content === 'string'
                ? payload.content.slice(0, 600)
                : '';
          const error =
            typeof payload.error === 'string' ? payload.error.slice(0, 600) : undefined;
          const status =
            typeof payload.status === 'string'
              ? payload.status
              : payload.ok === true
                ? 'ok'
                : 'error';
          host.emitEphemeralEvent('tool.completed', {
            ...common,
            callId,
            tool,
            ok: payload.ok === true || payload.status === 'ok',
            status,
            durationMs:
              typeof payload.durationMs === 'number' && Number.isFinite(payload.durationMs)
                ? Math.max(0, payload.durationMs)
                : 0,
            preview,
            ...(error !== undefined ? { error } : {}),
          });
        }
      };
      const nodeLimits = node.type === 'agent' ? node.limits : undefined;
      const nodeBudget = node.type === 'agent' ? node.budget : undefined;
      const configMaxToolRounds =
        node.type === 'agent' && node.config?.maxToolRounds !== undefined
          ? node.config.maxToolRounds
          : undefined;
      const limits = resolveEffectiveLimits({
        ...(nodeLimits !== undefined ? { nodeLimits } : {}),
        ...(nodeBudget !== undefined ? { nodeBudget } : {}),
        ...(configMaxToolRounds !== undefined
          ? { node: { maxToolRounds: configMaxToolRounds } }
          : {}),
        spec: host.spec.limits,
      });
      const maxRounds = limits.maxToolRounds ?? 10;
      const approvalHandler = createAttemptApprovalHandler(host, node, ctx);
      const result = await taskRuntime.runTask({
        systemPrompt: rolePrompt,
        tools: taskTools,
        history,
        task: effectiveTailMessages,
        approvals: approvalHandler,
        budget: {
          maxRounds,
          ...(limits.maxTotalTokens !== undefined ? { maxTotalTokens: limits.maxTotalTokens } : {}),
          ...(limits.timeoutMs !== undefined ? { timeoutMs: limits.timeoutMs } : {}),
        },
        signal: host.signal,
        eventSink: forwardCoreEvent,
      });
      ctx.toolEvents.push(...result.toolEvents);

      if (result.finishReason === 'cancelled') {
        throw new CancelledError('任务已取消');
      }
      if (result.finishReason === 'error') {
        const code = result.error?.code ?? 'task_error';
        const message = result.error?.message ?? '任务执行失败';
        if (code === 'budget_exhausted') throw new BudgetExhaustedError(message);
        if (result.error?.retryable === true) throw new RetryableNodeError(code, message);
        throw new NodeExecutionError('fatal', code, message);
      }
      if (result.finishReason === 'max_rounds' && result.text.trim().length === 0) {
        // Real core does one finalize call after maxRounds and may return a
        // valid final answer; only an empty finalize output is a hard failure.
        throw new NodeExecutionError(
          'fatal',
          'max_tool_rounds_reached',
          `节点 "${node.id}" 达到最大工具轮次上限 ${maxRounds}`,
        );
      }

      if (node.type === 'orchestrator') {
        const mode = node.config?.mode ?? 'route';
        const maxAttempts = policy.maxAttempts;
        const canDegrade = ctx.attemptNo >= maxAttempts;
        const fence = extractJsonFence(result.text);
        if (!fence.ok) {
          const reason = fence.error ?? 'orchestrator 输出解析失败';
          if (!canDegrade) throw new ContractError(reason);
          return degradeOrchestratorOutput(host, node, ctx, state, mode, reason);
        }
        if (mode === 'plan') {
          const planParsed = OrchestratorPlanSchema.safeParse(fence.value);
          if (!planParsed.success) {
            const reason = `orchestrator_plan 契约校验失败：${planParsed.error.issues
              .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
              .join('; ')}`;
            if (!canDegrade) throw new ContractError(reason);
            return degradeOrchestratorOutput(host, node, ctx, state, mode, reason);
          }
          const planResult = await executePlanForOrchestrator(host, node, ctx, state, planParsed.data);
          const outputValue = planOutputValues(planResult);
          const delta = assignAgentOutputs(host, node, {
            raw: outputValue,
            text: String(outputValue.reply ?? outputValue.status ?? ''),
          });
          applyPlanChildUsage(delta, planResult);
          return { delta };
        }
        const routeParsed = OrchestratorRouteSchema.safeParse(fence.value);
        if (!routeParsed.success) {
          const reason = `orchestrator_route 契约校验失败：${routeParsed.error.issues
            .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
            .join('; ')}`;
          if (!canDegrade) throw new ContractError(reason);
          return degradeOrchestratorOutput(host, node, ctx, state, mode, reason);
        }
        const route: OrchestratorRoute = routeParsed.data;
        const messageRoundsMode = route.rounds_mode ?? route.roundsMode;
        const resolution = resolveOrchestratorRounds(
          state,
          route.intent,
          route.round,
          messageRoundsMode,
        );
        if (resolution.decision !== undefined) ctx.decisions.push(resolution.decision);
        ctx.decisions.push({
          kind: 'orchestrator.route',
          detail: `intent=${route.intent}${route.round !== undefined ? ` round=${route.round}` : ''}${
            route.plan !== undefined ? ` plan=${route.plan.kind}` : ''
          }`,
          outcome: 'validated',
        });
        const outputRoute: Record<string, unknown> = {
          intent: route.intent,
          reply: route.reply,
          ...(route.round !== undefined ? { round: route.round } : {}),
          ...(messageRoundsMode !== undefined ? { rounds_mode: messageRoundsMode } : {}),
          ...(route.plan !== undefined ? { plan_kind: route.plan.kind } : {}),
        };
        const extraDelta: Record<string, unknown> = { ...resolution.delta };
        // Chat-session routing adjusts input_kind based on the selected intent
        // and whether a base code version exists for this round.
        if (typeof state.input_kind === 'string') {
          const hasBaseVersion =
            host.versions.latestVersion() !== undefined ||
            (isRecord(state.code_ref) && typeof state.code_ref.ref === 'string');
          const nextInputKind =
            route.intent === 'code'
              ? 'requirement'
              : route.intent === 'review_fix'
                ? hasBaseVersion
                  ? 'existing'
                  : 'requirement'
                : state.input_kind;
          if (nextInputKind !== state.input_kind) extraDelta.input_kind = nextInputKind;
        }
        if (route.plan !== undefined) {
          const planResult = await executePlanForOrchestrator(host, node, ctx, state, route.plan);
          const planOutput = planOutputValues(planResult);
          outputRoute.plan_result = planOutput;
          outputRoute.plan_status = planResult.status;
          if (planResult.ok && planResult.status === 'executed') {
            outputRoute.plan_handled = true;
            if (
              (planResult.planKind === 'ask' || planResult.planKind === 'finish') &&
              planResult.reply !== undefined
            ) {
              outputRoute.reply = planResult.reply;
            }
          } else {
            // Policy rejection / denied / failed plan falls back to ask.
            outputRoute.original_intent = route.intent;
            outputRoute.intent = 'ask';
            outputRoute.reply =
              planResult.reply ?? `计划被拒绝：${planResult.reason ?? '未知原因'}`;
            outputRoute.plan_handled = true;
            outputRoute.plan_rejected = true;
            outputRoute.plan_reason = planResult.reason ?? 'rejected';
          }
          applyPlanChildUsage(extraDelta, planResult);
        }
        return { delta: orchestratorRouteDelta(host, node, outputRoute, extraDelta) };
      }

      const delta = await parseAgentResult(host, node, state, ctx, result, workspace, baseVersion);
      return { delta };
    },
  );
}

// ---------------------------------------------------------------------------
// Deterministic tool nodes
// ---------------------------------------------------------------------------

function resolveArtifactPath(host: NodeRuntimeHost, ref: string): string {
  const resolvedRun = path.resolve(host.runDir);
  const candidate = path.resolve(resolvedRun, ref.replace(/\\/g, '/'));
  const relative = path.relative(resolvedRun, candidate);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new ContractError(`artifactRef 越出运行目录：${ref}`);
  }
  return candidate;
}

function executeToolNode(
  host: NodeRuntimeHost,
  node: Extract<NodeSpec, { type: 'tool' }>,
  state: WorkflowState,
): {
  readonly value: unknown;
  readonly ref?: ArtifactRef;
  readonly stringValue?: string;
  readonly boolValue?: boolean;
  readonly findings?: FindingsState;
  readonly description: string;
} {
  const paramsSchema = getToolParamsSchema(node.tool);
  if (paramsSchema === undefined) {
    throw new NodeExecutionError('fatal', 'unknown_tool', `未注册的工作流工具 "${node.tool}"`);
  }
  const parsedParams = paramsSchema.safeParse(node.config?.params ?? {});
  if (!parsedParams.success) {
    throw new ContractError(
      `工具节点 "${node.id}" 参数校验失败：${parsedParams.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  const args = parsedParams.data;
  switch (node.tool) {
    case 'copy_version': {
      const sourceVersion = String(args.sourceVersion);
      const targetVersion = String(args.targetVersion);
      const row = host.versions.copyVersion(sourceVersion, targetVersion);
      return {
        value: { version: row.versionName, fingerprint: row.fingerprint },
        ref: { kind: 'version', ref: row.versionName, sha256: row.fingerprint },
        stringValue: row.fingerprint,
        description: `copy_version ${sourceVersion} -> ${targetVersion}`,
      };
    }
    case 'compute_manifest': {
      const directory = String(args.directory);
      const version = String(args.version);
      let targetDir: string | undefined;
      try {
        const candidate = resolveArtifactPath(host, directory);
        if (fs.existsSync(candidate)) targetDir = candidate;
      } catch {
        targetDir = undefined;
      }
      if (targetDir === undefined) {
        for (const versionCandidate of [version, directory]) {
          try {
            const byVersion = host.versions.versionDir(versionCandidate);
            if (fs.existsSync(byVersion)) {
              targetDir = byVersion;
              break;
            }
          } catch {
            // not a version name
          }
        }
      }
      if (targetDir === undefined) {
        throw new NodeExecutionError('fatal', 'directory_missing', `目录不存在：${directory}`);
      }
      const entries: Array<{ path: string; content: Buffer }> = [];
      const walk = (dir: string, prefix: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === 'manifest.json' || entry.name.startsWith('.crw2-')) continue;
          const full = path.join(dir, entry.name);
          const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) walk(full, rel);
          else if (entry.isFile()) entries.push({ path: rel, content: fs.readFileSync(full) });
        }
      };
      walk(targetDir, '');
      let manifest: VersionManifest;
      try {
        manifest = computeManifestFromEntries(version, entries, host.versions.limits);
      } catch (error) {
        throw new ContractError(`compute_manifest 校验失败：${error instanceof Error ? error.message : String(error)}`);
      }
      return {
        value: manifest,
        ref: { kind: 'manifest', ref: `${directory.replace(/\\/g, '/')}/manifest.json`, sha256: manifest.fingerprint },
        stringValue: manifest.fingerprint,
        description: `compute_manifest ${version} files=${manifest.files.length}`,
      };
    }
    case 'validate_contract': {
      const contract = String(args.contract);
      const artifactRef = String(args.artifactRef);
      const filePath = resolveArtifactPath(host, artifactRef);
      if (!fs.existsSync(filePath)) {
        throw new ContractError(`validate_contract 找不到产物：${artifactRef}`);
      }
      let raw: unknown;
      try {
        raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch (error) {
        throw new ContractError(`产物不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
      }
      const validation = validateContractRaw(host.spec, contract, raw);
      if (!validation.ok) {
        throw new ContractError(`产物不符合契约 ${contract}：${validation.errors.join('; ')}`);
      }
      return {
        value: { valid: true, contract, artifactRef },
        stringValue: 'valid',
        boolValue: true,
        description: `validate_contract ${contract} ok`,
      };
    }
    case 'fingerprint': {
      const manifestRef = String(args.manifestRef);
      const candidate = resolveArtifactPath(host, manifestRef);
      const manifestPath = fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()
        ? path.join(candidate, 'manifest.json')
        : candidate.endsWith('manifest.json')
          ? candidate
          : `${candidate}.json`;
      const filePath = fs.existsSync(manifestPath) ? manifestPath : candidate;
      if (!fs.existsSync(filePath)) {
        throw new NodeExecutionError('fatal', 'manifest_missing', `manifest 不存在：${manifestRef}`);
      }
      const manifest = parseVersionManifest(JSON.parse(fs.readFileSync(filePath, 'utf8')));
      return {
        value: manifest.fingerprint,
        ref: { kind: 'manifest', ref: manifestRef, sha256: manifest.fingerprint },
        stringValue: manifest.fingerprint,
        description: `fingerprint ${manifestRef}`,
      };
    }
    case 'merge_findings': {
      const inputs = args.inputs as string[];
      const values = inputs.map((input) => {
        let value: unknown = state[input];
        if (value === undefined) {
          // Accept an artifact path relative to runDir.
          const filePath = resolveArtifactPath(host, input);
          if (fs.existsSync(filePath)) value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }
        return value;
      });
      const merged = mergeFindingsStates(values);
      return {
        value: merged,
        findings: merged,
        description: `merge_findings inputs=${inputs.join(',')} findings=${merged.findings.length}`,
      };
    }
    default:
      throw new NodeExecutionError(
        'fatal',
        'tool_not_supported',
        `工具 "${node.tool}" 不支持作为确定性 tool 节点在 M2 运行`,
      );
  }
}

function assignToolOutputs(
  host: NodeRuntimeHost,
  node: Extract<NodeSpec, { type: 'tool' }>,
  result: ReturnType<typeof executeToolNode>,
): Record<string, unknown> {
  const delta: Record<string, unknown> = {};
  for (const output of node.outputs) {
    const type = stateTypeOf(host, output);
    if (type === 'ref' && result.ref !== undefined) {
      delta[output] = result.ref;
    } else if (type === 'string' && result.stringValue !== undefined) {
      delta[output] = result.stringValue;
    } else if (type === 'boolean' && result.boolValue !== undefined) {
      delta[output] = result.boolValue;
    } else if (type === 'findings' && result.findings !== undefined) {
      delta[output] = result.findings;
    } else if (type === 'ref' && result.ref === undefined) {
      delta[output] = { kind: 'artifact', ref: `${node.id}.json`, sha256: sha256Canonical(result.value) };
    } else if (result.value !== undefined) {
      delta[output] = result.value;
    } else if (result.stringValue !== undefined) {
      delta[output] = result.stringValue;
    }
  }
  return delta;
}

function executeToolNodeWithAttempts(
  host: NodeRuntimeHost,
  node: Extract<NodeSpec, { type: 'tool' }>,
  state: WorkflowState,
): Promise<Record<string, unknown>> {
  const nodeHash = sha256Canonical({
    node: node.id,
    type: node.type,
    tool: node.tool,
    params: node.config?.params ?? {},
  });
  const contextPreview = host.core.context.fingerprint({
    systemPrompt: `tool:${node.tool}`,
    tools: [],
    history: [],
    epoch: 1,
  });
  const prepared = prepareNodeContext(host, node, nodeHash, nodeHash, contextPreview.rolePrefixFingerprint);
  return runNodeWithAttempts(
    host,
    node,
    state,
    {
      rolePromptHash: prepared.rolePromptHash,
      rolePrefixFingerprint: prepared.rolePrefixFingerprint,
      contextKey: prepared.contextKey,
      epochNo: prepared.epochNo,
      binding: prepared.binding,
      inputRefs: (node.inputs ?? []).map((key) => ({ kind: 'state', ref: key })),
    },
    async (ctx) => {
      if (node.tool === 'propose_spec_patch') {
        const schema = getToolParamsSchema('propose_spec_patch');
        if (schema === undefined) {
          throw new NodeExecutionError('fatal', 'unknown_tool', 'propose_spec_patch 未注册');
        }
        const parsedParams = schema.safeParse(node.config?.params ?? {});
        if (!parsedParams.success) {
          throw new ContractError(
            `工具节点 "${node.id}" 参数校验失败：${parsedParams.error.issues
              .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
              .join('; ')}`,
          );
        }
        const handled = await proposeSpecPatchTool(
          host,
          node,
          ctx,
          parsedParams.data as Record<string, unknown>,
        );
        ctx.decisions.push({
          kind: 'tool.node',
          detail: `propose_spec_patch status=${String(handled.details.status ?? '')}`,
          outcome: handled.result.ok ? 'completed' : 'denied',
        });
        const delta: Record<string, unknown> = {};
        for (const output of node.outputs) {
          const type = stateTypeOf(host, output);
          delta[output] = type === 'string' ? handled.result.content : handled.details;
        }
        return { delta };
      }
      const result = executeToolNode(host, node, state);
      ctx.decisions.push({ kind: 'tool.node', detail: result.description, outcome: 'completed' });
      if (result.ref !== undefined) {
        ctx.outputRefs.push({ kind: result.ref.kind, ref: result.ref.ref, ...(result.ref.sha256 !== undefined ? { sha256: result.ref.sha256 } : {}) });
      }
      return { delta: assignToolOutputs(host, node, result) };
    },
  );
}

// ---------------------------------------------------------------------------
// Gate / merge / human_approval / subworkflow
// ---------------------------------------------------------------------------

function deterministicContext(
  host: NodeRuntimeHost,
  node: NodeSpec,
  label: string,
): {
  readonly contextKey: string;
  readonly epochNo: number;
  readonly rolePromptHash: string;
  readonly rolePrefixFingerprint: string;
  readonly binding: ContextBinding;
} {
  const nodeHash = sha256Canonical({ node: node.id, type: node.type, label });
  const preview = host.core.context.fingerprint({
    systemPrompt: label,
    tools: [],
    history: [],
    epoch: 1,
  });
  const prepared = prepareNodeContext(host, node, nodeHash, nodeHash, preview.rolePrefixFingerprint);
  return {
    contextKey: prepared.contextKey,
    epochNo: prepared.epochNo,
    rolePromptHash: prepared.rolePromptHash,
    rolePrefixFingerprint: prepared.rolePrefixFingerprint,
    binding: prepared.binding,
  };
}

function executeGateNode(
  host: NodeRuntimeHost,
  node: Extract<NodeSpec, { type: 'gate' }>,
  state: WorkflowState,
): Promise<Record<string, unknown>> {
  const prepared = deterministicContext(host, node, `gate:${node.condition}`);
  return runNodeWithAttempts(
    host,
    node,
    state,
    {
      rolePromptHash: prepared.rolePromptHash,
      rolePrefixFingerprint: prepared.rolePrefixFingerprint,
      contextKey: prepared.contextKey,
      epochNo: prepared.epochNo,
      binding: prepared.binding,
    },
    async (ctx) => {
      let outcome: boolean;
      try {
        outcome = evaluateConditionSource(node.condition, state as ConditionState);
      } catch (error) {
        throw new ContractError(
          `gate 条件求值失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      ctx.decisions.push({
        kind: 'gate',
        detail: node.condition,
        outcome: outcome ? 'true' : 'false',
      });
      return { delta: {} };
    },
  );
}

function executeMergeNode(
  host: NodeRuntimeHost,
  node: Extract<NodeSpec, { type: 'merge' }>,
  state: WorkflowState,
): Promise<Record<string, unknown>> {
  const prepared = deterministicContext(host, node, `merge:${node.strategy}`);
  return runNodeWithAttempts(
    host,
    node,
    state,
    {
      rolePromptHash: prepared.rolePromptHash,
      rolePrefixFingerprint: prepared.rolePrefixFingerprint,
      contextKey: prepared.contextKey,
      epochNo: prepared.epochNo,
      binding: prepared.binding,
      inputRefs: node.inputs.map((key) => ({ kind: 'state', ref: key })),
    },
    async (ctx) => {
      const inputs = node.inputs.map((key) => state[key] ?? null);
      const delta: Record<string, unknown> = {};
      try {
        if (node.strategy === 'findings') {
          const merged = mergeFindingsStates(inputs);
          for (const output of node.outputs) delta[output] = merged;
          delta.blockingCount = computeBlockingCount(merged.findings, state.severeOnly === true);
        } else if (node.strategy === 'fixes') {
          const merged = mergeFixesStates(inputs);
          for (const output of node.outputs) delta[output] = merged;
        } else {
          const usage = mergeUsageStates(inputs);
          for (const output of node.outputs) delta[output] = usage;
        }
      } catch (error) {
        if (error instanceof TypeError) throw new ContractError(error.message);
        throw error;
      }
      ctx.decisions.push({
        kind: 'merge',
        detail: node.strategy,
        outcome: 'merged',
      });
      return { delta };
    },
  );
}

async function executeHumanApprovalNode(
  host: NodeRuntimeHost,
  node: Extract<NodeSpec, { type: 'human_approval' }>,
  state: WorkflowState,
): Promise<Record<string, unknown>> {
  void state;
  const prepared = deterministicContext(host, node, `human_approval:${node.prompt}`);
  return runNodeWithAttempts(
    host,
    node,
    state,
    {
      rolePromptHash: prepared.rolePromptHash,
      rolePrefixFingerprint: prepared.rolePrefixFingerprint,
      contextKey: prepared.contextKey,
      epochNo: prepared.epochNo,
      binding: prepared.binding,
    },
    async (ctx) => {
      const approvalKind = node.config?.approvalKind ?? 'manual';
      const approval = host.approvals.getOrCreate({
        runId: host.runId,
        nodeId: node.id,
        executionNo: ctx.executionNo,
        attemptNo: ctx.attemptNo,
        toolCallId: 'human_approval',
        kind: 'human_approval',
        payload: {
          prompt: node.prompt,
          approvalKind,
          ...(node.onDeny !== undefined ? { onDeny: node.onDeny } : {}),
        },
      });
      if (!ctx.approvalIds.includes(approval.id)) ctx.approvalIds.push(approval.id);
      let decision: 'approve' | 'deny';
      let reason: string | undefined;
      if (approval.status !== 'pending' && approval.decision !== undefined) {
        decision = approval.decision.decision;
        reason = approval.decision.reason;
      } else if (host.interactionMode === 'non_interactive') {
        const decided = host.approvals.decide(approval.id, {
          decision: 'deny',
          reason: 'non_interactive',
          actor: 'system',
        });
        decision = decided.row.decision?.decision ?? 'deny';
        reason = decided.row.decision?.reason;
      } else if (
        node.config?.autoPolicy === 'policy_allowed' &&
        host.autoApproveApprovals === true
      ) {
        const decided = host.approvals.decide(approval.id, {
          decision: 'approve',
          reason: 'policy_allowed',
          actor: 'policy',
        });
        decision = decided.row.decision?.decision ?? 'approve';
        reason = decided.row.decision?.reason;
      } else {
        host.emitEvent('approval.requested', {
          approvalId: approval.id,
          kind: 'human_approval',
          nodeId: node.id,
          prompt: node.prompt,
        });
        // Imported lazily at module top from LangGraph.
        const resumeValue = interruptHumanApproval({
          kind: 'approval',
          approvalId: approval.id,
          approvalKind,
          nodeId: node.id,
          prompt: node.prompt,
          ...(node.onDeny !== undefined ? { onDeny: node.onDeny } : {}),
        });
        const parsed = normalizeApprovalResumeValue(resumeValue);
        const decided = host.approvals.decide(approval.id, {
          decision: parsed.decision,
          ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
          actor: 'user',
        });
        decision = decided.row.decision?.decision ?? parsed.decision;
        reason = decided.row.decision?.reason ?? parsed.reason;
      }
      host.emitEvent('approval.resolved', {
        approvalId: approval.id,
        kind: 'human_approval',
        decision,
        ...(reason !== undefined ? { reason } : {}),
      });
      ctx.decisions.push({
        kind: 'human_approval',
        detail: node.prompt,
        outcome: decision,
        ...(reason !== undefined ? { reason } : {}),
      });
      return { delta: { approvalDecision: decision } };
    },
  );
}

async function executeSubworkflowNode(
  host: NodeRuntimeHost,
  node: Extract<NodeSpec, { type: 'subworkflow' }>,
  state: WorkflowState,
): Promise<Record<string, unknown>> {
  const prepared = deterministicContext(host, node, `subworkflow:${node.specRef}`);
  return runNodeWithAttempts(
    host,
    node,
    state,
    {
      rolePromptHash: prepared.rolePromptHash,
      rolePrefixFingerprint: prepared.rolePrefixFingerprint,
      contextKey: prepared.contextKey,
      epochNo: prepared.epochNo,
      binding: prepared.binding,
      inputRefs: (node.inputs ?? []).map((key) => ({ kind: 'state', ref: key })),
    },
    async (ctx) => {
      const childSpec = host.resolveTemplate(node.specRef);
      if (childSpec === undefined) {
        throw new NodeExecutionError(
          'fatal',
          'subworkflow_missing',
          `子工作流 "${node.specRef}" 不可解析`,
        );
      }
      const maxDepth = Math.min(
        host.spec.limits.maxSubworkflowDepth ?? 2,
        node.config?.depthLimit ?? 2,
        host.spec.limits.maxDepth ?? 5,
      );
      if (host.depth + 1 > maxDepth) {
        throw new NodeExecutionError(
          'fatal',
          'subworkflow_depth_exceeded',
          `子工作流深度 ${host.depth + 1} 超过上限 ${maxDepth}`,
        );
      }
      const childBudget =
        node.config?.budget !== undefined
          ? new CappedBudget(host.budget, {
              ...(node.config.budget.maxTokens !== undefined
                ? { maxTokens: node.config.budget.maxTokens }
                : {}),
              ...(node.config.budget.maxToolRounds !== undefined
                ? { maxToolRounds: node.config.budget.maxToolRounds }
                : {}),
              ...(node.config.budget.maxNodeExecutions !== undefined
                ? { maxNodeExecutions: node.config.budget.maxNodeExecutions }
                : {}),
            })
          : host.budget;
      const childInput: Record<string, unknown> = {};
      for (const inputKey of node.inputs ?? []) {
        if (state[inputKey] !== undefined) childInput[inputKey] = state[inputKey];
      }
      const seedVersions = deriveChildSeedVersions(host, node, state);
      const childRequest = {
        runId: subworkflowChildRunId(host, node.id, ctx.executionNo, ctx.attemptNo),
        kind: 'subworkflow' as const,
        spec: childSpec,
        input: childInput,
        parentRunId: host.runId,
        depth: host.depth + 1,
        budget: childBudget,
        ...(seedVersions.length > 0 ? { seedVersions } : {}),
        signal: host.signal,
      };
      let child = await host.executeChildRun(childRequest);
      if (child.status === 'interrupted') {
        const interruptState = createChildInterruptState(host, node.id, ctx, 'subworkflow', child.runId);
        while (child.status === 'interrupted') {
          const decision = await handleChildInterrupt(
            host,
            node.id,
            ctx,
            'subworkflow',
            child,
            `子工作流 ${node.specRef} 等待人工审批`,
            interruptState,
          );
          child = await host.executeChildRun({ ...childRequest, runId: child.runId, resume: decision });
        }
      }
      if (child.status === 'budget_exhausted') {
        const budgetError = new BudgetExhaustedError(
          `子工作流 ${child.runId} 预算耗尽：${child.error?.message ?? ''}`,
        );
        host.onBudgetExhausted(budgetError);
        throw budgetError;
      }
      if (child.status === 'cancelled') {
        throw new CancelledError(`子工作流 ${child.runId} 已取消`);
      }
      if (child.status !== 'completed') {
        throw new NodeExecutionError(
          'fatal',
          child.error?.code ?? 'subworkflow_failed',
          child.error?.message ?? `子工作流 ${child.runId} 失败（${child.status}）`,
        );
      }
      const delta: Record<string, unknown> = {};
      for (const output of node.outputs ?? []) {
        if (child.state[output] !== undefined) {
          delta[output] = materializeChildVersionOutput(host, child, child.state[output]);
        }
      }
      const childUsage = child.state.usage;
      if (isRecord(childUsage) && typeof childUsage.calls === 'number') {
        delta.usage = childUsage;
      }
      ctx.decisions.push({
        kind: 'subworkflow',
        detail: `${node.specRef} -> ${child.runId} (${child.status})`,
        outcome: child.status,
      });
      return { delta };
    },
  );
}

// ---------------------------------------------------------------------------
// Executor map factory
// ---------------------------------------------------------------------------

export type RuntimeNodeExecutor = (
  input: { readonly node: NodeSpec; readonly spec: WorkflowSpec; readonly state: WorkflowState },
) => Promise<Record<string, unknown>>;

/**
 * Builds per-node executors bound to a run host. Pass the map into
 * `compileWorkflow(spec, { executors })` so every node type goes through the
 * M2 runtime (agents via CoreRuntimePort, deterministic tools, gates, merges,
 * human approvals with LangGraph interrupt, subworkflows, orchestrator plans).
 */
export function createNodeExecutors(host: NodeRuntimeHost): Record<string, RuntimeNodeExecutor> {
  const executors: Record<string, RuntimeNodeExecutor> = {};
  for (const node of host.spec.nodes) {
    executors[node.id] = async ({ state }) => {
      switch (node.type) {
        case 'agent':
        case 'orchestrator':
          return executeAgentNode(host, node, state);
        case 'tool':
          return executeToolNodeWithAttempts(host, node, state);
        case 'gate':
          return executeGateNode(host, node, state);
        case 'merge':
          return executeMergeNode(host, node, state);
        case 'human_approval':
          return executeHumanApprovalNode(host, node, state);
        case 'subworkflow':
          return executeSubworkflowNode(host, node, state);
      }
    };
  }
  return executors;
}
