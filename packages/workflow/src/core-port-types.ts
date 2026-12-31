import { type CallUsage, type UsageSummary } from '@cra2/protocol';

export const CORE_PORT_API_VERSION = 1 as const;

/** Structural markers exposed by both fake and real ports (contract tests). */
export const corePortMarkers = {
  name: 'CoreRuntimePort',
  portVersion: CORE_PORT_API_VERSION,
} as const;

export interface CoreOptions {
  readonly appHome: string;
  readonly envPrefix?: string;
  readonly env?: Record<string, string | undefined>;
  readonly clock?: () => Date;
  readonly fetch?: typeof fetch;
  /** H1 tool-approval timeout override (ms); defaults to 600_000. */
  readonly approvalTimeoutMs?: number;
}

export interface ResolvedModel {
  readonly provider?: string | null;
  readonly model: string;
  readonly modelRef: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly thinking?: string;
  readonly temperature?: number;
  readonly reasoning?: boolean;
}

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatToolCall {
  readonly id: string;
  readonly name: string;
  /** Raw JSON argument string as emitted by the model. */
  readonly arguments: string;
}

export interface ChatMessage {
  readonly role: ChatRole;
  readonly content: string;
  readonly toolCalls?: readonly ChatToolCall[];
  readonly toolCallId?: string;
  readonly name?: string;
}

export interface ChatModelResponse {
  readonly content: string;
  readonly reasoning?: string;
  readonly finishReason?: string;
  readonly toolCalls?: readonly ChatToolCall[];
  readonly usage?: CallUsage;
}

export type ChatStreamEvent =
  | { readonly type: 'text'; readonly delta: string }
  | { readonly type: 'reasoning'; readonly delta: string }
  | { readonly type: 'done'; readonly response: ChatModelResponse };

export interface ChatModelInvokeOptions {
  readonly signal?: AbortSignal;
  readonly tools?: readonly {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  }[];
  readonly toolChoice?: 'auto' | 'none' | 'required';
}

export interface ChatModelPort {
  readonly modelRef: string;
  readonly model: string;
  invoke(messages: readonly ChatMessage[], options?: ChatModelInvokeOptions): Promise<ChatModelResponse>;
  stream(
    messages: readonly ChatMessage[],
    options?: ChatModelInvokeOptions,
  ): AsyncIterable<ChatStreamEvent>;
}

export type ToolKind = 'read' | 'search' | 'mutate' | 'execute' | 'memory' | 'plan';
export type ToolSideEffect = 'none' | 'staging' | 'external';

export interface FileChange {
  readonly path: string;
  readonly kind: 'create' | 'update' | 'delete' | 'move';
  readonly fromPath?: string;
  readonly diff?: string;
  readonly addedLines?: number;
  readonly removedLines?: number;
  readonly beforeHash?: string;
  readonly afterHash?: string;
}

export interface ToolResult {
  readonly ok: boolean;
  readonly content: string;
  readonly truncated?: boolean;
  readonly fullOutputPath?: string;
  readonly metadata?: {
    readonly files?: readonly FileChange[];
    readonly exitCode?: number;
    readonly durationMs?: number;
    /** Structured replayable details (e.g. spec-patch outcome) for work logs. */
    readonly details?: Record<string, unknown>;
  };
}

export interface Workspace {
  readonly root: string;
  resolve(relativePath: string): string;
}

export interface ToolExecutionContext {
  readonly callId: string;
  readonly signal: AbortSignal;
  readonly workspace?: Workspace;
}

/** JSON-schema tool definition passed to TaskRuntime (no LangChain types). */
export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly kind?: ToolKind;
  readonly sideEffect?: ToolSideEffect;
  execute?: (
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ) => Promise<ToolResult> | ToolResult;
}

export interface ToolRegistry {
  get(name: string): ToolDefinition | undefined;
  list(): ToolDefinition[];
  register(definition: ToolDefinition): void;
}

