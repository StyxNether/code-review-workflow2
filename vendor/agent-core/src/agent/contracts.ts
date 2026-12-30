import type {
  Approval,
  CallUsage,
  DurableEventType,
  EphemeralEventType,
  MessageKind,
  MessageRole,
  PermissionMode,
  PlanItem,
  ToolCall,
  ToolResult,
  UsageSummary,
} from '@cra2/protocol';
import type { ChatModelPort, ChatModelResponse } from '../llm/model.js';
import type { ContextBuilder, ContextToolDefinition } from '../context/builder.js';
import type { MemoryPort } from '../memory/types.js';
import type {
  PermissionDecision,
  PermissionEngine,
  PermissionRequest,
  ResolveApprovalInput,
} from '../permissions/engine.js';
import type { EnvInput } from '../command/env.js';
import type { ReadTracker } from '../files/read-tracker.js';
import type { Storage } from '../storage/index.js';
import type { PatchJournalStore } from '../storage/patch-journal.js';
import type { SnapshotStore } from '../storage/snapshot-store.js';
import type { ToolDef } from '../tools/types.js';
import type { ToolExecutor } from '../tools/executor.js';
import type { Workspace } from '../workspace/workspace.js';

/** Core-owned message DTO used by the runtime; never leaks LangChain types. */
export interface RuntimeMessage {
  id?: string;
  seq?: number;
  role: MessageRole;
  kind?: MessageKind;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  internal?: boolean;
  turnId?: string;
  epoch?: number;
  coversSeqStart?: number;
  coversSeqEnd?: number;
  createdAt?: string;
}

export type Message = RuntimeMessage;

/** Durable event before the host assigns a session-local seq. */
export interface CoreDurableEvent {
  type: DurableEventType;
  data: unknown;
  runId?: string;
}

/** Ephemeral event emitted without persistence or seq. */
export interface CoreEphemeralEvent {
  type: EphemeralEventType;
  messageId?: string;
  toolCallId?: string;
  data: unknown;
}

/** Host-bound event emitter used by TaskRuntime/SessionAgent. */
export interface CoreEventSink {
  durable(event: CoreDurableEvent): Promise<void> | void;
  ephemeral(event: CoreEphemeralEvent): void;
}

export type CoreEvent = CoreDurableEvent | CoreEphemeralEvent;

/** Approval handler used by the runtime when a permission decision is `ask`. */
export interface ApprovalRequestContext {
  approval: Approval;
  request: PermissionRequest;
  decision: PermissionDecision;
  signal?: AbortSignal;
}

export type ApprovalHandler = (
  context: ApprovalRequestContext,
) =>
  | Promise<ResolveApprovalInput | boolean>
  | ResolveApprovalInput
  | boolean;

export interface PreparedModelCall {
  systemPrompt: string;
  /** Non-system messages in request order (history + dynamic tail). */
  messages: RuntimeMessage[];
  tools: ContextToolDefinition[];
  staticPrefixFingerprint: string;
  requestPrefixFingerprint: string;
  epoch: number;
  mode: 'normal' | 'max_rounds_finalize';
  /** Opaque host state (e.g. ContextManager PreparedCall). */
  raw?: unknown;
}

export interface TaskRuntimeHooks {
  prepareModelCall?(input: {
    round: number;
    isFinalize: boolean;
    callIndex: number;
    messageId: string;
    defaultSystemPrompt: string;
    defaultTools: readonly ToolDef[];
    defaultMessages: RuntimeMessage[];
    rails: {
      maxRounds: number;
      maxContextTokens?: number;
      maxTotalTokens?: number;
      timeoutMs?: number;
    };
    runId?: string;
    sessionId: string;
    turnId?: string;
    signal?: AbortSignal;
  }): Promise<PreparedModelCall>;

  onModelResponse?(input: {
    messageId: string;
    assistantMessage: RuntimeMessage;
    response: ChatModelResponse;
    prepared: PreparedModelCall;
    callIndex: number;
    round: number;
    isFinalize: boolean;
    durationMs: number;
    usage?: CallUsage;
  }): Promise<void>;

  onToolResult?(input: {
    messageId: string;
    toolMessage: RuntimeMessage;
    toolCallId: string;
    toolName: string;
    args: unknown;
    result: ToolResult;
    ok: boolean;
    durationMs: number;
    round: number;
    toolCallCount: number;
  }): Promise<void>;

  onOverflowRetry?(input: {
    round: number;
    isFinalize: boolean;
    callIndex: number;
  }): Promise<void>;

  onPlanUpdated?(items: PlanItem[]): Promise<void>;

  onBeforeToolExecute?(input: {
    toolCallId: string;
    toolName: string;
    args: unknown;
    round: number;
  }): Promise<void>;

  emitDurable?(event: CoreDurableEvent): Promise<void> | void;
  emitEphemeral?(event: CoreEphemeralEvent): void;
}

export interface TaskBudget {
  maxRounds: number;
  maxContextTokens?: number;
  maxTotalTokens?: number;
  timeoutMs?: number;
}

export interface TaskRunInput {
  systemPrompt: string;
  tools?: ToolDef[];
  history: RuntimeMessage[];
  task: string | RuntimeMessage[];
  approvals: ApprovalHandler;
  budget: TaskBudget;
  signal: AbortSignal;
  eventSink: (event: CoreEvent) => void;
  /** Optional host hooks used by SessionAgent; generic callers omit this. */
  hooks?: TaskRuntimeHooks;
  /** Context metadata supplied by H1 SessionAgent. */
  sessionId?: string;
  runId?: string;
  turnId?: string;
  permissionMode?: PermissionMode;
  headless?: boolean;
}

export interface TaskToolEvent {
  toolCallId: string;
  tool: string;
  args: unknown;
  ok: boolean;
  durationMs: number;
  contentPreview?: string;
}

export interface TaskError {
  code: string;
  message: string;
  retryable?: boolean;
  /** Set when the failure originated from the storage layer (e.g. StorageError). */
  source?: 'storage';
}

export interface TaskResult {
  text: string;
  messages: RuntimeMessage[];
  usage: UsageSummary;
  toolEvents: TaskToolEvent[];
  finishReason: 'stop' | 'max_rounds' | 'cancelled' | 'error';
  error?: TaskError;
}

export interface TaskRuntimeOptions {
  llm: ChatModelPort;
  tools?: readonly ToolDef[];
  permission: PermissionEngine;
  /** H1 storage or an H2 storage factory exposing `.current`. */
  storage?: Storage | { readonly current?: Storage };
  memory?: MemoryPort;
  eventSink?: (event: CoreEvent) => void;
  context?: ContextBuilder;
  /** Shared tool executor; defaults to a fresh instance created per runtime. */
  executor?: ToolExecutor;
  /** H1/runtime extras (optional for H2). */
  workspace?: Workspace;
  dataDir?: string;
  projectId?: string;
  env?: EnvInput;
  timeoutSources?: {
    settingsTimeoutMs?: number;
    execTimeoutSeconds?: number;
  };
  snapshots?: SnapshotStore;
  patchJournals?: PatchJournalStore;
  tracker?: ReadTracker;
  approvalHandler?: ApprovalHandler;
  headless?: boolean;
  maxRounds?: number;
}

export interface TaskRuntime {
  runTask(input: TaskRunInput): Promise<TaskResult>;
}
