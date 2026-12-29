import { type CallUsage, type UsageSummary } from '@cra2/protocol';
import {
  canonicalMessageRecord,
  computeRequestPrefixFingerprint,
  computeRolePrefixFingerprint,
  computeSystemPromptPrefixFingerprint,
  hashHistoryMessages,
} from './fingerprints.js';

/**
 * CoreRuntimePort v1 (Design §9.1/§19): the only boundary through which the
 * workflow package uses the Agent core. LangChain/LangGraph types never cross
 * this interface. H2 owns node orchestration, staging, contracts, persistence
 * and budgets; core owns configuration, LLM access, tools and the single-task
 * agent loop. The fake implementation below is a test double only.
 */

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

export class CoreUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CoreUnavailableError';
  }
}

/**
 * Checks whether the vendored `@cra2/core` currently exposes the v1 runtime
 * (H1 delivers `createCore`/`TaskRuntime` in its later milestones). Used by
 * cross-repo contract tests to switch between fake and real core.
 */
export async function probeRealCore(): Promise<{
  readonly available: boolean;
  readonly reason?: string;
  readonly exports: readonly string[];
}> {
  try {
    const mod = (await import('@cra2/core')) as Record<string, unknown>;
    const exports = Object.keys(mod).sort();
    const createCore = mod.createCore;
    const version = mod.CORE_API_VERSION;
    if (typeof createCore !== 'function') {
      return { available: false, reason: '@cra2/core 未导出 createCore（H1 TaskRuntime 尚未交付）', exports };
    }
    if (version !== CORE_PORT_API_VERSION) {
      return {
        available: false,
        reason: `@cra2/core CORE_API_VERSION=${String(version)} 与端口 v${CORE_PORT_API_VERSION} 不兼容`,
        exports,
      };
    }
    return { available: true, exports };
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : String(error),
      exports: [],
    };
  }
}

/**
 * Binds the real vendored core through the port. Throws CoreUnavailableError
 * with an actionable message when the synchronized H1 build lacks the runtime.
 */
export async function createCoreRuntimePort(options: CoreOptions): Promise<CoreRuntimePort> {
  const mod = (await import('@cra2/core')) as Record<string, unknown>;
  const version = mod.CORE_API_VERSION;
  if (version !== CORE_PORT_API_VERSION) {
    throw new CoreUnavailableError(
      `@cra2/core 未提供兼容的 CoreRuntimePort v${CORE_PORT_API_VERSION}（当前 CORE_API_VERSION=${String(version)}）；请先同步 H1 里程碑并重跑契约测试`,
    );
  }
  const createCore = mod.createCore as ((input: CoreOptions) => Promise<CoreRuntime>) | undefined;
  if (typeof createCore !== 'function') {
    throw new CoreUnavailableError('@cra2/core 未导出 createCore');
  }
  const core = await createCore(options);
  return adaptCoreRuntime(core);
}

/** Validates the structural surface of a real core runtime and returns it as a port. */
export function adaptCoreRuntime(core: CoreRuntime): CoreRuntimePort {
  const candidate = core as unknown as Record<string, unknown>;
  for (const key of ['llm', 'tools', 'permission', 'context', 'createTaskRuntime', 'close']) {
    if (candidate[key] === undefined) {
      throw new CoreUnavailableError(`核心运行时缺少端口字段 "${key}"`);
    }
  }
  if (typeof candidate.createTaskRuntime !== 'function') {
    throw new CoreUnavailableError('核心运行时 createTaskRuntime 不是函数');
  }
  return core;
}

/**
 * Parses provider usage objects (snake_case or camelCase) into the protocol
 * `CallUsage` shape via the port boundary. Cache hit rate is derived from
 * cachedTokens / inputTokens when the provider omits it (Design §8.1/§9.1).
 */
