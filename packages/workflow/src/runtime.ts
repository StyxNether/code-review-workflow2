import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { interrupt as interruptHumanApproval, isGraphInterrupt } from '@langchain/langgraph';
import { canonicalJson } from '@cra2/protocol';
import {
  BUILTIN_CONTRACT_IDS,
  BUILTIN_ROLE_IDS,
  BUILTIN_ROLE_TOOLS,
  resolveStateDeclarations,
  type NodeSpec,
  type RoleSpec,
  type StateValueType,
  type WorkflowSpec,
} from './spec.js';
import {
  BUILTIN_TOOL_REGISTRY,
  EXEC_TOOL_NAME,
  MEMORY_TOOL_NAMES,
  getToolParamsSchema,
  type RegisteredToolDefinition,
} from './tools.js';
import {
  computePromptState,
  decodeStoredMessage,
  encodeStoredMessage,
  makeAttemptKey,
  makeContextKey,
  makeExecutionKey,
  storedMessageTokenText,
  type CompactionResult,
  type ContextBinding,
  type NodeContextStore,
  type NodeMessageRow,
  type PromptState,
} from './context.js';
import {
  canonicalMessageRecord,
  canonicalToolSchemas,
  computeToolSchemaHash,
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
  checkFixDiskClaims,
  checkCodeResultAgainstFiles,
  checkReviewEvidence,
  classifyError,
  codeResultFromManifestFiles,
  computeBlockingCount,
  extractJsonFence,
  resolveRetryPolicy,
  shouldRetryAttempt,
  validateBuiltinContract,
  validateCodeResult,
  validateFixResult,
  validateJsonSchemaValue,
  validateReviewResult,
  type CodeResult,
  type ContractValidationResult,
  type ResolvedRetryPolicy,
} from './contracts.js';
import {
  normalizeCallUsage,
  type ApprovalHandler,
  type ChatMessage,
  type ChatModelPort,
  type ChatModelResponse,
  type CoreRuntimePort,
  type PermissionEngine,
  type PermissionMode,
  type ToolDefinition,
  type ToolEvent,
  type ToolResult,
} from './core-port.js';
import {
  CappedBudget,
  resolveEffectiveLimits,
  serializeError,
  type ApprovalService,
  type AttemptService,
  type BudgetPort,
  type DeletionApprovalService,
  type StepJournalService,
} from './persistence.js';
import {
  OrchestratorPlanSchema,
  OrchestratorRouteSchema,
  executePlan,
  type OrchestratorRoute,
  type PlanApprovalPolicy,
  type PlanExecutionHost,
  type PlanExecutionResult,
} from './plans.js';
import {
  resolveRoundSettings,
  RoundsValidationError,
  type RoundsConfig,
  type RoundsMode,
} from './rounds.js';
import { proposeSpecPatch, SpecPatchError } from './spec-patches.js';
import {
  appendWorkLogProjection,
  createWorkLogRecord,
  indexWorkLog,
  sanitizeArgsSummary,
  type WorkLogOutcome,
  type WorkLogRecord,
  type WorkLogUsageEntry,
} from './records.js';
import {
  AttemptWorkspace,
  StagingError,
  VersionStore,
  computeManifestFromEntries,
  manifestArtifactRef,
  normalizeVersionPath,
  parseVersionManifest,
  sha256Buffer,
  type SeededVersionSpec,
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
  type FixesState,
  type FixItem,
  type JsonValue,
  type UsageTotals,
  type WorkflowState,
} from './state.js';
import { evaluateConditionSource, type ConditionState } from './conditions.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import type { WorkflowEventType } from './event-types.js';

// ---------------------------------------------------------------------------
// Host & public option types
// ---------------------------------------------------------------------------

export interface MemoryRecallEntry {
  readonly id: string;
  readonly content: string;
  readonly kind?: string;
  readonly scope?: 'session' | 'project';
  readonly source?: string;
  readonly sourceId?: string;
  readonly validFrom?: string;
  readonly validUntil?: string;
  readonly importance?: number;
  readonly authoredBy?: 'user' | 'system' | 'node';
  readonly updatedAt?: string;
}

export interface MemoryNodeHooks {
  recall(input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly role: string;
    readonly executionKey: string;
    readonly attemptKey: string;
    readonly query: string;
    readonly stateHints?: string;
    readonly topK?: number;
    readonly sessionId?: string;
    readonly projectId?: string;
  }): Promise<readonly MemoryRecallEntry[]> | readonly MemoryRecallEntry[];
  search(input: {
    readonly role: string;
    readonly query: string;
    readonly topK?: number;
    readonly runId: string;
    readonly nodeId: string;
    readonly sessionId?: string;
    readonly projectId?: string;
  }): Promise<readonly MemoryRecallEntry[]> | readonly MemoryRecallEntry[];
  remember(input: {
    readonly role: string;
    readonly candidate: Record<string, unknown>;
    readonly runId: string;
    readonly nodeId: string;
    readonly executionKey: string;
    readonly attemptKey: string;
    readonly sessionId?: string;
    readonly projectId?: string;
  }):
    | Promise<{
        readonly accepted: boolean;
        readonly id?: string;
        readonly reason?: string;
        readonly action?: string;
        readonly duplicate?: boolean;
      }>
    | {
        readonly accepted: boolean;
        readonly id?: string;
        readonly reason?: string;
        readonly action?: string;
        readonly duplicate?: boolean;
      };
}

export interface UserApprovalRequest {
  readonly kind: 'tool' | 'human_approval' | 'deletion' | 'plan' | 'spec_patch';
  readonly approvalId?: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly prompt?: string;
  readonly payload?: unknown;
  readonly path?: string;
  readonly sha256?: string;
  readonly size?: number;
  readonly reason?: string;
}

export interface UserApprovalDecision {
  readonly decision: 'approve' | 'deny';
  readonly reason?: string;
  readonly actor?: string;
}

export type UserApprovalProvider = (
  request: UserApprovalRequest,
) => Promise<UserApprovalDecision> | UserApprovalDecision;

export interface RuntimeTestHooks {
  readonly afterStep?: (kind: 'llm' | 'tool', idempotencyKey: string) => void;
}

export interface ChildRunRequest {
  readonly kind: 'subworkflow' | 'plan';
  readonly runId?: string;
  readonly spec: WorkflowSpec;
  readonly input?: Record<string, unknown>;
  readonly parentRunId: string;
  readonly depth: number;
  readonly budget: BudgetPort;
  readonly provenance?: {
    readonly parentRunId: string;
    readonly parentSpecHash: string;
    readonly planRecordId: string;
    readonly depth: number;
  };
  /** Versions seeded from the parent run workspace before the child starts. */
  readonly seedVersions?: readonly SeededVersionSpec[];
  readonly signal?: AbortSignal;
}

export interface ChildRunResult {
  readonly runId: string;
  readonly status: string;
  readonly state: Record<string, unknown>;
  readonly specHash: string;
  readonly error?: { readonly code: string; readonly message: string; readonly retryable?: boolean };
}