export interface ToolExecutor {
  execute(
    definition: ToolDefinition,
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolResult>;
}

export type PermissionMode = 'ask' | 'auto' | 'full';
export type PermissionCheckResult = 'allow' | 'ask' | 'deny';

export interface PermissionRule {
  readonly tools?: readonly string[];
  readonly sideEffects?: readonly ToolSideEffect[];
  readonly effect: PermissionCheckResult;
}

export interface PermissionCheckRequest {
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly kind?: ToolKind;
  readonly sideEffect?: ToolSideEffect;
}

export interface PermissionEngine {
  check(request: PermissionCheckRequest): PermissionCheckResult;
}

export interface PermissionEngineFactory {
  create(options: {
    readonly mode: PermissionMode;
    readonly allow?: readonly string[];
    readonly deny?: readonly string[];
    readonly rules?: readonly PermissionRule[];
  }): PermissionEngine;
}

export interface ApprovalRequest {
  readonly toolCallId: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly kind?: ToolKind;
  readonly purpose?: string;
  readonly risk?: { readonly level: 'low' | 'medium' | 'high'; readonly reasons: readonly string[] };
  /** Aborted by the runtime when the approval times out/cancels. */
  readonly signal?: AbortSignal;
}

export interface ApprovalResponse {
  readonly allow: boolean;
  readonly reason?: string;
  readonly decidedBy?: 'user' | 'policy' | 'auto' | 'non_interactive';
}

export interface ApprovalHandler {
  (
    request: ApprovalRequest,
  ): Promise<ApprovalResponse> | ApprovalResponse;
}

export interface ToolEvent {
  readonly callId: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly status: 'ok' | 'error' | 'denied' | 'cancelled';
  readonly durationMs: number;
  readonly result?: ToolResult;
  readonly error?: { readonly code: string; readonly message: string };
  readonly approval?: ApprovalResponse;
}

export interface CoreEvent {
  readonly type: string;
  readonly data?: unknown;
  /** Streaming message identifier for message/reasoning deltas when provided. */
  readonly messageId?: string;
  /** Tool call identifier for tool start/completion events when provided. */
  readonly toolCallId?: string;
}

export interface MemoryInjection {
  readonly id?: string;
  readonly content: string;
}

export interface RequestBundle {
  readonly messages: readonly ChatMessage[];
  readonly tools: readonly ToolDefinition[];
  readonly rolePrefixFingerprint: string;
  readonly requestPrefixFingerprint: string;
}

export interface CompactResult {
  readonly summary: string;
  readonly retainedFromSeq: number;
  readonly epoch: number;
}

export interface ContextBuilderFingerprintInput {
  readonly systemPrompt: string;
  readonly tools: readonly ToolDefinition[];
  readonly history: readonly ChatMessage[];
  readonly epoch?: number;
  /** Optional dynamic tail inputs mirrored from buildRequest so fingerprints match. */
  readonly status?: string;
  readonly memories?: readonly MemoryInjection[];
  readonly environment?: string;
  /** Optional role identity; when present the canonical role prefix formula is used. */
  readonly roleId?: string;
  readonly rolePromptVersion?: string | null;
  readonly rolePromptHash?: string;
  readonly summaryHash?: string | null;
}

export interface ContextBuilder {
  buildRequest(input: {
    readonly systemPrompt: string;
    readonly tools: readonly ToolDefinition[];
    readonly history: readonly ChatMessage[];
    readonly status?: string;
    readonly memories?: readonly MemoryInjection[];
    readonly environment?: string;
    readonly epoch?: number;
    readonly roleId?: string;
    readonly rolePromptVersion?: string | null;
    readonly rolePromptHash?: string;
    readonly summaryHash?: string | null;
  }): RequestBundle;
  compact(input: {
    readonly history: readonly ChatMessage[];
    readonly summary: string;
    readonly retainedFromSeq: number;
    readonly epoch: number;
  }): CompactResult;
  fingerprint(input: ContextBuilderFingerprintInput): {
    readonly rolePrefixFingerprint: string;
    readonly requestPrefixFingerprint: string;
  };
  estimateTokens(text: string): number;
}

export interface TaskRuntimeOptions {
  readonly llm: ChatModelPort;
  readonly tools?: readonly ToolDefinition[];
  readonly permission: PermissionEngine;
  readonly storage?: unknown;
  readonly memory?: unknown;
  readonly eventSink?: (event: CoreEvent) => void;
  readonly context?: ContextBuilder;
}

export interface TaskRunInput {
  readonly systemPrompt: string;
  readonly tools: readonly ToolDefinition[];
  readonly history: readonly ChatMessage[];
  readonly task: string | readonly ChatMessage[];
  readonly approvals: ApprovalHandler;
  readonly budget: {
    readonly maxRounds: number;
    readonly maxContextTokens?: number;
    readonly maxTotalTokens?: number;
    readonly timeoutMs?: number;
  };
  readonly signal: AbortSignal;
  readonly eventSink?: (event: CoreEvent) => void;
}

export interface TaskResult {
  readonly text: string;
  readonly messages: readonly ChatMessage[];
  readonly usage: UsageSummary;
  readonly toolEvents: readonly ToolEvent[];
  readonly finishReason: 'stop' | 'max_rounds' | 'cancelled' | 'error';
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly retryable?: boolean;
  };
}

export interface TaskRuntime {
  runTask(input: TaskRunInput): Promise<TaskResult>;
}

export interface CoreRuntime {
  readonly apiVersion: typeof CORE_PORT_API_VERSION;
  readonly appHome: string;
  readonly config: unknown;
  readonly llm: {
    createModel(resolved: ResolvedModel): ChatModelPort;
    probe(resolved: ResolvedModel): Promise<unknown>;
  };
  readonly tools: {
    readonly registry: ToolRegistry;
    workspaceFactory(root: string): Workspace;
    readonly executor: ToolExecutor;
  };
  readonly permission: PermissionEngineFactory;
  readonly memory: unknown;
  readonly storage: unknown;
  readonly context: ContextBuilder;
  createTaskRuntime(options: TaskRuntimeOptions): TaskRuntime;
  close(): Promise<void>;
}

export type CoreRuntimePort = CoreRuntime;