export function normalizeCallUsage(raw: unknown): CallUsage {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { inputTokens: 0, outputTokens: 0 };
  }
  const record = raw as Record<string, unknown>;
  const pickNumber = (keys: readonly string[]): number | undefined => {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === 'number' && Number.isFinite(value)) {
        return Math.max(0, Math.trunc(value));
      }
    }
    return undefined;
  };
  const inputTokens =
    pickNumber(['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens']) ?? 0;
  const outputTokens =
    pickNumber(['outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens']) ?? 0;
  const cachedTokens = pickNumber([
    'cachedTokens',
    'cached_tokens',
    'cacheReadInputTokens',
    'cache_read_input_tokens',
    'prompt_cache_hit_tokens',
  ]);
  const reasoningTokens = pickNumber(['reasoningTokens', 'reasoning_tokens']);
  const rawRate = record.cacheHitRate ?? record.cache_hit_rate;
  let cacheHitRate =
    typeof rawRate === 'number' && Number.isFinite(rawRate) && rawRate >= 0 && rawRate <= 1
      ? rawRate
      : undefined;
  if (cacheHitRate === undefined && cachedTokens !== undefined && inputTokens > 0) {
    cacheHitRate = Math.min(1, cachedTokens / inputTokens);
  }
  return {
    inputTokens,
    outputTokens,
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
  };
}

// ---------------------------------------------------------------------------
// Fake CoreRuntimePort (test double only, ScriptedChatModel driven)
// ---------------------------------------------------------------------------

export interface ScriptedToolCallSpec {
  readonly id?: string;
  readonly name: string;
  readonly arguments?: Record<string, unknown> | string;
}

export interface ScriptedModelStep {
  readonly content?: string;
  readonly reasoning?: string;
  readonly toolCalls?: readonly ScriptedToolCallSpec[];
  readonly usage?: Partial<CallUsage>;
  readonly finishReason?: string;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly retryable?: boolean;
  };
}

export type ScriptedModelEntry =
  | ScriptedModelStep
  | ((
      callIndex: number,
      messages: readonly ChatMessage[],
    ) => ScriptedModelStep | Promise<ScriptedModelStep>);

export class ScriptedModelError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = 'ScriptedModelError';
    this.code = code;
    this.retryable = retryable;
  }
}

function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Deterministic scripted chat model (test double): responses come from a
 * script array or a handler. Records every request so tests can assert call
 * counts (e.g. step replay must not re-invoke the model).
 */
export class ScriptedChatModel implements ChatModelPort {
  readonly modelRef: string;
  readonly model: string;
  readonly requests: ChatMessage[][] = [];
  private readonly script: readonly ScriptedModelEntry[] | ((
    callIndex: number,
    messages: readonly ChatMessage[],
  ) => ScriptedModelStep | Promise<ScriptedModelStep>);
  private readonly delayMs: number;

  constructor(
    script:
      | readonly ScriptedModelEntry[]
      | ((callIndex: number, messages: readonly ChatMessage[]) => ScriptedModelStep | Promise<ScriptedModelStep>),
    options: { readonly modelRef?: string; readonly model?: string; readonly delayMs?: number } = {},
  ) {
    this.script = script;
    this.modelRef = options.modelRef ?? 'fake:scripted';
    this.model = options.model ?? 'scripted';
    this.delayMs = options.delayMs ?? 0;
  }

  get callCount(): number {
    return this.requests.length;
  }

  private async resolveStep(callIndex: number, messages: readonly ChatMessage[]): Promise<ScriptedModelStep> {
    if (typeof this.script === 'function') {
      return this.script(callIndex, messages);
    }
    const entry = this.script[callIndex];
    if (entry === undefined) {
      throw new ScriptedModelError(
        'script_exhausted',
        `ScriptedChatModel 脚本已耗尽（第 ${callIndex + 1} 次调用没有预设响应）`,
      );
    }
    if (typeof entry === 'function') return entry(callIndex, messages);
    return entry;
  }