export interface NodeRuntimeHost {
  readonly runId: string;
  readonly sessionId?: string;
  readonly runDir: string;
  readonly runsRoot: string;
  readonly spec: WorkflowSpec;
  readonly specHash: string;
  readonly depth: number;
  readonly parentRunId?: string;
  readonly parentSpecHash?: string;
  readonly core: CoreRuntimePort;
  readonly owner: SqliteConnectionOwner;
  readonly contextStore: NodeContextStore;
  readonly versions: VersionStore;
  readonly attempts: AttemptService;
  readonly journal: StepJournalService;
  readonly approvals: ApprovalService;
  readonly deletionApprovals: DeletionApprovalService;
  readonly budget: BudgetPort;
  readonly interactionMode: 'interactive' | 'non_interactive';
  readonly approvalProvider: UserApprovalProvider;
  readonly planApprovalPolicy: PlanApprovalPolicy;
  readonly autoApprovePlans?: boolean;
  readonly autoApproveApprovals?: boolean;
  /** Spec patch approval policy: explicit user approval by default (Design §5.7). */
  readonly specPatchApprovalPolicy?: PlanApprovalPolicy;
  readonly autoApproveSpecPatches?: boolean;
  readonly memoryHooks?: MemoryNodeHooks;
  readonly toolOverrides?: Readonly<Record<string, NonNullable<ToolDefinition['execute']>>>;
  readonly disableExec?: boolean;
  readonly projectId?: string;
  readonly defaultModelRef?: string;
  readonly defaultThinking?: string;
  /** Fallback permission mode when a role declares no explicit permissions. */
  readonly defaultPermissionMode?: 'ask' | 'auto' | 'full';
  /** Fallback compaction threshold when a node does not override it. */
  readonly defaultCompactionThreshold?: number;
  /** Fallback run_command timeout (ms) when the tool call omits timeoutMs. */
  readonly defaultCommandTimeoutMs?: number;
  /** Context budget used to trigger epoch compaction (defaults to 8192 tokens). */
  readonly contextTokenBudget?: number;
  readonly signal: AbortSignal;
  readonly testHooks?: RuntimeTestHooks;
  readonly resolveRole: (roleId: string) => RoleSpec | undefined;
  readonly resolveTemplate: (id: string) => WorkflowSpec | undefined;
  readonly knownTemplates?: Readonly<Record<string, WorkflowSpec>>;
  readonly executeChildRun: (request: ChildRunRequest) => Promise<ChildRunResult>;
  readonly emitEvent: (type: WorkflowEventType, data?: unknown) => void;
  readonly onBudgetExhausted: (error: BudgetExhaustedError) => void;
  readonly recordFatalError: (error: NodeExecutionError) => void;
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sha256Canonical(value: unknown): string {
  return `sha256:${sha256Hex(canonicalJson(value as JsonValue))}`;
}

function isFindingsState(value: unknown): value is FindingsState {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Array.isArray((value as { findings?: unknown }).findings) &&
    typeof (value as { summary?: unknown }).summary === 'string'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readVersionRef(value: unknown): string | undefined {
  if (isRecord(value) && value.kind === 'version' && typeof value.ref === 'string') return value.ref;
  return undefined;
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

function roleAllowedTools(role: RoleSpec): readonly string[] {
  if (role.tools !== undefined) return role.tools;
  if ((BUILTIN_ROLE_IDS as readonly string[]).includes(role.id)) {
    return BUILTIN_ROLE_TOOLS[role.id as keyof typeof BUILTIN_ROLE_TOOLS];
  }
  return [...BUILTIN_TOOL_REGISTRY.keys()];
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

export interface NodeAttemptContext {
  readonly host: NodeRuntimeHost;
  readonly node: NodeSpec;
  readonly state: WorkflowState;
  readonly contextKey: string;
  /** Current context epoch; advances when compaction opens a new epoch. */
  epochNo: number;
  readonly binding: ContextBinding;
  readonly executionKey: string;
  readonly executionNo: number;
  readonly attemptKey: string;
  readonly attemptNo: number;
  readonly startedAtMs: number;
  stepSeq: number;
  readonly usageEntries: WorkLogUsageEntry[];
  readonly toolEvents: ToolEvent[];
  readonly decisions: WorkLogRecord['decisions'];
  readonly approvalIds: string[];
  readonly memoryRecalledIds: string[];
  readonly memoryCommittedIds: string[];
  readonly pendingMemoryCandidates: Record<string, unknown>[];
  readonly role?: string;
  readonly rolePromptVersion?: string;
  readonly rolePromptHash: string;
  readonly rolePrefixFingerprint: string;
  readonly inputRefs: WorkLogRecord['inputRefs'];
  readonly outputRefs: WorkLogRecord['outputRefs'];
  readonly priorErrorFeedback?: string;
}

interface AttemptOutcome {
  readonly delta: Record<string, unknown>;
  readonly outputRefs?: WorkLogRecord['outputRefs'];
  readonly outcome?: WorkLogOutcome;
  readonly decisions?: WorkLogRecord['decisions'];
}

type AttemptRunner = (ctx: NodeAttemptContext) => Promise<AttemptOutcome>;

interface PreparedNodeContext {
  readonly contextKey: string;
  readonly epochNo: number;
  readonly rolePromptHash: string;
  readonly rolePrefixFingerprint: string;
  readonly requestPrefixFingerprint: string;
  readonly tokenCount: number;
  readonly binding: ContextBinding;
  readonly createdNewEpoch: boolean;
}

const DEFAULT_CONTEXT_TOKEN_BUDGET = 8192;
const COMPACTION_DEFAULT_THRESHOLD = 0.8;
const COMPACTION_RETAIN_MAX_MESSAGES = 8;

function estimateWithCore(host: NodeRuntimeHost, text: string): number {
  return host.core.context.estimateTokens(text);
}

function promptStateFor(
  host: NodeRuntimeHost,
  contextKey: string,
  epochNo: number,
  rolePrefixFingerprint: string,
): PromptState {
  return computePromptState(host.contextStore, {
    contextKey,
    epochNo,
    rolePrefixFingerprint,
    estimateTokens: (text) => estimateWithCore(host, text),
  });
}

/** Verifies the rebuilt prompt prefix matches the stored epoch fingerprint. */
function verifyPromptStateMatchesEpoch(
  host: NodeRuntimeHost,
  ctx: NodeAttemptContext,
  state: PromptState,
): void {
  const epoch = host.contextStore.getEpoch(ctx.contextKey, state.epochNo);
  if (
    epoch !== undefined &&
    epoch.newRequestPrefixFp !== null &&
    epoch.newRequestPrefixFp !== state.requestPrefixFingerprint
  ) {
    throw new NodeExecutionError(
      'fatal',
      'context_rebuild_mismatch',
      `节点上下文前缀指纹不一致（${ctx.contextKey}#${state.epochNo}）：存储 ${epoch.newRequestPrefixFp}，重算 ${state.requestPrefixFingerprint}；请显式 restart-from-version`,
    );
  }
}

function prepareNodeContext(
  host: NodeRuntimeHost,
  node: NodeSpec,
  rolePromptHash: string,
  toolSchemaHash: string,
  rolePrefixFingerprint: string,
): PreparedNodeContext {
  const contextKey = makeContextKey(
    host.sessionId !== undefined
      ? { sessionId: host.sessionId, nodeId: node.id }
      : { runId: host.runId, nodeId: node.id },
  );
  const binding: ContextBinding = {
    specHash: host.specHash,
    rolePromptHash,
    toolSchemaHash,
  };
  const ensured = host.contextStore.ensureEpoch({
    contextKey,
    binding,
    rolePrefixFingerprint,
  });
  const state = promptStateFor(host, contextKey, ensured.epoch.epochNo, rolePrefixFingerprint);
  if (
    ensured.epoch.newRequestPrefixFp !== null &&
    ensured.epoch.newRequestPrefixFp !== state.requestPrefixFingerprint
  ) {
    throw new NodeExecutionError(
      'fatal',
      'context_rebuild_mismatch',
      `节点上下文重建前缀指纹不一致（${contextKey}#${ensured.epoch.epochNo}）：存储 ${ensured.epoch.newRequestPrefixFp}，重算 ${state.requestPrefixFingerprint}；请显式 restart-from-version`,
    );
  }
  const updated = host.contextStore.updateEpochProgress({
    contextKey,
    epochNo: ensured.epoch.epochNo,
    rolePrefixFingerprint,
    requestPrefixFingerprint: state.requestPrefixFingerprint,
    tokenCount: state.tokenCount,
  });
  if (ensured.createdNewEpoch) {
    host.emitEvent('context.epoch_started', {
      nodeId: node.id,
      contextKey,
      epochNo: updated.epochNo,
      reason: ensured.epochCreated ? 'initial' : 'drift',
      binding,
      rolePrefixFingerprint,
      requestPrefixFingerprint: state.requestPrefixFingerprint,
      tokenCount: state.tokenCount,
    });
  }
  return {
    contextKey,
    epochNo: updated.epochNo,
    rolePromptHash,
    rolePrefixFingerprint,
    requestPrefixFingerprint: state.requestPrefixFingerprint,
    tokenCount: state.tokenCount,
    binding,
    createdNewEpoch: ensured.createdNewEpoch,
  };
}

/** Recomputes and persists the current epoch prefix fingerprint/token count. */
function refreshContextProgress(host: NodeRuntimeHost, ctx: NodeAttemptContext): PromptState {
  const state = promptStateFor(host, ctx.contextKey, ctx.epochNo, ctx.rolePrefixFingerprint);
  host.contextStore.updateEpochProgress({
    contextKey: ctx.contextKey,
    epochNo: ctx.epochNo,
    rolePrefixFingerprint: ctx.rolePrefixFingerprint,
    requestPrefixFingerprint: state.requestPrefixFingerprint,
    tokenCount: state.tokenCount,
  });
  return state;
}

function resolveContextTokenBudget(host: NodeRuntimeHost, node: NodeSpec): number {
  if (host.contextTokenBudget !== undefined && host.contextTokenBudget > 0) {
    return host.contextTokenBudget;
  }
  // Context-window budget defaults to 8192 tokens; explicit node/spec total
  // limits cap it (taking the minimum so large run budgets don't disable compaction).
  const candidates: number[] = [DEFAULT_CONTEXT_TOKEN_BUDGET];
  if (node.type === 'agent' && node.limits?.maxTotalTokens !== undefined) {
    candidates.push(node.limits.maxTotalTokens);
  }
  if (node.type === 'agent' && node.budget?.maxTokens !== undefined) {
    candidates.push(node.budget.maxTokens);
  }
  if (host.spec.limits.maxTotalTokens !== undefined) {
    candidates.push(host.spec.limits.maxTotalTokens);
  }
  return Math.max(1, Math.min(...candidates));
}

function buildCompactionSummary(
  nodeId: string,
  archived: readonly NodeMessageRow[],
  retainedFromSeq: number,
): string {
  const roleCounts: Record<string, number> = {};
  const memoryIds = new Set<string>();
  for (const row of archived) {
    const decoded = decodeStoredMessage(row);
    roleCounts[decoded.role] = (roleCounts[decoded.role] ?? 0) + 1;
    for (const match of decoded.content.matchAll(/\brm_[A-Za-z0-9_-]{4,64}\b/g)) {
      memoryIds.add(match[0]);
    }
  }
  const snippets = archived
    .slice(-3)
    .map((row) => decodeStoredMessage(row).content.replace(/\s+/g, ' ').trim().slice(0, 160))
    .filter((snippet) => snippet.length > 0);
  const base = `节点 ${nodeId} 上下文压缩：归档 ${archived.length} 条历史消息（${JSON.stringify(
    roleCounts,
  )}），保留 seq>=${retainedFromSeq} 的尾段。${
    memoryIds.size > 0 ? `记忆引用：${[...memoryIds].slice(0, 10).join(',')}。` : ''
  }要点：${snippets.join(' | ')}`;
  return base.length > 900 ? base.slice(0, 900) : base;
}

/**
 * Compaction trigger (Design §8.2): when the epoch prompt exceeds the
 * configured budget threshold, archive old rows into a new epoch with a
 * summary + retained tail, never editing archived rows.
 */
function maybeCompactContext(
  host: NodeRuntimeHost,
  ctx: NodeAttemptContext,
): CompactionResult | undefined {
  const node = ctx.node;
  const budget = resolveContextTokenBudget(host, node);
  const threshold =
    node.type === 'agent'
      ? node.config?.compactionThreshold ??
        host.defaultCompactionThreshold ??
        COMPACTION_DEFAULT_THRESHOLD
      : host.defaultCompactionThreshold ?? COMPACTION_DEFAULT_THRESHOLD;
  const state = promptStateFor(host, ctx.contextKey, ctx.epochNo, ctx.rolePrefixFingerprint);
  if (state.tokenCount <= threshold * budget) return undefined;
  const rows = [...state.messages];
  if (rows.length <= 1) return undefined;
  // Do not repeatedly re-compact the summary/tail of a freshly compacted epoch.
  if (state.summaryMessageId !== null && rows.length <= COMPACTION_RETAIN_MAX_MESSAGES + 2) {
    return undefined;
  }
  const retainBudget = Math.max(1, Math.floor(threshold * budget * 0.4));
  let retainedCount = 0;
  let retainedTokens = 0;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    const cost =
      estimateWithCore(host, storedMessageTokenText(decodeStoredMessage(row))) + 4;
    if (
      retainedCount >= COMPACTION_RETAIN_MAX_MESSAGES ||
      (retainedCount >= 1 && retainedTokens + cost > retainBudget)
    ) {
      break;
    }
    retainedCount += 1;
    retainedTokens += cost;
  }
  if (retainedCount >= rows.length) return undefined;
  const retainedStartRow = rows[rows.length - retainedCount]!;
  const retainedFromSeq = retainedStartRow.seq;
  const archived = rows.filter((row) => row.seq < retainedFromSeq);
  if (archived.length === 0) return undefined;
  let summary = buildCompactionSummary(node.id, archived, retainedFromSeq);
  const maxSummaryTokens = Math.max(8, Math.floor(threshold * budget * 0.25));
  while (summary.length > 20 && estimateWithCore(host, summary) + 4 > maxSummaryTokens) {
    summary = summary.slice(0, Math.max(20, Math.floor(summary.length * 0.7)));
  }
  const oldEpochNo = ctx.epochNo;
  const result = host.contextStore.compactContext({
    contextKey: ctx.contextKey,
    epochNo: oldEpochNo,
    executionKey: ctx.executionKey,
    attemptKey: ctx.attemptKey,
    attempt: ctx.attemptNo,
    summary,
    retainedFromSeq,
    rolePrefixFingerprint: ctx.rolePrefixFingerprint,
    estimateTokens: (text) => estimateWithCore(host, text),
  });
  ctx.epochNo = result.epoch.epochNo;
  ctx.decisions.push({
    kind: 'context.compaction',
    detail: `epoch ${oldEpochNo}->${result.epoch.epochNo} archived=${archived.length} retained=${result.retainedMessages.length} tokens=${state.tokenCount}->${result.epoch.newTokens ?? 0}`,
    outcome: 'compacted',
  });
  host.emitEvent('context.compacted', {
    nodeId: node.id,
    contextKey: ctx.contextKey,
    fromEpoch: oldEpochNo,
    toEpoch: result.epoch.epochNo,
    archivedCoversSeq: result.archivedCoversSeq,
    summaryMessageId: result.summaryMessageId,
    oldRolePrefixFp: result.archivedEpoch.oldRolePrefixFp,
    newRolePrefixFp: result.archivedEpoch.newRolePrefixFp,
    oldRequestPrefixFp: result.archivedEpoch.oldRequestPrefixFp,
    newRequestPrefixFp: result.archivedEpoch.newRequestPrefixFp,
    oldRolePrefixFingerprint: result.archivedEpoch.oldRolePrefixFp,
    newRolePrefixFingerprint: result.archivedEpoch.newRolePrefixFp,
    oldRequestPrefixFingerprint: result.archivedEpoch.oldRequestPrefixFp,
    newRequestPrefixFingerprint: result.archivedEpoch.newRequestPrefixFp,
    oldTokens: result.archivedEpoch.oldTokens,
    newTokens: result.epoch.newTokens,
  });
  host.emitEvent('context.epoch_started', {
    nodeId: node.id,
    contextKey: ctx.contextKey,
    epochNo: result.epoch.epochNo,
    reason: 'compaction',
    binding: result.epoch.binding,
    rolePrefixFingerprint: ctx.rolePrefixFingerprint,
    requestPrefixFingerprint: result.epoch.newRequestPrefixFp,
    tokenCount: result.epoch.newTokens,
  });
  return result;
}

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
      const willRetry =
        nodeError.category !== 'budget' &&
        nodeError.category !== 'cancelled' &&
        shouldRetryAttempt(policy, nodeError.category, attemptNo);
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
// Message persistence (append-only context, Design §8.2)
// ---------------------------------------------------------------------------

function decodeMessageRow(row: NodeMessageRow): ChatMessage {
  return decodeStoredMessage(row) as ChatMessage;
}

/** Logical prompt history: committed rows of previous attempts in the epoch. */
function readAttemptHistory(
  host: NodeRuntimeHost,
  contextKey: string,
  epochNo: number,
  attemptKey: string,
): ChatMessage[] {
  return host.contextStore
    .getPromptMessages(contextKey, epochNo)
    .filter((row) => row.attemptKey !== attemptKey)
    .map(decodeMessageRow);
}

/** Appends one message row for the current attempt (inside caller's transaction). */
function appendAttemptMessageRow(
  host: NodeRuntimeHost,
  ctx: NodeAttemptContext,
  message: ChatMessage,
  status: 'committed' | 'abandoned' = 'committed',
): NodeMessageRow {
  return host.contextStore.appendMessage({
    contextKey: ctx.contextKey,
    epochNo: ctx.epochNo,
    executionKey: ctx.executionKey,
    attemptKey: ctx.attemptKey,
    attempt: ctx.attemptNo,
    role: message.role,
    contentRef: encodeStoredMessage(message),
    status,
  });
}

/**
 * Persists the per-attempt dynamic tail blocks (status / memory / task) once.
 * A crash-resumed attempt reuses its persisted tail so replay fingerprints stay
 * identical even when volatile status fields (e.g. spent budget) changed.
 */
function prepareAttemptTailMessages(
  host: NodeRuntimeHost,
  ctx: NodeAttemptContext,
  tailMessages: readonly ChatMessage[],
): ChatMessage[] {
  // Scan epochs in order so a crash-resumed attempt after compaction still
  // recovers the complete original tail (archived rows remain readable).
  const epochs = host.contextStore.listEpochs(ctx.contextKey);
  for (const epoch of epochs) {
    const rows = host.contextStore
      .listMessages(ctx.contextKey, epoch.epochNo, { attemptKey: ctx.attemptKey })
      .filter((row) => row.status === 'committed');
    if (rows.length === 0) continue;
    const persistedTail: ChatMessage[] = [];
    for (const row of rows) {
      const decoded = decodeMessageRow(row);
      if (decoded.role === 'system') continue; // compaction summary row
      if (decoded.role !== 'user') break;
      persistedTail.push(decoded);
    }
    if (persistedTail.length > 0) return persistedTail;
  }
  host.owner.transaction(() => {
    for (const message of tailMessages) appendAttemptMessageRow(host, ctx, message);
    refreshContextProgress(host, ctx);
  });
  return [...tailMessages];
}

/** Appends a tool result message row if the call id is not already persisted. */
function appendToolMessageIfMissing(
  host: NodeRuntimeHost,
  ctx: NodeAttemptContext,
  message: ChatMessage,
): void {
  const existing = host.contextStore
    .listMessages(ctx.contextKey, ctx.epochNo, { attemptKey: ctx.attemptKey })
    .map(decodeMessageRow)
    .filter((row) => row.role === 'tool');
  if (
    message.toolCallId !== undefined &&
    existing.some((row) => row.toolCallId === message.toolCallId)
  ) {
    return;
  }
  host.owner.transaction(() => {
    appendAttemptMessageRow(host, ctx, message);
    refreshContextProgress(host, ctx);
  });
}

/**
 * Captures tool result messages produced inside TaskRuntime without going
 * through our executor wrapper (e.g. approval-denied calls) so the next
 * request and crash rebuild see the same history.
 */
function syncToolMessagesFromRequest(
  host: NodeRuntimeHost,
  ctx: NodeAttemptContext,
  messages: readonly ChatMessage[],
  activeToolCallIds: ReadonlySet<string>,
): void {
  if (activeToolCallIds.size === 0) return;
  const existing = host.contextStore
    .listMessages(ctx.contextKey, ctx.epochNo, { attemptKey: ctx.attemptKey })
    .map(decodeMessageRow)
    .filter((row) => row.role === 'tool');
  const knownCallIds = new Set(
    existing.map((row) => row.toolCallId).filter((id): id is string => id !== undefined),
  );
  // Only sync tool results for calls emitted by this TaskRuntime run (e.g.
  // approval-denied tools); historical/archived tool messages stay untouched.
  const missing = messages.filter(
    (message) =>
      message.role === 'tool' &&
      message.toolCallId !== undefined &&
      activeToolCallIds.has(message.toolCallId) &&
      !knownCallIds.has(message.toolCallId),
  );
  if (missing.length === 0) return;
  host.owner.transaction(() => {
    for (const message of missing) {
      appendAttemptMessageRow(host, ctx, message);
      if (message.toolCallId !== undefined) knownCallIds.add(message.toolCallId);
    }
    refreshContextProgress(host, ctx);
  });
}

// ---------------------------------------------------------------------------
// Agent tool definitions & journaling wrappers
// ---------------------------------------------------------------------------

interface SelectedTool {
  readonly definition: RegisteredToolDefinition;
}

function roleMemoryDisabled(role: RoleSpec): boolean {
  return typeof role.memory === 'object' && role.memory.enabled === false;
}

function memoryReadAllowed(host: NodeRuntimeHost, node: NodeSpec, role: RoleSpec): boolean {
  const nodeAllowsRead =
    node.type === 'agent'
      ? node.memory?.read === 'role'
      : node.type === 'orchestrator';
  return (
    nodeAllowsRead &&
    !roleMemoryDisabled(role) &&
    host.spec.memory?.enabled !== false &&
    host.spec.memory?.read !== 'none' &&
    host.memoryHooks !== undefined
  );
}

function memoryWriteAllowed(
  host: NodeRuntimeHost,
  node: NodeSpec,
  role?: RoleSpec,
): boolean {
  if (role !== undefined && roleMemoryDisabled(role)) return false;
  const nodeAllowsWrite =
    node.type === 'agent' &&
    node.memory?.write !== 'none' &&
    (node.memory?.write === 'role' || node.config?.memoryWrite === true);
  return (
    nodeAllowsWrite &&
    host.spec.memory?.enabled !== false &&
    host.spec.memory?.write !== 'none' &&
    host.memoryHooks !== undefined
  );
}

/**
 * Resolves the role memory scope fields passed to MemoryNodeHooks. Role spec
 * `memory.scope` wins when configured; without a project binding the runtime
 * falls back to the available scope identifier.
 */
function resolveHookMemoryScope(
  host: NodeRuntimeHost,
  role: RoleSpec,
): { readonly sessionId?: string; readonly projectId?: string } | undefined {
  if (roleMemoryDisabled(role)) return undefined;
  const configured = typeof role.memory === 'object' ? role.memory.scope : undefined;
  if (configured === 'project') {
    if (host.projectId !== undefined) return { projectId: host.projectId };
    if (host.sessionId !== undefined) return { sessionId: host.sessionId };
    return undefined;
  }
  if (configured === 'session') {
    if (host.sessionId !== undefined) {
      return {
        sessionId: host.sessionId,
        ...(host.projectId !== undefined ? { projectId: host.projectId } : {}),
      };
    }
    if (host.projectId !== undefined) return { projectId: host.projectId };
    return undefined;
  }
  if (host.sessionId !== undefined) {
    return {
      sessionId: host.sessionId,
      ...(host.projectId !== undefined ? { projectId: host.projectId } : {}),
    };
  }
  if (host.projectId !== undefined) return { projectId: host.projectId };
  return undefined;
}

/** Lists memory tools that would be exposed but are suppressed by missing scope. */
function suppressedMemoryTools(
  host: NodeRuntimeHost,
  node: NodeSpec,
  role: RoleSpec,
): string[] {
  if (node.type !== 'agent' || host.memoryHooks === undefined) return [];
  if (resolveHookMemoryScope(host, role) !== undefined) return [];
  const roleTools = new Set(roleAllowedTools(role));
  const allow = node.tools?.allow;
  const deny = new Set(node.tools?.deny ?? []);
  const suppressed: string[] = [];
  for (const name of MEMORY_TOOL_NAMES) {
    if (!roleTools.has(name)) continue;
    if (allow !== undefined && !allow.includes(name)) continue;
    if (deny.has(name)) continue;
    if (name === 'memory_search' && (!roleMayUseMemoryTool(role.id, 'memory_search') || !memoryReadAllowed(host, node, role))) continue;
    if (name === 'remember' && (!roleMayUseMemoryTool(role.id, 'remember') || !memoryWriteAllowed(host, node, role))) continue;
    suppressed.push(name);
  }
  return suppressed;
}

function selectAgentTools(
  host: NodeRuntimeHost,
  node: NodeSpec,
  role: RoleSpec,
): SelectedTool[] {
  if (node.type === 'orchestrator') return [];
  if (node.type !== 'agent') return [];
  const roleTools = new Set(roleAllowedTools(role));
  const allow = node.tools?.allow;
  const deny = new Set(node.tools?.deny ?? []);
  const selected: SelectedTool[] = [];
  for (const name of roleTools) {
    if (allow !== undefined && !allow.includes(name)) continue;
    if (deny.has(name)) continue;
    if (name === EXEC_TOOL_NAME && host.disableExec === true) continue;
    const definition = BUILTIN_TOOL_REGISTRY.get(name);
    if (definition === undefined) continue;
    if ((MEMORY_TOOL_NAMES as readonly string[]).includes(name)) {
      if (host.memoryHooks === undefined) continue;
      // Without a session/project scope the tool would always fail; do not expose it.
      if (resolveHookMemoryScope(host, role) === undefined) continue;
      if (name === 'memory_search') {
        if (!roleMayUseMemoryTool(role.id, 'memory_search')) continue;
        if (!memoryReadAllowed(host, node, role)) continue;
      }
      if (name === 'remember') {
        if (!roleMayUseMemoryTool(role.id, 'remember')) continue;
        if (!memoryWriteAllowed(host, node, role)) continue;
      }
    }
    selected.push({ definition });
  }
  return selected.sort((a, b) => (a.definition.name < b.definition.name ? -1 : 1));
}

function toolSchemaHashOf(tools: readonly SelectedTool[]): string {
  return computeToolSchemaHash(
    tools.map((tool) => ({
      name: tool.definition.name,
      description: tool.definition.description,
      parameters: toJsonSchema(tool.definition.params),
    })),
  );
}

function toJsonSchema(schema: z.ZodType<Record<string, unknown>>): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { unrepresentable: 'any' }) as Record<string, unknown>;
  const { $schema: _schema, ...rest } = json;
  void _schema;
  return rest;
}

function truncateText(text: string, max = 20000): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n...(已截断)`;
}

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
    if (
      isRecord(value) &&
      value.kind === 'version' &&
      value.ref === baseVersion &&
      typeof value.sha256 === 'string'
    ) {
      const row = host.versions.getVersionRow(baseVersion);
      const fingerprint =
        row?.fingerprint ?? host.versions.readVersion(baseVersion)?.manifest.fingerprint;
      if (fingerprint !== undefined && value.sha256 !== fingerprint) {
        throw new ContractError(
          `state.${key} 引用的版本 ${baseVersion} sha256 与磁盘 manifest 不一致（${value.sha256} != ${fingerprint}）`,
        );
      }
      return;
    }
  }
}

function versionArtifactRef(host: NodeRuntimeHost, versionName: string): ArtifactRef {
  const row = host.versions.getVersionRow(versionName);
  if (row !== undefined) {
    return { kind: 'version', ref: row.versionName, sha256: row.fingerprint };
  }
  const fromDisk = host.versions.readVersion(versionName);
  if (fromDisk !== undefined) {
    return { kind: 'version', ref: versionName, sha256: fromDisk.manifest.fingerprint };
  }
  throw new ContractError(`版本 "${versionName}" 不存在`);
}

/**
 * True only when the node actually received inline code/file content: a
 * fenced code block inside an input string, or a non-empty code/file content
 * key (refs and plain requirement text are not inspection evidence).
 */
function isInlineCodeValue(key: string, value: unknown): boolean {
  const keyLooksLikeContent = /(^|_)(code|file|content|source|snippet|patch)(_|$)/i.test(key);
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.length === 0) return false;
    if (text.includes('```')) return true;
    return keyLooksLikeContent;
  }
  if (Array.isArray(value)) {
    return value.some(
      (entry) => typeof entry === 'string' && entry.trim().length > 0 && (entry.includes('```') || keyLooksLikeContent),
    );
  }
  return false;
}

