import { type CallUsage, type UsageSummary } from '@cra2/protocol';
import { checkPortPermission, createPortContextBuilder } from './port-context.js';
import {
  CORE_PORT_API_VERSION,
  type ApprovalResponse,
  type ChatMessage,
  type ChatModelInvokeOptions,
  type ChatModelPort,
  type ChatModelResponse,
  type ChatStreamEvent,
  type ContextBuilder,
  type CoreEvent,
  type CoreRuntimePort,
  type PermissionCheckRequest,
  type PermissionCheckResult,
  type PermissionEngine,
  type PermissionEngineFactory,
  type PermissionMode,
  type PermissionRule,
  type TaskRuntime,
  type TaskRuntimeOptions,
  type ToolDefinition,
  type ToolEvent,
  type ToolExecutor,
  type ToolRegistry,
  type ToolResult,
} from './core-port-types.js';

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
  private readonly streamChunkSize: number;
  private readonly streamChunkDelayMs: number;

  constructor(
    script:
      | readonly ScriptedModelEntry[]
      | ((callIndex: number, messages: readonly ChatMessage[]) => ScriptedModelStep | Promise<ScriptedModelStep>),
    options: {
      readonly modelRef?: string;
      readonly model?: string;
      readonly delayMs?: number;
      /** Chunk size used by `stream()` to exercise incremental deltas. */
      readonly streamChunkSize?: number;
      /** Optional delay between streamed chunks (tests/UI demos). */
      readonly streamChunkDelayMs?: number;
    } = {},
  ) {
    this.script = script;
    this.modelRef = options.modelRef ?? 'fake:scripted';
    this.model = options.model ?? 'scripted';
    this.delayMs = options.delayMs ?? 0;
    this.streamChunkSize = Math.max(1, options.streamChunkSize ?? 24);
    this.streamChunkDelayMs = Math.max(0, options.streamChunkDelayMs ?? 0);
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
    const signal = options.signal ?? new AbortController().signal;
    const response = await this.invoke(messages, options);
    const yieldChunks = async function* (
      kind: 'reasoning' | 'text',
      text: string,
    ): AsyncGenerator<ChatStreamEvent> {
      for (let offset = 0; offset < text.length; offset += chunkSize) {
        if (signal.aborted) return;
        if (delayBetween > 0) {
          try {
            await delayWithAbort(delayBetween, signal);
          } catch {
            return;
          }
        }
        yield { type: kind, delta: text.slice(offset, offset + chunkSize) };
      }
    };
    const chunkSize = this.streamChunkSize;
    const delayBetween = this.streamChunkDelayMs;
    if (response.reasoning !== undefined && response.reasoning.length > 0) {
      yield* yieldChunks('reasoning', response.reasoning);
    }
    if (response.content.length > 0) {
      yield* yieldChunks('text', response.content);
    }
    if (signal.aborted) {
      throw new ScriptedModelError('cancelled', '模型调用已取消', false);
    }
    yield { type: 'done', response };
  }
}

function createFakeContextBuilder(): ContextBuilder {
  return createPortContextBuilder();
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
    return checkPortPermission(this.options, request);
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
      // Oldest initial-history messages trimmed to honor maxContextTokens (task is always kept).
      let trimmedHistory = 0;
      const estimateRequestTokens = (list: readonly ChatMessage[]): number =>
        list.reduce((sum, message) => sum + estimateTokens(message.content) + 4, 0);
      const buildRequestMessages = (): ChatMessage[] => [
        { role: 'system', content: input.systemPrompt },
        ...requestHistory.slice(trimmedHistory),
        ...messages,
      ];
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
        let requestMessages = buildRequestMessages();
        const maxContextTokens = input.budget.maxContextTokens;
        if (maxContextTokens !== undefined && maxContextTokens > 0) {
          while (
            trimmedHistory < input.history.length &&
            estimateRequestTokens(requestMessages) > maxContextTokens
          ) {
            trimmedHistory += 1;
            requestMessages = buildRequestMessages();
          }
        }
        let response: ChatModelResponse | undefined;
        const messageId = `msg_${round + 1}_${Date.now().toString(36)}`;
        try {
          for await (const event of options.llm.stream(requestMessages, {
            signal: input.signal,
          })) {
            if (event.type === 'text') {
              if (event.delta.length > 0) {
                emit({ type: 'message.delta', messageId, data: { delta: event.delta } });
              }
            } else if (event.type === 'reasoning') {
              if (event.delta.length > 0) {
                emit({ type: 'reasoning.delta', messageId, data: { delta: event.delta } });
              }
            } else {
              response = event.response;
            }
          }
          if (response === undefined) {
            throw new ScriptedModelError('stream_incomplete', '模型流未返回最终响应', false);
          }
        } catch (error) {
          // Simulated hard crashes (test hooks) must propagate instead of
          // being converted into a model error result.
          if (error instanceof Error && error.name === 'CrashSignalError') throw error;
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
        emit({
          type: 'message.completed',
          messageId,
          data: { messageId, role: 'assistant', content: response.content },
        });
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
          emit({
            type: 'tool.started',
            toolCallId: call.id,
            data: {
              toolCallId: call.id,
              tool: call.name,
              argsSummary: JSON.stringify(args ?? {}).slice(0, 400),
            },
          });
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
          emit({
            type: 'tool.completed',
            toolCallId: call.id,
            data: {
              toolCallId: call.id,
              tool: call.name,
              ok: status === 'ok',
              status,
              durationMs,
              preview: result.content.slice(0, 600),
              ...(status === 'ok' ? {} : { error: result.content.slice(0, 600) }),
            },
          });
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
      createModel: (resolved) => {
        if (options.llm !== undefined) return options.llm;
        if (resolved.modelRef === defaultModel.modelRef) return defaultModel;
        return new ScriptedChatModel([], {
          modelRef: resolved.modelRef || resolved.model,
          model: resolved.model || resolved.modelRef,
        });
      },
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