  async invoke(
    messages: readonly ChatMessage[],
    options: ChatModelInvokeOptions = {},
  ): Promise<ChatModelResponse> {
    const signal = options.signal ?? new AbortController().signal;
    if (signal.aborted) {
      throw new ScriptedModelError('cancelled', '模型调用已取消', false);
    }
    if (this.delayMs > 0) {
      try {
        await delayWithAbort(this.delayMs, signal);
      } catch {
        throw new ScriptedModelError('cancelled', '模型调用已取消', false);
      }
    }
    const callIndex = this.requests.length;
    const copied = messages.map((message) => ({ ...message }));
    this.requests.push(copied);
    const step = await this.resolveStep(callIndex, copied);
    if (step.error !== undefined) {
      throw new ScriptedModelError(step.error.code, step.error.message, step.error.retryable ?? false);
    }
    const toolCalls = (step.toolCalls ?? []).map((call, index) => ({
      id: call.id ?? `call_${callIndex + 1}_${index + 1}`,
      name: call.name,
      arguments:
        typeof call.arguments === 'string'
          ? call.arguments
          : JSON.stringify(call.arguments ?? {}),
    }));
    const content = step.content ?? '';
    const promptTokens = this.estimateInputTokens(copied);
    const usage: CallUsage = {
      inputTokens: step.usage?.inputTokens ?? promptTokens,
      outputTokens:
        step.usage?.outputTokens ??
        estimateTokens(content + toolCalls.map((call) => call.arguments).join('')),
      ...(step.usage?.cachedTokens !== undefined ? { cachedTokens: step.usage.cachedTokens } : {}),
      ...(step.usage?.reasoningTokens !== undefined
        ? { reasoningTokens: step.usage.reasoningTokens }
        : {}),
      ...(step.usage?.cacheHitRate !== undefined ? { cacheHitRate: step.usage.cacheHitRate } : {}),
    };
    return {
      content,
      ...(step.reasoning !== undefined ? { reasoning: step.reasoning } : {}),
      ...(step.finishReason !== undefined ? { finishReason: step.finishReason } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      usage,
    };
  }

  private estimateInputTokens(messages: readonly ChatMessage[]): number {
    return messages.reduce((sum, message) => sum + estimateTokens(message.content) + 4, 0);
  }

  async *stream(
    messages: readonly ChatMessage[],
    options: ChatModelInvokeOptions = {},
  ): AsyncIterable<ChatStreamEvent> {
    const response = await this.invoke(messages, options);
    if (response.reasoning !== undefined && response.reasoning.length > 0) {
      yield { type: 'reasoning', delta: response.reasoning };
    }
    if (response.content.length > 0) {
      yield { type: 'text', delta: response.content };
    }
    yield { type: 'done', response };
  }
}

function canonicalToolInputs(tools: readonly ToolDefinition[]) {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
}

function createFakeContextBuilder(): ContextBuilder {
  const roleFingerprint = (input: {
    systemPrompt: string;
    tools: readonly ToolDefinition[];
    roleId?: string;
    rolePromptVersion?: string | null;
    rolePromptHash?: string;
  }): string =>
    input.roleId !== undefined && input.rolePromptHash !== undefined
      ? computeRolePrefixFingerprint({
          roleId: input.roleId,
          rolePromptVersion: input.rolePromptVersion ?? null,
          rolePromptHash: input.rolePromptHash,
          tools: canonicalToolInputs(input.tools),
        })
      : computeSystemPromptPrefixFingerprint({
          systemPrompt: input.systemPrompt,
          tools: canonicalToolInputs(input.tools),
        });
  const requestFingerprint = (
    rolePrefixFingerprint: string,
    epochNo: number,
    summaryHash: string | null | undefined,
    messages: readonly ChatMessage[],
  ): string =>
    computeRequestPrefixFingerprint({
      rolePrefixFingerprint,
      epochNo,
      summaryHash: summaryHash ?? null,
      committedHistoryHash: hashHistoryMessages(messages.map((message) => canonicalMessageRecord(message))),
    });
  return {
    buildRequest(input) {
      const messages: ChatMessage[] = [{ role: 'system', content: input.systemPrompt }];
      for (const message of input.history) messages.push(message);
      if (input.status !== undefined) {
        messages.push({ role: 'user', content: `<agent_status>\n${input.status}\n</agent_status>` });
      }
      for (const memory of input.memories ?? []) {
        messages.push({
          role: 'user',
          content: `<role_memory>\n${memory.id ? `[${memory.id}] ` : ''}${memory.content}\n</role_memory>`,
        });
      }
      const rolePrefixFingerprint = roleFingerprint(input);
      const requestPrefixFingerprint = requestFingerprint(
        rolePrefixFingerprint,
        input.epoch ?? 1,
        input.summaryHash,
        messages.slice(1),
      );
      return {
        messages,
        tools: input.tools,
        rolePrefixFingerprint,
        requestPrefixFingerprint,
      };
    },
    compact(input) {
      return {
        summary: input.summary,
        retainedFromSeq: input.retainedFromSeq,
        epoch: input.epoch,
      };
    },
    fingerprint(input) {
      const rolePrefixFingerprint = roleFingerprint(input);
      const requestPrefixFingerprint = requestFingerprint(
        rolePrefixFingerprint,
        input.epoch ?? 1,
        input.summaryHash,
        input.history,
      );
      return { rolePrefixFingerprint, requestPrefixFingerprint };
    },
    estimateTokens,
  };
}

class FakePermissionEngine implements PermissionEngine {
  constructor(
    private readonly options: {
      readonly mode: PermissionMode;
      readonly allow?: readonly string[];
      readonly deny?: readonly string[];
      readonly rules?: readonly PermissionRule[];
    },
  ) {}