function hasInlineInput(node: NodeSpec, state: WorkflowState): boolean {
  const inputs = 'inputs' in node && node.inputs !== undefined ? node.inputs : [];
  return inputs.some((key) => isInlineCodeValue(key, state[key]));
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

function outputFeedsFindingMerge(spec: WorkflowSpec, node: NodeSpec): boolean {
  const outputs = 'outputs' in node && node.outputs !== undefined ? node.outputs : [];
  if (outputs.length === 0) return false;
  return spec.nodes.some(
    (candidate) =>
      candidate.type === 'merge' &&
      candidate.strategy === 'findings' &&
      candidate.inputs.some((input) => outputs.includes(input)),
  );
}

function findFindingsInput(
  node: NodeSpec,
  state: WorkflowState,
): FindingsState | undefined {
  // Only declared node inputs are considered; never guess by state key name.
  const inputs = 'inputs' in node && node.inputs !== undefined ? node.inputs : [];
  for (const key of inputs) {
    if (isFindingsState(state[key])) return state[key] as FindingsState;
  }
  return undefined;
}

function stateTypeOf(host: NodeRuntimeHost, key: string): StateValueType | undefined {
  return resolveStateDeclarations(host.spec).get(key)?.type;
}

function assignAgentOutputs(
  host: NodeRuntimeHost,
  node: NodeSpec,
  values: {
    readonly findings?: FindingsState;
    readonly fixes?: FixesState;
    readonly ref?: ArtifactRef;
    readonly codeResult?: CodeResult;
    readonly raw?: unknown;
    readonly text?: string;
  },
): Record<string, unknown> {
  const outputs = 'outputs' in node && node.outputs !== undefined ? node.outputs : [];
  const delta: Record<string, unknown> = {};
  for (const output of outputs) {
    const type = stateTypeOf(host, output);
    if (values.ref !== undefined && (type === 'ref' || output.startsWith('code_'))) {
      delta[output] = values.ref;
    } else if (values.fixes !== undefined && (type === 'fixes' || /fix/i.test(output))) {
      delta[output] = values.fixes;
    } else if (values.findings !== undefined && (type === 'findings' || /review|finding/i.test(output))) {
      delta[output] = values.findings;
    } else if (values.codeResult !== undefined && /code/i.test(output) && type !== 'ref') {
      delta[output] = values.codeResult;
    } else if (values.raw !== undefined) {
      if (type === 'string') {
        delta[output] = typeof values.raw === 'string' ? values.raw : JSON.stringify(values.raw);
      } else {
        delta[output] = values.raw;
      }
    } else if (values.findings !== undefined) {
      delta[output] = values.findings;
    } else if (values.fixes !== undefined) {
      delta[output] = values.fixes;
    } else if (values.ref !== undefined) {
      delta[output] = values.ref;
    } else if (values.text !== undefined) {
      delta[output] = values.text;
    }
  }
  return delta;
}

function executeStagingTool(
  host: NodeRuntimeHost,
  toolName: string,
  args: Record<string, unknown>,
  workspace: AttemptWorkspace,
): ToolResult {
  switch (toolName) {
    case 'read_file': {
      const filePath = String(args.path);
      const content = workspace.read(filePath, {
        ...(typeof args.startLine === 'number' ? { startLine: args.startLine } : {}),
        ...(typeof args.endLine === 'number' ? { endLine: args.endLine } : {}),
      });
      return { ok: true, content: truncateText(content) };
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
      try {
        workspace.edit(filePath, oldText, newText, args.replaceAll === true);
      } catch (error) {
        // Replay after a crash between staging write and step commit: the
        // edit may already be applied.
        let current: string | undefined;
        try {
          current = workspace.read(filePath);
        } catch {
          current = undefined;
        }
        if (
          current !== undefined &&
          !current.includes(oldText) &&
          (newText.length === 0 || current.includes(newText))
        ) {
          return {
            ok: true,
            content: `已编辑 ${filePath}（检测到已应用）`,
            metadata: { files: [{ path: filePath, kind: 'update' }] },
          };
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
      if (/^\+\+\+\s+\/dev\/null\s*$/m.test(patchText)) {
        return {
          ok: false,
          content:
            '错误：apply_patch 不允许删除文件；删除只能通过 fix_result.deleted 提案并经过独立审批',
        };
      }
      const touched = workspace.applyPatch(patchText);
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
      const cwd = workspace.stagingDir;
      const timeout =
        typeof args.timeoutMs === 'number'
          ? args.timeoutMs
          : host.defaultCommandTimeoutMs ?? 30_000;
      const result = spawnSync(command, {
        shell: true,
        cwd,
        encoding: 'utf8',
        timeout,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });
      const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
      const exitCode = result.status ?? (result.error !== undefined ? 1 : 0);
      return {
        ok: exitCode === 0,
        content: truncateText(output.length > 0 ? output : `exitCode=${exitCode}`),
        metadata: { exitCode },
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

function createAttemptToolHandler(
  host: NodeRuntimeHost,
  node: NodeSpec,
  ctx: NodeAttemptContext,
  workspace: AttemptWorkspace,
  definition: RegisteredToolDefinition,
  role: RoleSpec,
): NonNullable<ToolDefinition['execute']> {
  const override = host.toolOverrides?.[definition.name];
  const baseHandler: NonNullable<ToolDefinition['execute']> = override
    ? async (args, toolCtx) => override(args, toolCtx)
    : async (args) => {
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
        return executeStagingTool(host, definition.name, args, workspace);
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
    const { row, existing } = host.journal.recordIntent(identity, requestFingerprint, {
      tool: definition.name,
      args: validatedArgs,
    });
    if (row.status === 'completed') {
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
  const invoke = async (
    messages: readonly ChatMessage[],
    invokeOptions: { readonly signal?: AbortSignal } = {},
  ): Promise<ChatModelResponse> => {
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
    const requestFingerprint = sha256CanonicalJson({
      systemPrompt: options.systemPrompt,
      tools: canonicalToolSchemas(
        options.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        })),
      ),
      messages: messages.map((message) => canonicalMessageRecord(message)),
    });
    const buildPromptState = (): PromptState =>
      promptStateFor(host, ctx.contextKey, ctx.epochNo, ctx.rolePrefixFingerprint);
    let promptState = buildPromptState();
    verifyPromptStateMatchesEpoch(host, ctx, promptState);
    const currentPrefix: CapturedPrefix = {
      rolePrefixFingerprint: ctx.rolePrefixFingerprint,
      requestPrefixFingerprint: promptState.requestPrefixFingerprint,
      epochNo: ctx.epochNo,
      tokenCount: promptState.tokenCount,
    };
    const { row } = host.journal.recordIntent(identity, requestFingerprint, {
      messages: messages.map((message) => canonicalMessageRecord(message)),
      prefix: currentPrefix,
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
      const cachedPrefix = extractCapturedPrefix(row.intent) ?? currentPrefix;
      recordUsage(cached, cachedPrefix);
      callIndex += 1;
      return cached;
    }
    if (row.status === 'failed' || row.status === 'interrupted') {
      throw new NodeExecutionError(
        'fatal',
        'replay_prefix_drift',
        `LLM 步骤 ${row.idempotencyKey} 状态为 ${row.status}，不能自动重放`,
      );
    }
    promptState = buildPromptState();
    verifyPromptStateMatchesEpoch(host, ctx, promptState);
    const effectivePrefix: CapturedPrefix = {
      rolePrefixFingerprint: ctx.rolePrefixFingerprint,
      requestPrefixFingerprint: promptState.requestPrefixFingerprint,
      epochNo: ctx.epochNo,
      tokenCount: promptState.tokenCount,
    };
    const effectiveMessages: ChatMessage[] = [
      { role: 'system', content: options.systemPrompt },
      ...promptState.messages.map((messageRow) => decodeMessageRow(messageRow)),
    ];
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
    let response: ChatModelResponse;
    try {
      response = await base.invoke(effectiveMessages, invokeOptions);
    } catch (error) {
      if (reservation.status === 'held') {
        try {
          host.budget.release(reservation.id);
        } catch {
          // best-effort release
        }
      }
      throw error;
    }
    const normalizedResponse: ChatModelResponse = {
      ...response,
      usage: normalizeCallUsage(response.usage),
    };
    const normalizedUsage = normalizedResponse.usage;
    const actual = (normalizedUsage?.inputTokens ?? 0) + (normalizedUsage?.outputTokens ?? 0);
    trackResponseToolCalls(normalizedResponse);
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
      host.journal.completeStep(row.idempotencyKey, normalizedResponse);
      appendAttemptMessageRow(host, ctx, assistantMessage);
      refreshContextProgress(host, ctx);
    });
    recordUsage(normalizedResponse, effectivePrefix);
    callIndex += 1;
    host.testHooks?.afterStep?.('llm', row.idempotencyKey);
    if (budgetError !== undefined) {
      host.onBudgetExhausted(budgetError);
      throw budgetError;
    }
    return normalizedResponse;
  };
  return {
    modelRef: base.modelRef,
    model: base.model,
    invoke,
    async *stream(messages, invokeOptions = {}) {
      const response = await invoke(messages, invokeOptions);
      if (response.reasoning !== undefined && response.reasoning.length > 0) {
        yield { type: 'reasoning', delta: response.reasoning };
      }
      if (response.content.length > 0) yield { type: 'text', delta: response.content };
      yield { type: 'done', response };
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
      try {
        const provided = await host.approvalProvider({
          kind: 'tool',
          approvalId: approval.id,
          runId: host.runId,
          nodeId: node.id,
          prompt: `是否允许工具 ${request.tool}？`,
          payload: request,
          reason: request.purpose,
        });
        answer = {
          decision: provided.decision,
          ...(provided.reason !== undefined ? { reason: provided.reason } : {}),
          ...(provided.actor !== undefined ? { actor: provided.actor } : {}),
        };
      } catch (error) {
        answer = {
          decision: 'deny',
          reason: `approval_error: ${error instanceof Error ? error.message : String(error)}`,
          actor: 'system',
        };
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
// Agent / orchestrator contract handling
// ---------------------------------------------------------------------------

function parseReviewContract(
  host: NodeRuntimeHost,
  node: NodeSpec,
  state: WorkflowState,
  ctx: NodeAttemptContext,
  toolEvents: readonly ToolEvent[],
  text: string,
  baseVersion: string | undefined,
): Record<string, unknown> {
  const fence = extractJsonFence(text);
  if (!fence.ok) throw new ContractError(fence.error ?? 'review_result 解析失败');
  const validation = validateReviewResult(fence.value, {
    ...(typeof state.fixRounds === 'number' ? { expectedIteration: state.fixRounds } : {}),
    ...(baseVersion !== undefined ? { expectedCodeVersion: baseVersion } : {}),
  });
  if (!validation.ok || validation.value === undefined) {
    throw new ContractError(`review_result 契约校验失败：${validation.errors.join('; ')}`);
  }
  for (const warning of validation.warnings) {
    ctx.decisions.push({ kind: 'contract.warning', detail: warning });
  }
  const evidenceError = checkReviewEvidence(validation.value, {
    successfulToolEvents: toolEvents.filter((event) => event.status === 'ok').length,
    inlineInputsDelivered: hasInlineInput(node, state),
  });
  if (evidenceError !== undefined) throw new ContractError(evidenceError);
  const delta = assignAgentOutputs(host, node, { findings: validation.value });
  if (!outputFeedsFindingMerge(host.spec, node)) {
    delta.blockingCount = computeBlockingCount(
      validation.value.findings,
      state.severeOnly === true,
    );
  }
  ctx.decisions.push({
    kind: 'review.result',
    detail: `findings=${validation.value.findings.length}`,
    outcome: 'validated',
  });
  return delta;
}

function appendSkipNote(item: FixItem, path: string, reason: string): FixItem {
  const addition = `删除未获批准（${path}）：${reason}`;
  return {
    finding_id: item.finding_id,
    status: 'skipped',
    note: item.note.trim().length > 0 ? `${item.note}；${addition}` : addition,
  };
}

async function parseFixContract(
  host: NodeRuntimeHost,
  node: NodeSpec,
  state: WorkflowState,
  ctx: NodeAttemptContext,
  text: string,
  workspace: AttemptWorkspace,
  baseVersion: string | undefined,
): Promise<Record<string, unknown>> {
  const fence = extractJsonFence(text);
  if (!fence.ok) throw new ContractError(fence.error ?? 'fix_result 解析失败');
  const findingsState = findFindingsInput(node, state);
  const allFindings = findingsState?.findings ?? [];
  const allIds = allFindings
    .map((finding) => finding.id)
    .filter((id): id is string => id !== undefined);
  // up-to only requires blocking findings (severe+general, or severe only);
  // exact/polish rounds cover every finding from the latest review.
  const severeOnly = state.severeOnly === true;
  const blockingIds = allFindings
    .filter((finding) =>
      severeOnly ? finding.severity === '严重' : finding.severity !== '建议',
    )
    .map((finding) => finding.id)
    .filter((id): id is string => id !== undefined);
  const requiredIds = state.roundsMode === 'exact' ? allIds : blockingIds;
  const validation = validateFixResult(fence.value, {
    requiredFindingIds: requiredIds,
    allowedFindingIds: allIds,
  });
  if (!validation.ok || validation.value === undefined) {
    throw new ContractError(`fix_result 契约校验失败：${validation.errors.join('; ')}`);
  }
  for (const warning of validation.warnings) {
    ctx.decisions.push({ kind: 'contract.warning', detail: warning });
  }
  let fixes: FixItem[] = validation.value.fixes.map((item) => ({ ...item }));
  const approvedDeletions: Array<{ readonly approvalId: string; readonly path: string }> = [];
  const approvedPaths: string[] = [];
  const deniedProposals: Array<{
    readonly path: string;
    readonly reason: string;
    readonly findingId?: string;
  }> = [];

  for (const proposal of validation.value.deleted) {
    let normalizedPath: string;
    try {
      normalizedPath = normalizeVersionPath(proposal.path);
    } catch (error) {
      throw new ContractError(`删除提案路径非法：${error instanceof Error ? error.message : String(error)}`);
    }
    const existingPending = host.deletionApprovals
      .listByRun(host.runId)
      .find(
        (row) =>
          row.nodeId === node.id &&
          row.path === normalizedPath &&
          row.attemptKey === ctx.attemptKey &&
          (row.status === 'pending' || row.status === 'approved' || row.status === 'denied'),
      );
    let sha256: string;
    let size: number;
    if (existingPending !== undefined) {
      sha256 = existingPending.sha256;
      size = existingPending.size;
    } else {
      let content: string | undefined;
      try {
        content = workspace.read(normalizedPath);
      } catch {
        content = undefined;
      }
      if (content === undefined) {
        throw new ContractError(`删除提案文件不存在：${normalizedPath}`);
      }
      const buffer = Buffer.from(content, 'utf8');
      sha256 = sha256Buffer(buffer);
      size = buffer.length;
    }
    const defaultItem = fixes.find((item) => item.note.includes(normalizedPath));
    const reason =
      proposal.reason.trim().length > 0
        ? proposal.reason
        : defaultItem?.note.trim().length
          ? defaultItem.note
          : `fix_result 提议删除 ${normalizedPath}`;
    let approval =
      existingPending ??
      host.deletionApprovals.propose({
        runId: host.runId,
        nodeId: node.id,
        path: normalizedPath,
        sha256,
        size,
        reason,
        ...(proposal.findingId !== undefined ? { findingId: proposal.findingId } : {}),
        executionKey: ctx.executionKey,
        attemptKey: ctx.attemptKey,
      });
    if (!ctx.approvalIds.includes(approval.id)) ctx.approvalIds.push(approval.id);
    if (approval.status === 'pending') {
      host.emitEvent('approval.requested', {
        approvalId: approval.id,
        kind: 'deletion',
        nodeId: node.id,
        path: normalizedPath,
        sha256,
        size,
        reason,
      });
      let answer: { decision: 'approve' | 'deny'; reason?: string; actor?: string };
      if (host.interactionMode === 'non_interactive') {
        answer = { decision: 'deny', reason: 'non_interactive', actor: 'system' };
      } else if (host.autoApproveApprovals === true) {
        answer = { decision: 'approve', reason: 'auto_approved', actor: 'policy' };
      } else {
        try {
          const provided = await host.approvalProvider({
            kind: 'deletion',
            approvalId: approval.id,
            runId: host.runId,
            nodeId: node.id,
            prompt: `批准删除 ${normalizedPath}？`,
            path: normalizedPath,
            sha256,
            size,
            reason,
            payload: { path: normalizedPath, sha256, size, reason, findingId: proposal.findingId },
          });
          answer = {
            decision: provided.decision,
            ...(provided.reason !== undefined ? { reason: provided.reason } : {}),
            ...(provided.actor !== undefined ? { actor: provided.actor } : {}),
          };
        } catch (error) {
          answer = {
            decision: 'deny',
            reason: `approval_error: ${error instanceof Error ? error.message : String(error)}`,
            actor: 'system',
          };
        }
      }
      const decided = host.deletionApprovals.decide(approval.id, answer);
      approval = decided.row;
      host.emitEvent('approval.resolved', {
        approvalId: approval.id,
        kind: 'deletion',
        decision: approval.decision?.decision ?? answer.decision,
        ...(approval.decision?.reason !== undefined ? { reason: approval.decision.reason } : {}),
      });
    }
    ctx.decisions.push({
      kind: 'deletion',
      detail: `${normalizedPath} (${sha256}, ${size} bytes)`,
      outcome: approval.status === 'approved' ? 'approved' : 'denied',
      reason: approval.decision?.reason ?? approval.reason,
    });
    if (approval.status === 'approved') {
      const alreadyDeleted = workspace.deletedPaths().includes(normalizedPath);
      if (!alreadyDeleted) {
        let currentContent: string;
        try {
          currentContent = workspace.read(normalizedPath);
        } catch {
          throw new ContractError(`删除审批目标文件不存在：${normalizedPath}`);
        }
        const currentBuffer = Buffer.from(currentContent, 'utf8');
        if (
          sha256Buffer(currentBuffer) !== approval.sha256 ||
          currentBuffer.length !== approval.size
        ) {
          throw new ContractError(
            `删除审批哈希不匹配：${normalizedPath}（当前 ${sha256Buffer(currentBuffer)}/${currentBuffer.length}，审批 ${approval.sha256}/${approval.size}）`,
          );
        }
      }
      workspace.delete(normalizedPath);
      approvedPaths.push(normalizedPath);
      approvedDeletions.push({ approvalId: approval.id, path: normalizedPath });
    } else {
      deniedProposals.push({
        path: normalizedPath,
        reason: approval.decision?.reason ?? approval.reason,
        ...(proposal.findingId !== undefined
          ? { findingId: proposal.findingId }
          : approval.findingId !== undefined
            ? { findingId: approval.findingId }
            : {}),
      });
    }
  }

  for (const denied of deniedProposals) {
    let targetIndex = -1;
    if (denied.findingId !== undefined) {
      targetIndex = fixes.findIndex((item) => item.finding_id === denied.findingId);
    }
    if (targetIndex === -1) {
      targetIndex = fixes.findIndex((item) => item.note.includes(denied.path));
    }
    if (targetIndex === -1 && fixes.length === 1) targetIndex = 0;
    if (targetIndex >= 0) {
      fixes = fixes.map((item, index) =>
        index === targetIndex ? appendSkipNote(item, denied.path, denied.reason) : item,
      );
    }
  }

  const commitKey = `${ctx.attemptKey}:commit`;
  const existingVersion = host.versions.findVersionByCommitKey(commitKey);
  if (existingVersion !== undefined) {
    for (const approved of approvedDeletions) {
      host.deletionApprovals.markApplied(approved.approvalId, existingVersion.versionName);
    }
    const fixesState: FixesState = {
      fixes,
      ...(approvedPaths.length > 0 ? { deleted: [...approvedPaths].sort() } : {}),
    };
    const ref: ArtifactRef = {
      kind: 'version',
      ref: existingVersion.versionName,
      sha256: existingVersion.fingerprint,
    };
    ctx.outputRefs.push({ kind: 'version', ref: ref.ref, sha256: ref.sha256 ?? existingVersion.fingerprint });
    ctx.decisions.push({
      kind: 'version.commit',
      detail: `${existingVersion.versionName} fingerprint=${existingVersion.fingerprint}`,
      outcome: 'reused',
    });
    workspace.discard();
    const delta = assignAgentOutputs(host, node, { fixes: fixesState, ref });
    delta.fixRounds = Number(state.fixRounds ?? 0) + 1;
    return delta;
  }
  let preValidation: ReturnType<AttemptWorkspace['validation']>;
  try {
    preValidation = workspace.validation();
  } catch (error) {
    if (error instanceof StagingError) throw new ContractError(`staging 校验失败：${error.message}`);
    throw error;
  }
  const changed = [...new Set([...preValidation.changedPaths, ...preValidation.deletedPaths])].sort();
  const diskClaimError = checkFixDiskClaims(fixes, changed);
  if (diskClaimError !== undefined) throw new ContractError(diskClaimError);
  for (const changedPath of preValidation.changedPaths) {
    const buffer = preValidation.files.get(changedPath);
    if (buffer !== undefined && buffer.length === 0) {
      throw new ContractError(`staged 文件为空：${changedPath}`);
    }
  }

  let versionRef: ArtifactRef | undefined;
  if (changed.length > 0) {
    let committed;
    try {
      committed = workspace.commit({ commitKey });
    } catch (error) {
      if (error instanceof StagingError) {
        throw new ContractError(`版本提交校验失败：${error.message}`);
      }
      throw error;
    }
    for (const approved of approvedDeletions) {
      const firstApply = host.deletionApprovals.markApplied(approved.approvalId, committed.version);
      if (!firstApply) {
        ctx.decisions.push({
          kind: 'deletion.applied',
          detail: approved.path,
          outcome: 'already_applied',
        });
      }
    }
    versionRef = manifestArtifactRef(committed);
    ctx.decisions.push({
      kind: 'version.commit',
      detail: `${committed.version} fingerprint=${committed.fingerprint}`,
      outcome: committed.alreadyCommitted ? 'reused' : 'created',
    });
    ctx.outputRefs.push({
      kind: 'version',
      ref: committed.version,
      sha256: committed.fingerprint,
    });
  } else if (baseVersion !== undefined) {
    try {
      versionRef = versionArtifactRef(host, baseVersion);
    } catch {
      versionRef = undefined;
    }
  }

  const fixesState: FixesState = {
    fixes,
    ...(approvedPaths.length > 0 ? { deleted: [...approvedPaths].sort() } : {}),
  };
  const delta = assignAgentOutputs(host, node, {
    fixes: fixesState,
    ...(versionRef !== undefined ? { ref: versionRef } : {}),
  });
  delta.fixRounds = Number(state.fixRounds ?? 0) + 1;
  return delta;
}

function parseCodeContract(
  host: NodeRuntimeHost,
  node: NodeSpec,
  state: WorkflowState,
  ctx: NodeAttemptContext,
  text: string,
  workspace: AttemptWorkspace,
): Record<string, unknown> {
  void state;
  const commitKey = `${ctx.attemptKey}:commit`;
  const existingVersion = host.versions.findVersionByCommitKey(commitKey);
  const staged =
    existingVersion !== undefined
      ? existingVersion.manifest.files.map((file) => file.path)
      : workspace.listFiles();
  let codeResult: CodeResult;
  const fence = extractJsonFence(text);
  if (fence.ok) {
    const validation = validateCodeResult(fence.value);
    if (!validation.ok || validation.value === undefined) {
      throw new ContractError(`code_result 契约校验失败：${validation.errors.join('; ')}`);
    }
    for (const warning of validation.warnings) {
      ctx.decisions.push({ kind: 'contract.warning', detail: warning });
    }
    codeResult = validation.value;
  } else if (staged.length > 0 && (fence.error ?? '').includes('缺少')) {
    codeResult = codeResultFromManifestFiles(staged);
  } else {
    throw new ContractError(fence.error ?? 'code_result 解析失败');
  }
  const fileCheck = checkCodeResultAgainstFiles(codeResult, staged);
  if (fileCheck !== undefined) throw new ContractError(fileCheck);
  if (existingVersion !== undefined) {
    const ref: ArtifactRef = {
      kind: 'version',
      ref: existingVersion.versionName,
      sha256: existingVersion.fingerprint,
    };
    ctx.outputRefs.push({ kind: 'version', ref: ref.ref, sha256: existingVersion.fingerprint });
    ctx.decisions.push({
      kind: 'version.commit',
      detail: `${existingVersion.versionName} fingerprint=${existingVersion.fingerprint}`,
      outcome: 'reused',
    });
    return assignAgentOutputs(host, node, { ref, codeResult });
  }
  let validation: ReturnType<AttemptWorkspace['validation']>;
  try {
    validation = workspace.validation();
  } catch (error) {
    if (error instanceof StagingError) throw new ContractError(`staging 校验失败：${error.message}`);
    throw error;
  }
  for (const changedPath of validation.changedPaths) {
    const buffer = validation.files.get(changedPath);
    if (buffer !== undefined && buffer.length === 0) {
      throw new ContractError(`staged 文件为空：${changedPath}`);
    }
  }
  let committed;
  try {
    committed = workspace.commit({ commitKey });
  } catch (error) {
    if (error instanceof StagingError) {
      throw new ContractError(`版本提交校验失败：${error.message}`);
    }
    throw error;
  }
  const ref = manifestArtifactRef(committed);
  ctx.outputRefs.push({ kind: 'version', ref: committed.version, sha256: committed.fingerprint });
  ctx.decisions.push({
    kind: 'version.commit',
    detail: `${committed.version} fingerprint=${committed.fingerprint}`,
    outcome: committed.alreadyCommitted ? 'reused' : 'created',
  });
  const delta = assignAgentOutputs(host, node, { ref, codeResult });
  return delta;
}

/** Validates raw output against built-in contracts or spec-declared custom contracts. */
function validateContractRaw(
  spec: WorkflowSpec,
  contract: string,
  raw: unknown,
  seen: Set<string> = new Set(),
): ContractValidationResult<unknown> {
  if ((BUILTIN_CONTRACT_IDS as readonly string[]).includes(contract)) {
    return validateBuiltinContract(contract, raw);
  }
  if (seen.has(contract)) {
    return { ok: false, errors: [`契约引用循环：${contract}`], warnings: [] };
  }
  seen.add(contract);
  const ref = spec.contracts?.[contract];
  if (ref === undefined) {
    return { ok: false, errors: [`未定义的契约 "${contract}"`], warnings: [] };
  }
  if (typeof ref === 'string') {
    return validateContractRaw(spec, ref, raw, seen);
  }
  return validateJsonSchemaValue(ref, raw);
}

function assignCustomContractOutputs(
  host: NodeRuntimeHost,
  node: NodeSpec,
  value: unknown,
): Record<string, unknown> {
  const outputs = 'outputs' in node && node.outputs !== undefined ? node.outputs : [];
  if (outputs.length === 0) return {};
  const delta: Record<string, unknown> = {};
  const coerce = (key: string, raw: unknown): unknown => {
    const type = stateTypeOf(host, key);
    return type === 'string' && typeof raw !== 'string' ? JSON.stringify(raw) : raw;
  };
  if (outputs.length === 1) {
    const key = outputs[0]!;
    delta[key] = coerce(key, value);
    return delta;
  }
  if (!isRecord(value)) {
    throw new ContractError(`节点 "${node.id}" 的自定义契约结果必须是对象才能映射到多个 outputs`);
  }
  for (const key of outputs) {
    if (!(key in value)) {
      throw new ContractError(`节点 "${node.id}" 的自定义契约结果缺少输出字段 "${key}"`);
    }
    delta[key] = coerce(key, value[key]);
  }
  return delta;
}

async function parseAgentResult(
  host: NodeRuntimeHost,
  node: NodeSpec,
  state: WorkflowState,
  ctx: NodeAttemptContext,
  result: {
    readonly text: string;
    readonly toolEvents: readonly ToolEvent[];
  },
  workspace: AttemptWorkspace,
  baseVersion: string | undefined,
): Promise<Record<string, unknown>> {
  const contract = node.type === 'agent' ? node.contract : undefined;
  if (contract === 'review_result') {
    return parseReviewContract(host, node, state, ctx, result.toolEvents, result.text, baseVersion);
  }
  if (contract === 'fix_result') {
    return await parseFixContract(host, node, state, ctx, result.text, workspace, baseVersion);
  }
  if (contract === 'code_result') {
    return parseCodeContract(host, node, state, ctx, result.text, workspace);
  }
  if (contract !== undefined) {
    if (host.spec.contracts?.[contract] === undefined) {
      throw new ContractError(`节点 "${node.id}" 引用了未知契约 "${contract}"`);
    }
    const fence = extractJsonFence(result.text);
    if (!fence.ok) throw new ContractError(fence.error ?? `契约 ${contract} 解析失败`);
    const validation = validateContractRaw(host.spec, contract, fence.value);
    if (!validation.ok || validation.value === undefined) {
      throw new ContractError(`契约 ${contract} 校验失败：${validation.errors.join('; ')}`);
    }
    for (const warning of validation.warnings) {
      ctx.decisions.push({ kind: 'contract.warning', detail: warning });
    }
    const delta = assignCustomContractOutputs(host, node, validation.value);
    ctx.decisions.push({ kind: 'contract.result', detail: `contract=${contract}`, outcome: 'validated' });
    return delta;
  }
  // No contract: accept raw text or a JSON fence.
  const outputs = 'outputs' in node && node.outputs !== undefined ? node.outputs : [];
  const first = outputs[0];
  const type = first !== undefined ? stateTypeOf(host, first) : undefined;
  if (first !== undefined && type === 'string') {
    return { [first]: result.text };
  }
  const fence = extractJsonFence(result.text);
  if (fence.ok) {
    return assignAgentOutputs(host, node, { raw: fence.value });
  }
  if (first !== undefined) {
    return assignAgentOutputs(host, node, { text: result.text });
  }
  return {};
}

// ---------------------------------------------------------------------------
// Agent / orchestrator node execution
// ---------------------------------------------------------------------------

function deriveChildSeedVersions(
  host: NodeRuntimeHost,
  node: NodeSpec,
  state: WorkflowState,
): SeededVersionSpec[] {
  const seeds: SeededVersionSpec[] = [];
  const addSeed = (name: string | undefined): void => {
    if (name === undefined || seeds.some((seed) => seed.targetName === name)) return;
    try {
      if (host.versions.readVersion(name) === undefined) return;
    } catch {
      // Corrupt/missing sources surface when the child actually reads them.
      return;
    }
    seeds.push({ sourceRunDir: host.runDir, sourceVersion: name, targetName: name });
  };
  addSeed('code_base');
  if (isRecord(state.code_ref) && typeof state.code_ref.ref === 'string') {
    addSeed(state.code_ref.ref);
  }
  for (const inputKey of 'inputs' in node && node.inputs !== undefined ? node.inputs : []) {
    addSeed(readVersionRef(state[inputKey]));
  }
  return seeds;
}

/** Derives plan-child input keys that are safe to inherit from the parent state. */
function buildPlanChildInput(
  host: NodeRuntimeHost,
  state: WorkflowState,
  childSpec: WorkflowSpec,
): Record<string, unknown> {
  const declarations = resolveStateDeclarations(childSpec);
  const input: Record<string, unknown> = {};
  if (declarations.has('code_ref') && isRecord(state.code_ref)) {
    input.code_ref = state.code_ref;
  }
  if (declarations.has('input_kind') && typeof state.input_kind === 'string') {
    const hasBaseVersion =
      host.versions.latestVersion() !== undefined ||
      (isRecord(state.code_ref) && typeof state.code_ref.ref === 'string');
    if (state.input_kind !== 'requirement' || hasBaseVersion) {
      input.input_kind = state.input_kind;
    }
  }
  if (declarations.has('requirement')) {
    const explicit = childSpec.state?.requirement?.initial;
    if (
      (typeof explicit !== 'string' || explicit.trim().length === 0) &&
      typeof state.requirement === 'string' &&
      state.requirement.trim().length > 0
    ) {
      input.requirement = state.requirement;
    }
  }
  if (
    declarations.has('maxIterations') &&
    childSpec.state?.maxIterations === undefined &&
    typeof state.maxIterations === 'number'
  ) {
    input.maxIterations = state.maxIterations;
  }
  if (
    declarations.has('roundsMode') &&
    childSpec.state?.roundsMode === undefined &&
    typeof state.roundsMode === 'string'
  ) {
    input.roundsMode = state.roundsMode;
  }
  if (
    declarations.has('severeOnly') &&
    childSpec.state?.severeOnly === undefined &&
    typeof state.severeOnly === 'boolean'
  ) {
    input.severeOnly = state.severeOnly;
  }
  return input;
}

function buildPlanHostForOrchestrator(
  host: NodeRuntimeHost,
  node: Extract<NodeSpec, { type: 'orchestrator' }>,
  ctx: NodeAttemptContext,
  state: WorkflowState,
): PlanExecutionHost {
  const seedVersions = deriveChildSeedVersions(host, node, state);
  return {
    owner: host.owner,
    runId: host.runId,
    nodeId: node.id,
    runsRoot: host.runsRoot,
    parentSpec: host.spec,
    parentSpecHash: host.specHash,
    depth: host.depth,
    executionNo: ctx.executionNo,
    attemptNo: ctx.attemptNo,
    budget: host.budget,
    approvalPolicy: host.planApprovalPolicy,
    ...(host.autoApprovePlans !== undefined ? { autoApprovePlans: host.autoApprovePlans } : {}),
    interactionMode: host.interactionMode,
    approvals: host.approvals,
    approvalProvider: async (request) => {
      const provided = await host.approvalProvider({
        kind: 'plan',
        ...(request.approvalId !== undefined ? { approvalId: request.approvalId } : {}),
        runId: request.runId,
        nodeId: request.nodeId,
        prompt: request.prompt,
        payload: request,
      });
      return {
        decision: provided.decision,
        ...(provided.reason !== undefined ? { reason: provided.reason } : {}),
        ...(provided.actor !== undefined ? { actor: provided.actor } : {}),
      };
    },
    ...(node.config?.maxPlanSteps !== undefined ? { maxPlanSteps: node.config.maxPlanSteps } : {}),
    resolveTemplate: host.resolveTemplate,
    ...(host.knownTemplates !== undefined ? { knownTemplates: host.knownTemplates } : {}),
    emitEvent: (type, data) => {
      host.emitEvent(type as WorkflowEventType, data);
    },
    ...(seedVersions.length > 0 ? { seedVersions } : {}),
    childInput: buildPlanChildInput(host, state, host.spec),
    executeChildRun: async (request) =>
      host.executeChildRun({
        ...(request.runId !== undefined ? { runId: request.runId } : {}),
        kind: 'plan',
        spec: request.spec,
        input: buildPlanChildInput(host, state, request.spec),
        parentRunId: request.parentRunId,
        depth: request.depth,
        budget: request.budget,
        provenance: request.provenance,
        ...(request.seedVersions !== undefined && request.seedVersions.length > 0
          ? { seedVersions: request.seedVersions }
          : seedVersions.length > 0
            ? { seedVersions }
            : {}),
        signal: host.signal,
      }),
  };
}

async function executePlanForOrchestrator(
  host: NodeRuntimeHost,
  node: Extract<NodeSpec, { type: 'orchestrator' }>,
  ctx: NodeAttemptContext,
  state: WorkflowState,
  planInput: unknown,
): Promise<PlanExecutionResult> {
  const planHost = buildPlanHostForOrchestrator(host, node, ctx, state);
  const planResult = await executePlan(planHost, planInput);
  if (planResult.childResult !== undefined && planResult.childResult.status !== 'completed') {
    const child = planResult.childResult;
    if (child.status === 'budget_exhausted') {
      const budgetError = new BudgetExhaustedError(
        `计划子 run ${child.runId} 预算耗尽：${child.error?.message ?? ''}`,
      );
      host.onBudgetExhausted(budgetError);
      throw budgetError;
    }
    if (child.status === 'cancelled') {
      throw new CancelledError(`计划子 run ${child.runId} 已取消`);
    }
    throw new NodeExecutionError(
      'fatal',
      child.error?.code ?? 'plan_child_failed',
      child.error?.message ?? `计划子 run ${child.runId} 失败（${child.status}）`,
    );
  }
  ctx.decisions.push({
    kind: 'plan',
    detail: `kind=${planResult.planKind} planRecordId=${planResult.planRecordId}${
      planResult.specHash !== undefined ? ` specHash=${planResult.specHash}` : ''
    }`,
    outcome: planResult.status,
    ...(planResult.reason !== undefined ? { reason: planResult.reason } : {}),
  });
  if (planResult.mermaid !== undefined) {
    ctx.decisions.push({ kind: 'plan.mermaid', detail: planResult.mermaid });
  }
  return planResult;
}

function planOutputValues(planResult: PlanExecutionResult): Record<string, unknown> {
  return {
    kind: planResult.planKind,
    status: planResult.status,
    planRecordId: planResult.planRecordId,
    ...(planResult.specHash !== undefined ? { specHash: planResult.specHash } : {}),
    ...(planResult.childRunId !== undefined ? { childRunId: planResult.childRunId } : {}),
    ...(planResult.reply !== undefined ? { reply: planResult.reply } : {}),
    ...(planResult.reason !== undefined ? { reason: planResult.reason } : {}),
    ...(planResult.childResult !== undefined ? { childState: planResult.childResult.state } : {}),
  };
}

function applyPlanChildUsage(delta: Record<string, unknown>, planResult: PlanExecutionResult): void {
  if (planResult.childResult === undefined) return;
  const childUsage = planResult.childResult.state.usage;
  if (isRecord(childUsage) && typeof childUsage.calls === 'number') {
    delta.usage = childUsage;
  }
}

const ORCHESTRATOR_AUX_OUTPUTS = new Set(['round_resolution', 'input_kind']);

function orchestratorRouteDelta(
  host: NodeRuntimeHost,
  node: NodeSpec,
  outputRoute: Record<string, unknown>,
  extraDelta: Record<string, unknown>,
): Record<string, unknown> {
  const outputs = 'outputs' in node && node.outputs !== undefined ? node.outputs : [];
  const declarations = resolveStateDeclarations(host.spec);
  const delta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extraDelta)) {
    if (!declarations.has(key)) continue;
    if ((key === 'round_resolution' || key === 'input_kind') && !outputs.includes(key)) continue;
    delta[key] = value;
  }
  const primary =
    outputs.find((output) => output === 'orchestrator_route') ??
    outputs.find((output) => !ORCHESTRATOR_AUX_OUTPUTS.has(output));
  if (primary !== undefined) {
    const type = stateTypeOf(host, primary);
    if (type === 'string') {
      delta[primary] = typeof outputRoute.reply === 'string' ? outputRoute.reply : JSON.stringify(outputRoute);
    } else {
      delta[primary] = outputRoute;
    }
  }
  return delta;
}

interface OrchestratorRoundDecision {
  readonly kind: string;
  readonly detail: string;
  readonly outcome?: string;
  readonly reason?: string;
}

function resolveOrchestratorRounds(
  state: WorkflowState,
  intent: OrchestratorRoute['intent'],
  messageRound?: number,
  messageRoundsMode?: RoundsMode,
): { readonly delta: Record<string, unknown>; readonly decision?: OrchestratorRoundDecision } {
  if (!isRecord(state.round_context)) return { delta: {} };
  const context = state.round_context;
  const readNumber = (key: string): number | undefined =>
    typeof context[key] === 'number' ? (context[key] as number) : undefined;
  const readMode = (key: string): RoundsMode | undefined =>
    context[key] === 'up-to' || context[key] === 'exact' ? (context[key] as RoundsMode) : undefined;
  const configRaw = context.config;
  try {
    const resolution = resolveRoundSettings({
      ...(readNumber('cliRound') !== undefined ? { cliRound: readNumber('cliRound')! } : {}),
      ...(readMode('cliRoundsMode') !== undefined
        ? { cliRoundsMode: readMode('cliRoundsMode')! }
        : {}),
      ...(messageRound !== undefined ? { messageRound } : {}),
      ...(messageRoundsMode !== undefined ? { messageRoundsMode } : {}),
      ...(readNumber('sessionRound') !== undefined
        ? { sessionRound: readNumber('sessionRound')! }
        : {}),
      ...(readMode('sessionRoundsMode') !== undefined
        ? { sessionRoundsMode: readMode('sessionRoundsMode')! }
        : {}),
      ...(configRaw !== undefined && configRaw !== null
        ? { config: configRaw as unknown as RoundsConfig }
        : {}),
      intent,
    });
    const serialized = JSON.parse(JSON.stringify(resolution)) as Record<string, unknown>;
    return {
      delta: {
        maxIterations: resolution.rounds,
        roundsMode: resolution.roundsMode,
        round_resolution: serialized,
      },
      decision: {
        kind: 'orchestrator.rounds',
        detail: `rounds=${resolution.rounds} source=${resolution.roundsSource} mode=${resolution.roundsMode} modeSource=${resolution.roundsModeSource}`,
        outcome: 'resolved',
        ...(resolution.notes.length > 0 ? { reason: resolution.notes.join('; ') } : {}),
      },
    };
  } catch (error) {
    if (error instanceof RoundsValidationError) {
      throw new NodeExecutionError('fatal', 'rounds_invalid', error.message);
    }
    throw error;
  }
}

function degradeOrchestratorOutput(
  host: NodeRuntimeHost,
  node: Extract<NodeSpec, { type: 'orchestrator' }>,
  ctx: NodeAttemptContext,
  state: WorkflowState,
  mode: 'route' | 'plan',
  reason: string,
): { readonly delta: Record<string, unknown> } {
  const reply = `编排器输出非法，已降级为直接回复（第 ${ctx.attemptNo} 次尝试）：${reason}`;
  ctx.decisions.push({
    kind: 'orchestrator.degraded',
    detail: `attempts=${ctx.attemptNo} mode=${mode}`,
    outcome: 'ask',
    reason,
  });
  if (mode === 'route') {
    const resolution = resolveOrchestratorRounds(state, 'ask', undefined, undefined);
    if (resolution.decision !== undefined) ctx.decisions.push(resolution.decision);
    const degradedRoute: Record<string, unknown> = {
      intent: 'ask',
      reply,
      degraded: true,
      degradation_reason: reason,
      attempts: ctx.attemptNo,
    };
    return { delta: orchestratorRouteDelta(host, node, degradedRoute, resolution.delta) };
  }
  const outputValue: Record<string, unknown> = {
    kind: 'ask',
    status: 'executed',
    reply,
    degraded: true,
    reason,
    attempts: ctx.attemptNo,
  };
  return { delta: assignAgentOutputs(host, node, { raw: outputValue, text: reply }) };
}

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
      const limits = resolveEffectiveLimits({
        node: {
          ...(node.type === 'agent' && node.limits !== undefined ? node.limits : {}),
          ...(node.type === 'agent' && node.budget !== undefined ? node.budget : {}),
          ...(node.type === 'agent' && node.config?.maxToolRounds !== undefined
            ? { maxToolRounds: node.config.maxToolRounds }
            : {}),
        },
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
      if (result.finishReason === 'max_rounds') {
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

function normalizeApprovalResumeValue(value: unknown): {
  readonly decision: 'approve' | 'deny';
  readonly reason?: string;
} {
  if (value === 'approve' || value === 'deny') return { decision: value };
  if (isRecord(value)) {
    const decision = value.decision;
    if (decision === 'approve' || decision === 'deny') {
      return {
        decision,
        ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
      };
    }
  }
  throw new ContractError(
    `human_approval 恢复值无效：期望 "approve" | "deny" 或 { decision }，收到 ${JSON.stringify(value)}`,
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
      const child = await host.executeChildRun({
        runId: subworkflowChildRunId(host, node.id, ctx.executionNo, ctx.attemptNo),
        kind: 'subworkflow',
        spec: childSpec,
        input: childInput,
        parentRunId: host.runId,
        depth: host.depth + 1,
        budget: childBudget,
        ...(seedVersions.length > 0 ? { seedVersions } : {}),
        signal: host.signal,
      });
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
