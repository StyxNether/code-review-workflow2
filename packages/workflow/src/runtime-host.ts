import {
  ContractError,
  type BudgetExhaustedError,
  type CodeResult,
  type NodeExecutionError,
} from './contracts.js';
import type { ContextBinding, NodeContextStore } from './context.js';
import type { CoreRuntimePort, ToolDefinition, ToolEvent } from './core-port.js';
import type { EphemeralWorkflowEventType, WorkflowEventType } from './event-types.js';
import type {
  ApprovalService,
  AttemptService,
  BudgetPort,
  DeletionApprovalService,
  StepJournalService,
} from './persistence.js';
import type { PlanApprovalPolicy } from './plans.js';
import type { WorkLogRecord, WorkLogUsageEntry } from './records.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import {
  resolveStateDeclarations,
  type NodeSpec,
  type RoleSpec,
  type StateValueType,
  type WorkflowSpec,
} from './spec.js';
import type { SeededVersionSpec, VersionStore } from './staging.js';
import type { ArtifactRef, FindingsState, FixesState, WorkflowState } from './state.js';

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
  /** Aborted when the runtime cancels/times out this approval waiter. */
  readonly signal?: AbortSignal;
}

export interface UserApprovalDecision {
  readonly decision: 'approve' | 'deny';
  readonly reason?: string;
  readonly actor?: string;
  /** Settle this waiter without mutating a shared pending spec-patch revision. */
  readonly preserveRevision?: boolean;
}

export type UserApprovalProvider = (
  request: UserApprovalRequest,
) => Promise<UserApprovalDecision> | UserApprovalDecision;

export interface RuntimeTestHooks {
  readonly afterStep?: (kind: 'llm' | 'tool', idempotencyKey: string) => void;
  readonly afterAttemptWorkLog?: (info: {
    readonly nodeId: string;
    readonly attemptKey: string;
    readonly outcome: string;
  }) => void;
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
  /** Explicit human approval decision used to resume an interrupted child run. */
  readonly resume?: unknown;
  readonly signal?: AbortSignal;
}

export interface ChildRunResult {
  readonly runId: string;
  readonly status: string;
  readonly state: Record<string, unknown>;
  readonly specHash: string;
  readonly error?: { readonly code: string; readonly message: string; readonly retryable?: boolean };
  readonly interrupt?: { readonly nodeId: string; readonly value: unknown };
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
  /** Live-only activity events (model/reasoning deltas, tool progress); never persisted. */
  readonly emitEphemeralEvent: (type: EphemeralWorkflowEventType, data?: unknown) => void;
  readonly onBudgetExhausted: (error: BudgetExhaustedError) => void;
  readonly recordFatalError: (error: NodeExecutionError) => void;
}

// ---------------------------------------------------------------------------
// Attempt context
// ---------------------------------------------------------------------------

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
  /** Set once an external side-effect tool actually executes in this attempt. */
  externalSideEffectExecuted: boolean;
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
  /** Latest model-visible assistant text in this attempt (for fixed WorkLog output). */
  lastModelText?: string;
  /** Latest provider-supplied reasoning text in this attempt (never fabricated). */
  lastModelReasoning?: string;
}

// ---------------------------------------------------------------------------
// Shared state/output helpers
// ---------------------------------------------------------------------------

function isFindingsState(value: unknown): value is FindingsState {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Array.isArray((value as { findings?: unknown }).findings) &&
    typeof (value as { summary?: unknown }).summary === 'string'
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function readVersionRef(value: unknown): string | undefined {
  if (isRecord(value) && value.kind === 'version' && typeof value.ref === 'string') return value.ref;
  return undefined;
}

export function stateTypeOf(host: NodeRuntimeHost, key: string): StateValueType | undefined {
  return resolveStateDeclarations(host.spec).get(key)?.type;
}

export function assignAgentOutputs(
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

export function versionArtifactRef(host: NodeRuntimeHost, versionName: string): ArtifactRef {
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

export function hasInlineInput(node: NodeSpec, state: WorkflowState): boolean {
  const inputs = 'inputs' in node && node.inputs !== undefined ? node.inputs : [];
  return inputs.some((key) => isInlineCodeValue(key, state[key]));
}

export function outputFeedsFindingMerge(spec: WorkflowSpec, node: NodeSpec): boolean {
  const outputs = 'outputs' in node && node.outputs !== undefined ? node.outputs : [];
  if (outputs.length === 0) return false;
  return spec.nodes.some(
    (candidate) =>
      candidate.type === 'merge' &&
      candidate.strategy === 'findings' &&
      candidate.inputs.some((input) => outputs.includes(input)),
  );
}

export function findFindingsInput(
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