  check(request: PermissionCheckRequest): PermissionCheckResult {
    // Role-memory tools are governed by node exposure/memory policy, not permission modes.
    if (request.kind === 'memory') return 'allow';
    if (this.options.deny?.includes(request.tool) === true) return 'deny';
    for (const rule of this.options.rules ?? []) {
      if (rule.tools !== undefined && !rule.tools.includes(request.tool)) continue;
      if (
        rule.sideEffects !== undefined &&
        (request.sideEffect === undefined || !rule.sideEffects.includes(request.sideEffect))
      ) {
        continue;
      }
      return rule.effect;
    }
    if (this.options.allow?.includes(request.tool) === true) return 'allow';
    if (this.options.mode === 'full' || this.options.mode === 'auto') return 'allow';
    // ask mode: read-only tools proceed, mutating/external tools ask.
    return request.sideEffect === undefined ||
      request.sideEffect === 'none' ||
      request.kind === 'read' ||
      request.kind === 'search'
      ? 'allow'
      : 'ask';
  }
}

function createFakeToolRegistry(initial: readonly ToolDefinition[]): ToolRegistry {
  const map = new Map<string, ToolDefinition>();
  for (const tool of initial) map.set(tool.name, tool);
  return {
    get: (name) => map.get(name),
    list: () => [...map.values()],
    register: (definition) => {
      map.set(definition.name, definition);
    },
  };
}

function createFakeToolExecutor(): ToolExecutor {
  return {
    async execute(definition, args, context) {
      if (definition.execute === undefined) {
        return { ok: false, content: `错误：工具 "${definition.name}" 未提供执行器` };
      }
      try {
        return await definition.execute(args, context);
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        const category =
          error !== null && typeof error === 'object' && 'category' in error
            ? (error as { category?: unknown }).category
            : undefined;
        if (
          name === 'CrashSignalError' ||
          category === 'budget' ||
          category === 'cancelled' ||
          category === 'fatal'
        ) {
          throw error;
        }
        return {
          ok: false,
          content: `错误：工具执行失败：${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
  };
}

export interface FakeCoreOptions {
  readonly appHome?: string;
  readonly llm?: ChatModelPort;
  readonly tools?: readonly ToolDefinition[];
  readonly permissionMode?: PermissionMode;
  readonly context?: ContextBuilder;
  readonly clock?: () => Date;
}

function emptyUsageSummary(): UsageSummary {
  return { calls: 0, inputTokens: 0, outputTokens: 0 };
}

function addCallUsage(summary: UsageSummary, model: string, usage: CallUsage | undefined): UsageSummary {
  const inputTokens = usage?.inputTokens ?? 0;
  const outputTokens = usage?.outputTokens ?? 0;
  const cached = usage?.cachedTokens;
  const reasoning = usage?.reasoningTokens;
  const byModel = { ...(summary.byModel ?? {}) };
  const modelUsage = byModel[model] ?? { calls: 0, inputTokens: 0, outputTokens: 0 };
  const nextModel = {
    ...modelUsage,
    calls: modelUsage.calls + 1,
    inputTokens: modelUsage.inputTokens + inputTokens,
    outputTokens: modelUsage.outputTokens + outputTokens,
    ...(cached !== undefined ? { cachedTokens: (modelUsage.cachedTokens ?? 0) + cached } : {}),
  };
  byModel[model] = nextModel;
  const nextCached =
    cached !== undefined || summary.cachedTokens !== undefined
      ? (summary.cachedTokens ?? 0) + (cached ?? 0)
      : undefined;
  const nextReasoning =
    reasoning !== undefined || summary.reasoningTokens !== undefined
      ? (summary.reasoningTokens ?? 0) + (reasoning ?? 0)
      : undefined;
  const nextInput = summary.inputTokens + inputTokens;
  return {
    calls: summary.calls + 1,
    inputTokens: nextInput,
    outputTokens: summary.outputTokens + outputTokens,
    ...(nextCached !== undefined ? { cachedTokens: nextCached } : {}),
    ...(nextReasoning !== undefined ? { reasoningTokens: nextReasoning } : {}),
    ...(nextCached !== undefined && nextInput > 0
      ? { cacheHitRate: Math.min(1, nextCached / nextInput) }
      : {}),
    byModel,
  };
}

function parseToolArguments(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function createFakeTaskRuntime(
  options: TaskRuntimeOptions,
  executor: ToolExecutor,
): TaskRuntime {
  return {
    async runTask(input) {
      const maxRounds = Math.max(1, input.budget.maxRounds);
      const messages: ChatMessage[] = [];
      const userTaskMessages: ChatMessage[] =
        typeof input.task === 'string'
          ? [{ role: 'user', content: input.task }]
          : [...input.task];
      const requestHistory: ChatMessage[] = [...input.history, ...userTaskMessages];
      let usage = emptyUsageSummary();
      const toolEvents: ToolEvent[] = [];
      const emittedMessages: ChatMessage[] = [];
      let finalText = '';

      const emit = (event: CoreEvent): void => {
        options.eventSink?.(event);
        input.eventSink?.(event);
      };

      for (let round = 0; round < maxRounds; round += 1) {
        if (input.signal.aborted) {
          return {
            text: finalText,
            messages: emittedMessages,
            usage,
            toolEvents,
            finishReason: 'cancelled',
            error: { code: 'cancelled', message: '任务已取消', retryable: false },
          };
        }
        const requestMessages: ChatMessage[] = [
          { role: 'system', content: input.systemPrompt },
          ...requestHistory,
          ...messages,
        ];
        let response: ChatModelResponse;
        try {
          response = await options.llm.invoke(requestMessages, { signal: input.signal });
        } catch (error) {
          if (input.signal.aborted) {
            return {
              text: finalText,
              messages: emittedMessages,
              usage,
              toolEvents,
              finishReason: 'cancelled',
              error: { code: 'cancelled', message: '任务已取消', retryable: false },
            };
          }
          const code =
            error !== null && typeof error === 'object' && 'code' in error
              ? String((error as { code?: unknown }).code ?? 'llm_error')
              : 'llm_error';
          const retryable =
            error !== null && typeof error === 'object' && 'retryable' in error
              ? (error as { retryable?: unknown }).retryable === true
              : false;
          return {
            text: finalText,
            messages: emittedMessages,
            usage,
            toolEvents,
            finishReason: 'error',
            error: {
              code,
              message: error instanceof Error ? error.message : String(error),
              retryable,
            },
          };
        }
        if (input.signal.aborted) {
          return {
            text: finalText,
            messages: emittedMessages,
            usage,
            toolEvents,
            finishReason: 'cancelled',
            error: { code: 'cancelled', message: '任务已取消', retryable: false },
          };
        }
        usage = addCallUsage(usage, options.llm.model, response.usage);
        const assistant: ChatMessage = {
          role: 'assistant',
          content: response.content,
          ...(response.toolCalls !== undefined && response.toolCalls.length > 0
            ? { toolCalls: response.toolCalls }
            : {}),
        };
        messages.push(assistant);
        emittedMessages.push(assistant);
        finalText = response.content;

        if (input.budget.maxTotalTokens !== undefined) {
          const spent = usage.inputTokens + usage.outputTokens;
          if (spent > input.budget.maxTotalTokens) {
            return {
              text: finalText,
              messages: emittedMessages,
              usage,
              toolEvents,
              finishReason: 'error',
              error: {
                code: 'budget_exhausted',
                message: `任务 token 预算耗尽（${spent} > ${input.budget.maxTotalTokens}）`,
                retryable: false,
              },
            };
          }
        }

        const toolCalls = response.toolCalls ?? [];
        if (toolCalls.length === 0) {
          return {
            text: finalText,
            messages: emittedMessages,
            usage,
            toolEvents,
            finishReason: 'stop',
          };
        }
        if (round === maxRounds - 1) {
          return {
            text: finalText,
            messages: emittedMessages,
            usage,
            toolEvents,
            finishReason: 'max_rounds',
          };
        }

        for (const call of toolCalls) {
          if (input.signal.aborted) {
            return {
              text: finalText,
              messages: emittedMessages,
              usage,
              toolEvents,
              finishReason: 'cancelled',
              error: { code: 'cancelled', message: '任务已取消', retryable: false },
            };
          }
          const startedAt = Date.now();
          const definition =
            input.tools.find((tool) => tool.name === call.name) ?? options.tools?.find((tool) => tool.name === call.name);
          const args = parseToolArguments(call.arguments);
          let status: ToolEvent['status'];
          let result: ToolResult;
          let approval: ApprovalResponse | undefined;
          if (definition === undefined) {
            status = 'error';
            result = { ok: false, content: `错误：节点未注册工具 "${call.name}"` };
          } else if (args === undefined) {
            status = 'error';
            result = { ok: false, content: `错误：工具 "${call.name}" 参数不是合法 JSON 对象` };
          } else {
            const checkRequest: PermissionCheckRequest = {
              tool: definition.name,
              args,
              ...(definition.kind !== undefined ? { kind: definition.kind } : {}),
              ...(definition.sideEffect !== undefined ? { sideEffect: definition.sideEffect } : {}),
            };
            const decision = options.permission.check(checkRequest);
            let allowed = decision === 'allow';
            if (decision === 'ask') {
              try {
                approval = await input.approvals({
                  toolCallId: call.id,
                  tool: definition.name,
                  args,
                  ...(definition.kind !== undefined ? { kind: definition.kind } : {}),
                  purpose: definition.description,
                  risk: {
                    level: definition.sideEffect === 'external' ? 'high' : 'medium',
                    reasons: [definition.sideEffect === 'external' ? '命令执行可能产生外部副作用' : '写入操作'],
                  },
                });
              } catch (error) {
                approval = {
                  allow: false,
                  reason: error instanceof Error ? error.message : String(error),
                };
              }
              allowed = approval?.allow === true;
            }
            if (!allowed) {
              status = 'denied';
              result = {
                ok: false,
                content: `错误：工具 "${definition.name}" 未获批准${approval?.reason ? `（${approval.reason}）` : ''}`,
              };
            } else {
              try {
                result = await executor.execute(definition, args, {
                  callId: call.id,
                  signal: input.signal,
                });
                status = result.ok ? 'ok' : 'error';
              } catch (error) {
                // Crash/budget/cancelled signals must bubble out of the fake
                // runtime rather than being masked as a tool error message.
                const name = error instanceof Error ? error.name : '';
                const category =
                  error !== null && typeof error === 'object' && 'category' in error
                    ? (error as { category?: unknown }).category
                    : undefined;
                if (
                  name === 'CrashSignalError' ||
                  category === 'budget' ||
                  category === 'cancelled' ||
                  category === 'fatal'
                ) {
                  throw error;
                }
                if (input.signal.aborted) {
                  status = 'cancelled';
                } else {
                  status = 'error';
                }
                result = {
                  ok: false,
                  content: `错误：${error instanceof Error ? error.message : String(error)}`,
                };
              }
            }
          }
          const durationMs = Math.max(0, Date.now() - startedAt);
          const toolEvent: ToolEvent = {
            callId: call.id,
            name: call.name,
            args: args ?? {},
            status,
            durationMs,
            result,
            ...(result.ok ? {} : { error: { code: status, message: result.content } }),
            ...(approval !== undefined ? { approval } : {}),
          };
          toolEvents.push(toolEvent);
          emit({ type: 'tool.completed', data: toolEvent });
          const toolMessage: ChatMessage = {
            role: 'tool',
            content: result.content,
            toolCallId: call.id,
            name: call.name,
          };
          messages.push(toolMessage);
          emittedMessages.push(toolMessage);
          if (input.signal.aborted) {
            return {
              text: finalText,
              messages: emittedMessages,
              usage,
              toolEvents,
              finishReason: 'cancelled',
              error: { code: 'cancelled', message: '任务已取消', retryable: false },
            };
          }
        }
      }

      // Unreachable for maxRounds >= 1 because the last round returns above.
      return {
        text: finalText,
        messages: emittedMessages,
        usage,
        toolEvents,
        finishReason: 'max_rounds',
      };
    },
  };
}

/**
 * Creates a fully in-memory fake CoreRuntimePort for tests: ScriptedChatModel
 * driven TaskRuntime, fake permission checks/approvals, and pure context
 * fingerprint helpers. Never used as a production/delivery runtime.
 */
export function createFakeCoreRuntime(options: FakeCoreOptions = {}): CoreRuntimePort {
  const context = options.context ?? createFakeContextBuilder();
  const registry = createFakeToolRegistry(options.tools ?? []);
  const executor = createFakeToolExecutor();
  const permissionFactory: PermissionEngineFactory = {
    create: (permissionOptions) => new FakePermissionEngine(permissionOptions),
  };
  const defaultModel = new ScriptedChatModel([]);
  return {
    apiVersion: CORE_PORT_API_VERSION,
    appHome: options.appHome ?? ':memory:',
    config: { kind: 'fake-config' },
    llm: {
      createModel: (resolved) =>
        options.llm ?? (resolved.modelRef === defaultModel.modelRef ? defaultModel : defaultModel),
      probe: async () => ({ ok: true }),
    },
    tools: {
      registry,
      workspaceFactory: (root) => ({
        root,
        resolve: (relativePath) => `${root.replace(/[\\/]+$/, '')}/${relativePath.replace(/\\/g, '/')}`,
      }),
      executor,
    },
    permission: permissionFactory,
    memory: { kind: 'fake-memory-not-role-memory' },
    storage: { kind: 'fake-storage' },
    context,
    createTaskRuntime: (runtimeOptions) =>
      createFakeTaskRuntime(runtimeOptions, executor),
    close: async () => {},
  };
}
