import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { createAgent, createMiddleware } from 'langchain';
import { canonicalJson, type CallUsage, type ToolResult, type UsageSummary } from '@cra2/protocol';
import {
  buildRequest,
  canonicalizeTools,
  compactHistory,
  estimateRequestTokens,
  fingerprint,
  toolDefinitionFromZod,
  type ContextBuilder,
} from '../context/builder.js';
import { isContextOverflowError } from '../context/manager.js';
import { maskSecrets, redactValue } from '../permissions/redact.js';
import type { ChatModelResponse } from '../llm/model.js';
import type { Storage } from '../storage/index.js';
import { createToolExecutor, type ToolExecutor } from '../tools/executor.js';
import { errorResult, type ToolDef } from '../tools/types.js';
import { isAbortError } from '../util/abort.js';
import { makeId } from '../util/id.js';
import { CoreChatModel, type CoreChatCallState } from './chat-model.js';
import type {
  CoreDurableEvent,
  CoreEphemeralEvent,
  CoreEvent,
  Message as RuntimeMessage,
  PreparedModelCall,
  TaskError,
  TaskResult,
  TaskRunInput,
  TaskRuntime,
  TaskRuntimeHooks,
  TaskRuntimeOptions,
  TaskToolEvent,
} from './contracts.js';
import { AgentError } from './errors.js';

const DEFAULT_MAX_ROUNDS = 10;
const MAX_ROUNDS_LIMIT = 50;
const LOOP_REPEAT_REMINDER = 3;
const LOOP_REPEAT_ABORT = 4;
const MAX_CONSECUTIVE_TOOL_FAILURES = 5;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageText(rawContent: unknown): string {
  if (typeof rawContent === 'string') {
    return rawContent;
  }
  if (!Array.isArray(rawContent)) {
    return '';
  }
  const parts: string[] = [];
  for (const block of rawContent) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (
      typeof block === 'object' &&
      block !== null &&
      'text' in block &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join('');
}

function parseArgsObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function runtimeMessageToLangChain(message: RuntimeMessage): BaseMessage {
  switch (message.role) {
    case 'system':
      return new SystemMessage(message.content);
    case 'assistant': {
      const toolCalls = (message.toolCalls ?? []).map((call) => ({
        id: call.id,
        name: call.name,
        args:
          typeof call.args === 'object' && call.args !== null && !Array.isArray(call.args)
            ? (call.args as Record<string, unknown>)
            : {},
        type: 'tool_call' as const,
      }));
      return new AIMessage({
        content: message.content,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    }
    case 'tool':
      return new ToolMessage({
        content: message.content,
        tool_call_id: message.toolCallId ?? '',
      });
    default:
      return new HumanMessage(message.content);
  }
}

function taskToMessages(task: string | RuntimeMessage[]): RuntimeMessage[] {
  if (typeof task === 'string') {
    return [{ role: 'user', kind: 'user', content: task }];
  }
  return task.map((message) => ({ ...message }));
}

function isTurnStart(message: RuntimeMessage | undefined): boolean {
  return (
    message !== undefined &&
    message.role === 'user' &&
    (message.kind === undefined || message.kind === 'user')
  );
}

/**
 * Budget trim candidates in ascending order: the start of each real user turn
 * inside the caller-provided history plus the task boundary. Cutting only at
 * these points never separates an assistant `toolCalls` message from its tool
 * replies, and always preserves the task messages themselves.
 */
function trimCandidates(messages: readonly RuntimeMessage[], historyCount: number): number[] {
  const candidates: number[] = [];
  for (let index = 0; index < historyCount && index < messages.length; index += 1) {
    if (isTurnStart(messages[index])) {
      candidates.push(index);
    }
  }
  if (historyCount > 0 && historyCount < messages.length) {
    candidates.push(historyCount);
  }
  return candidates;
}

function buildDefaultPrepared(input: {
  systemPrompt: string;
  tools: readonly ToolDef[];
  messages: RuntimeMessage[];
  isFinalize: boolean;
  maxContextTokens?: number;
  context: ContextBuilder;
  /** Number of leading messages that came from caller history (task starts after). */
  historyCount: number;
}): PreparedModelCall {
  const contextTools = canonicalizeTools(input.tools.map((tool) => toolDefinitionFromZod(tool)));
  const effectiveTools = input.isFinalize ? [] : contextTools;
  // The finalization exception is a single tool-less call with an explicit
  // instruction to answer directly; include it in the fingerprinted history.
  const baseMessages = input.isFinalize
    ? [
        ...input.messages,
        {
          role: 'user' as const,
          kind: 'internal_status' as const,
          internal: true,
          content:
            '[系统收尾指令] 已达到最大工具轮次，工具已禁用；请基于已有信息直接给出最终答复，不要再请求工具。',
        },
      ]
    : input.messages.slice();
  const compute = (
    messages: RuntimeMessage[],
  ): { prepared: PreparedModelCall; toolsJson: string } => {
    const bundle = input.context.buildRequest({
      systemPrompt: input.systemPrompt,
      tools: effectiveTools,
      history: messages,
      epoch: 0,
    });
    return {
      toolsJson: bundle.toolsJson,
      prepared: {
        systemPrompt: bundle.systemPrompt,
        messages: bundle.messages.filter((message) => message.role !== 'system') as RuntimeMessage[],
        tools: effectiveTools,
        staticPrefixFingerprint: bundle.staticPrefixFingerprint,
        requestPrefixFingerprint: bundle.requestPrefixFingerprint,
        epoch: bundle.epoch,
        mode: input.isFinalize ? 'max_rounds_finalize' : 'normal',
      },
    };
  };
  let messages = baseMessages;
  let computed = compute(messages);
  const maxTokens = input.maxContextTokens;
  if (maxTokens !== undefined && maxTokens > 0) {
    const candidates = trimCandidates(baseMessages, input.historyCount);
    let offset = 0;
    let candidateIndex = 0;
    while (
      estimateRequestTokens(computed.prepared.systemPrompt, computed.toolsJson, messages) > maxTokens
    ) {
      while (candidateIndex < candidates.length && (candidates[candidateIndex] ?? 0) <= offset) {
        candidateIndex += 1;
      }
      const nextCut = candidates[candidateIndex];
      if (nextCut === undefined || nextCut >= baseMessages.length) {
        break;
      }
      candidateIndex += 1;
      offset = nextCut;
      messages = baseMessages.slice(offset);
      computed = compute(messages);
    }
  }
  return computed.prepared;
}

function summarizeUsage(calls: Array<{ usage: CallUsage; model: string }>): UsageSummary {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let hasCached = false;
  let cachedInput = 0;
  let reasoningTokens = 0;
  let hasReasoning = false;
  const byModel = new Map<
    string,
    { calls: number; inputTokens: number; outputTokens: number; cachedTokens: number; cachedInput: number; hasCached: boolean }
  >();
  for (const call of calls) {
    inputTokens += call.usage.inputTokens;
    outputTokens += call.usage.outputTokens;
    const entry = byModel.get(call.model) ?? {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cachedInput: 0,
      hasCached: false,
    };
    entry.calls += 1;
    entry.inputTokens += call.usage.inputTokens;
    entry.outputTokens += call.usage.outputTokens;
    if (call.usage.cachedTokens !== undefined) {
      cachedTokens += call.usage.cachedTokens;
      cachedInput += call.usage.inputTokens;
      hasCached = true;
      entry.cachedTokens += call.usage.cachedTokens;
      entry.cachedInput += call.usage.inputTokens;
      entry.hasCached = true;
    }
    if (call.usage.reasoningTokens !== undefined) {
      reasoningTokens += call.usage.reasoningTokens;
      hasReasoning = true;
    }
    byModel.set(call.model, entry);
  }
  const byModelSummary: Record<
    string,
    {
      calls: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens?: number;
      cacheHitRate?: number;
    }
  > = {};
  for (const [model, entry] of byModel) {
    byModelSummary[model] = {
      calls: entry.calls,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      ...(entry.hasCached ? { cachedTokens: entry.cachedTokens } : {}),
      ...(entry.hasCached && entry.cachedInput > 0
        ? { cacheHitRate: Math.min(1, entry.cachedTokens / entry.cachedInput) }
        : {}),
    };
  }
  return {
    calls: calls.length,
    inputTokens,
    outputTokens,
    ...(hasCached ? { cachedTokens } : {}),
    ...(hasCached && cachedInput > 0 ? { cacheHitRate: Math.min(1, cachedTokens / cachedInput) } : {}),
    ...(hasReasoning ? { reasoningTokens } : {}),
    ...(calls.length > 0 ? { byModel: byModelSummary } : {}),
  };
}

/**
 * Creates the generic runtime (Design §10.1 / §19.1): LangChain createAgent
 * drives the single-agent loop while this wrapper owns tool bridging,
 * permissions/approvals, streaming normalization, max-round finalization,
 * context hooks, usage collection and cancellation.
 */
export function createTaskRuntime(options: TaskRuntimeOptions): TaskRuntime {
  const executor: ToolExecutor = createToolExecutor();
  const context: ContextBuilder = options.context ?? {
    buildRequest,
    compact: compactHistory,
    fingerprint,
  };
  const storage: Storage | undefined =
    options.storage === undefined
      ? undefined
      : 'database' in options.storage
        ? options.storage
        : options.storage.current;
  const runtimeDataDir = options.dataDir ?? storage?.database.dataDir ?? options.workspace?.dataDir;
  const runtimeSnapshots = options.snapshots ?? storage?.snapshots;
  const runtimePatchJournals = options.patchJournals ?? storage?.patchJournals;

  function resolveRuntimeTools(inputTools: readonly ToolDef[] | undefined): ToolDef<unknown>[] {
    const chosen = inputTools ?? options.tools ?? [];
    return [...chosen].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) as ToolDef<unknown>[];
  }

  async function runTaskInternal(input: TaskRunInput): Promise<TaskResult> {
    const hooks: TaskRuntimeHooks = input.hooks ?? {};
    const llm = options.llm;
    const tools = resolveRuntimeTools(input.tools ?? options.tools);
    const toolMap = new Map(tools.map((tool) => [tool.name, tool]));
    const modelName = llm.model || llm.modelRef || 'unknown';
    const runId = input.runId ?? makeId('run');
    const sessionId = input.sessionId ?? 'task';
    const maxRounds = Math.min(
      MAX_ROUNDS_LIMIT,
      Math.max(1, Math.floor(input.budget.maxRounds ?? options.maxRounds ?? DEFAULT_MAX_ROUNDS)),
    );
    const eventSink: (event: CoreEvent) => void =
      input.eventSink ?? options.eventSink ?? ((): void => undefined);
    let suppressLateEvents = false;
    const emitDurable = async (event: CoreDurableEvent): Promise<void> => {
      if (suppressLateEvents) {
        return;
      }
      if (hooks.emitDurable !== undefined) {
        await hooks.emitDurable(event);
        return;
      }
      eventSink(event);
    };
    const emitEphemeral = (event: CoreEphemeralEvent): void => {
      if (suppressLateEvents) {
        return;
      }
      if (hooks.emitEphemeral !== undefined) {
        hooks.emitEphemeral(event);
        return;
      }
      eventSink(event);
    };

    let runMessages: RuntimeMessage[] = [...input.history.map((m) => ({ ...m })), ...taskToMessages(input.task)];
    // Fail fast before the first model call when tools cannot possibly run:
    // per-tool silent failures (design §19.1 generic runtime) hide miswiring.
    if (tools.length > 0) {
      if (options.workspace === undefined) {
        return {
          text: '',
          messages: runMessages.map((message) => ({ ...message })),
          usage: summarizeUsage([]),
          toolEvents: [],
          finishReason: 'error',
          error: {
            code: 'workspace_required',
            message: `运行时未配置工作区（workspace），无法执行 ${String(tools.length)} 个工具；请传入 workspace 或改用无工具任务。`,
          },
        };
      }
      if (runtimeDataDir === undefined) {
        return {
          text: '',
          messages: runMessages.map((message) => ({ ...message })),
          usage: summarizeUsage([]),
          toolEvents: [],
          finishReason: 'error',
          error: {
            code: 'data_dir_required',
            message: `运行时未配置数据目录（dataDir），无法执行 ${String(tools.length)} 个工具；请传入 dataDir 或注入 storage。`,
          },
        };
      }
    }
    const historyCount = input.history.length;
    let finalText = '';
    let roundsUsed = 0;
    let finalizeUsed = false;
    let finalizeHappened = false;
    let finalizePrefixRecorded = false;
    let previousPreparedStatic: string | undefined;
    let previousPreparedRequest: string | undefined;
    let previousPreparedEpoch: number | undefined;
    let callIndex = 0;
    let modelCallCounter = 0;
    const completionBox: {
      value: { messageId: string; response: ChatModelResponse; durationMs: number } | undefined;
    } = { value: undefined };
    const usageCalls: Array<{ usage: CallUsage; model: string }> = [];
    const toolEvents: TaskToolEvent[] = [];
    const controller = new AbortController();
    let previousRoundFingerprint: string | undefined;
    let repeatedRoundCount = 0;
    let currentRoundRepeatCount = 1;
    let consecutiveToolFailures = 0;
    let toolResultCount = 0;
    let loopDetected = false;
    let totalTokens = 0;
    let budgetError: AgentError | undefined;
    let fatalError: AgentError | undefined;

    const callState: CoreChatCallState = {
      now: () => Date.now(),
      onDelta: (kind, delta) => {
        const messageId = callState.messageId;
        if (messageId === undefined || delta === '') {
          return;
        }
        emitEphemeral({
          type: kind === 'text' ? 'message.delta' : 'reasoning.delta',
          messageId,
          data: { delta },
        });
      },
      onComplete: (response, durationMs) => {
        const messageId = callState.messageId;
        if (messageId === undefined) {
          return;
        }
        completionBox.value = { messageId, response, durationMs };
      },
    };
    const chatModel = new CoreChatModel({ port: llm, callState });

    const lcTools = tools.map(
      (tool) =>
        new DynamicStructuredTool({
          name: tool.name,
          description: tool.description,
          schema: tool.parameters,
          func: async () => 'handled-by-runtime',
        }),
    );
    const lcToolByName = new Map(lcTools.map((tool) => [tool.name, tool]));

    async function afterToolResult(args: {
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
    }): Promise<void> {
      if (hooks.onToolResult !== undefined) {
        await hooks.onToolResult(args);
        return;
      }
      runMessages = [...runMessages, args.toolMessage];
      await emitDurable({
        type: 'message.completed',
        data: {
          messageId: args.messageId,
          role: 'tool',
          ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
          content: args.toolMessage.content,
        },
        runId,
      });
    }

    async function handleSyntheticToolFailure(inputArgs: {
      toolCallId: string;
      toolName: string;
      args: unknown;
      result: ToolResult;
      round: number;
    }): Promise<ToolMessage> {
      const argsSummary = maskSecrets(JSON.stringify(inputArgs.args ?? {})).slice(0, 400);
      await emitDurable({
        type: 'tool.started',
        data: { toolCallId: inputArgs.toolCallId, tool: inputArgs.toolName, argsSummary },
        runId,
      });
      const preview = maskSecrets(inputArgs.result.content).slice(0, 600);
      await emitDurable({
        type: 'tool.completed',
        data: {
          toolCallId: inputArgs.toolCallId,
          ok: false,
          durationMs: 0,
          preview,
          error: preview,
        },
        runId,
      });
      const messageId = makeId('msg');
      const toolMessage: RuntimeMessage = {
        id: messageId,
        role: 'tool',
        kind: 'tool',
        content: inputArgs.result.content,
        toolCallId: inputArgs.toolCallId,
        ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      };
      toolResultCount += 1;
      await afterToolResult({
        messageId,
        toolMessage,
        toolCallId: inputArgs.toolCallId,
        toolName: inputArgs.toolName,
        args: inputArgs.args,
        result: inputArgs.result,
        ok: false,
        durationMs: 0,
        round: inputArgs.round,
        toolCallCount: toolResultCount,
      });
      toolEvents.push({
        toolCallId: inputArgs.toolCallId,
        tool: inputArgs.toolName,
        args: redactValue(inputArgs.args, false, ['path', 'cwd']),
        ok: false,
        durationMs: 0,
        contentPreview: maskSecrets(inputArgs.result.content).slice(0, 200),
      });
      return new ToolMessage({
        content: inputArgs.result.content,
        tool_call_id: inputArgs.toolCallId,
        name: inputArgs.toolName,
        status: 'error',
      });
    }

    const middleware = createMiddleware({
      name: 'Cra2Runtime',
      wrapModelCall: async (request, handler) => {
        if (fatalError !== undefined) {
          controller.abort();
          throw fatalError;
        }
        if (controller.signal.aborted || input.signal.aborted) {
          throw createAbortError();
        }
        const isFinalize = !finalizeUsed && roundsUsed >= maxRounds;
        const messageId = makeId('msg');
        callState.messageId = messageId;
        completionBox.value = undefined;
        modelCallCounter += 1;
        const round = isFinalize ? maxRounds + 1 : Math.min(roundsUsed + 1, maxRounds);
        callIndex = modelCallCounter - 1;

        const prepare = async (): Promise<PreparedModelCall> => {
          if (hooks.prepareModelCall !== undefined) {
            return hooks.prepareModelCall({
              round,
              isFinalize,
              callIndex,
              messageId,
              defaultSystemPrompt: input.systemPrompt,
              defaultTools: tools,
              defaultMessages: runMessages,
              rails: {
                maxRounds,
                ...(input.budget.maxContextTokens !== undefined
                  ? { maxContextTokens: input.budget.maxContextTokens }
                  : {}),
                ...(input.budget.maxTotalTokens !== undefined
                  ? { maxTotalTokens: input.budget.maxTotalTokens }
                  : {}),
                ...(input.budget.timeoutMs !== undefined ? { timeoutMs: input.budget.timeoutMs } : {}),
              },
              runId,
              sessionId,
              ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
              signal: controller.signal,
            });
          }
          return buildDefaultPrepared({
            systemPrompt: input.systemPrompt,
            tools,
            messages: runMessages,
            isFinalize,
            context,
            historyCount,
            ...(input.budget.maxContextTokens !== undefined
              ? { maxContextTokens: input.budget.maxContextTokens }
              : {}),
          });
        };

        let prepared = await prepare();
        if (hooks.prepareModelCall === undefined) {
          if (isFinalize && !finalizePrefixRecorded) {
            finalizePrefixRecorded = true;
            await emitDurable({
              type: 'cache.prefix_changed',
              data: {
                reason: 'max_rounds_finalize',
                staticPrefixFingerprint: prepared.staticPrefixFingerprint,
                requestPrefixFingerprint: prepared.requestPrefixFingerprint,
                ...(previousPreparedRequest !== undefined
                  ? { previousRequestPrefixFingerprint: previousPreparedRequest }
                  : {}),
                epoch: prepared.epoch,
              },
              runId,
            });
          } else if (
            !isFinalize &&
            previousPreparedStatic !== undefined &&
            previousPreparedRequest !== undefined &&
            (previousPreparedStatic !== prepared.staticPrefixFingerprint ||
              (previousPreparedEpoch !== undefined && previousPreparedEpoch !== prepared.epoch))
          ) {
            await emitDurable({
              type: 'cache.prefix_changed',
              data: {
                reason: 'history_rewrite',
                staticPrefixFingerprint: prepared.staticPrefixFingerprint,
                requestPrefixFingerprint: prepared.requestPrefixFingerprint,
                previousRequestPrefixFingerprint: previousPreparedRequest,
                epoch: prepared.epoch,
              },
              runId,
            });
          }
        }
        previousPreparedStatic = prepared.staticPrefixFingerprint;
        previousPreparedRequest = prepared.requestPrefixFingerprint;
        previousPreparedEpoch = prepared.epoch;
        const buildRequest = (plan: PreparedModelCall): typeof request => {
          const lcMessages = plan.messages
            .filter((message) => message.role !== 'system')
            .map(runtimeMessageToLangChain);
          const selectedTools = isFinalize
            ? []
            : plan.tools
                .map((tool) => lcToolByName.get(tool.name))
                .filter((tool): tool is (typeof lcTools)[number] => tool !== undefined);
          return {
            ...request,
            systemPrompt: plan.systemPrompt,
            messages: lcMessages,
            tools: selectedTools,
            ...(isFinalize ? { toolChoice: 'none' as const } : {}),
          };
        };

        let result: AIMessage;
        let overflowRetried = false;
        for (;;) {
          try {
            result = await handler(buildRequest(prepared));
            break;
          } catch (error) {
            if (
              !overflowRetried &&
              hooks.onOverflowRetry !== undefined &&
              isContextOverflowError(error)
            ) {
              overflowRetried = true;
              await hooks.onOverflowRetry({ round, isFinalize, callIndex });
              prepared = await prepare();
              continue;
            }
            throw error;
          }
        }

        const completed = completionBox.value as
          | { messageId: string; response: ChatModelResponse; durationMs: number }
          | undefined;
        const completion =
          completed !== undefined && completed.messageId === messageId ? completed : undefined;
        const response: ChatModelResponse =
          completion?.response ??
          (() => {
            const lcToolCalls = Array.isArray(result.tool_calls) ? result.tool_calls : [];
            return {
              content: messageText(result.content),
              ...(lcToolCalls.length > 0
                ? {
                    toolCalls: lcToolCalls.map((call) => ({
                      ...(typeof call.id === 'string' && call.id !== '' ? { id: call.id } : {}),
                      name: call.name,
                      arguments: JSON.stringify(call.args ?? {}),
                    })),
                  }
                : {}),
            } satisfies ChatModelResponse;
          })();
        const durationMs = completion?.durationMs ?? 0;
        const responseToolCalls = response.toolCalls ?? [];
        const protocolToolCalls = (isFinalize ? [] : responseToolCalls).map((call, index) => ({
          id: call.id ?? `call_${messageId}_${String(index)}`,
          name: call.name,
          args: parseArgsObject(call.arguments),
        }));
        if (!isFinalize && protocolToolCalls.length > 0) {
          let roundFingerprint: string;
          try {
            roundFingerprint = protocolToolCalls
              .map((call) => `${call.name}:${canonicalJson(call.args)}`)
              .sort()
              .join('|');
          } catch {
            roundFingerprint = protocolToolCalls
              .map((call) => `${call.name}:${JSON.stringify(call.args)}`)
              .sort()
              .join('|');
          }
          if (roundFingerprint === previousRoundFingerprint) {
            repeatedRoundCount += 1;
          } else {
            previousRoundFingerprint = roundFingerprint;
            repeatedRoundCount = 1;
          }
          currentRoundRepeatCount = repeatedRoundCount;
        }
        if (isFinalize) {
          result = new AIMessage({
            id: messageId,
            content: response.content,
            response_metadata: result.response_metadata ?? {},
          });
        }
        const content = messageText(result.content) || response.content;
        const assistantMessage: RuntimeMessage = {
          id: messageId,
          role: 'assistant',
          kind: 'assistant',
          content,
          ...(protocolToolCalls.length > 0 ? { toolCalls: protocolToolCalls } : {}),
          ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
          epoch: prepared.epoch,
        };
        if (protocolToolCalls.length === 0 || isFinalize) {
          finalText = content;
        }
        if (isFinalize) {
          finalizeUsed = true;
          finalizeHappened = true;
        } else if (protocolToolCalls.length > 0) {
          roundsUsed += 1;
        }

        if (hooks.onModelResponse !== undefined) {
          await hooks.onModelResponse({
            messageId,
            assistantMessage,
            response,
            prepared,
            callIndex,
            round,
            isFinalize,
            durationMs,
            ...(response.usage !== undefined ? { usage: response.usage } : {}),
          });
        } else {
          runMessages = [...runMessages, assistantMessage];
          await emitDurable({
            type: 'message.completed',
            data: {
              messageId,
              role: 'assistant',
              ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
              content,
              ...(protocolToolCalls.length > 0 ? { toolCalls: protocolToolCalls } : {}),
              ...(response.finishReason !== undefined
                ? { stopReason: isFinalize ? 'max_rounds' : response.finishReason }
                : isFinalize
                  ? { stopReason: 'max_rounds' }
                  : {}),
            },
            runId,
          });
          if (response.usage !== undefined) {
            usageCalls.push({ usage: response.usage, model: modelName });
            await emitDurable({
              type: 'usage.updated',
              data: {
                runId,
                callIndex,
                usage: response.usage,
              },
              runId,
            });
          }
        }
        if (response.usage !== undefined) {
          totalTokens += response.usage.inputTokens + response.usage.outputTokens;
          if (input.budget.maxTotalTokens !== undefined && totalTokens > input.budget.maxTotalTokens) {
            budgetError = new AgentError(
              `总 token 预算已超出（${String(totalTokens)} > ${String(input.budget.maxTotalTokens)}）`,
              'budget_exceeded',
            );
            fatalError = fatalError ?? budgetError;
            controller.abort();
            throw budgetError;
          }
        }
        return result;
      },
      wrapToolCall: async (request) => {
        if (fatalError !== undefined) {
          controller.abort();
          throw fatalError;
        }
        if (controller.signal.aborted || input.signal.aborted) {
          throw createAbortError();
        }
        const toolCall = request.toolCall;
        const toolCallId =
          typeof toolCall.id === 'string' && toolCall.id !== '' ? toolCall.id : makeId('call');
        const toolName = toolCall.name;
        const args = isRecord(toolCall.args) ? toolCall.args : {};
        const toolDef = toolMap.get(toolName);
        const round = Math.min(roundsUsed + 1, maxRounds);
        if (toolDef === undefined) {
          return handleSyntheticToolFailure({
            toolCallId,
            toolName,
            args,
            result: errorResult(`未知工具：${toolName}`),
            round,
          });
        }
        if (options.workspace === undefined || runtimeDataDir === undefined) {
          return handleSyntheticToolFailure({
            toolCallId,
            toolName,
            args,
            result: errorResult('运行时未配置工作区/数据目录，无法执行工具。'),
            round,
          });
        }
        if (hooks.onBeforeToolExecute !== undefined) {
          await hooks.onBeforeToolExecute({
            toolCallId,
            toolName,
            args,
            round,
          });
        }

        const repeatCount = currentRoundRepeatCount;
        if (repeatCount >= LOOP_REPEAT_ABORT) {
          loopDetected = true;
          fatalError = new AgentError('检测到循环工具调用，已停止运行。', 'loop_detected');
          controller.abort();
          const loopResult = errorResult(
            `检测到循环调用：相同工具与参数已连续重复 ${String(repeatCount)} 次（${toolName}），已停止执行。`,
          );
          return handleSyntheticToolFailure({
            toolCallId,
            toolName,
            args,
            result: loopResult,
            round,
          });
        }

        const outcome = await executor.execute({
          tool: toolDef,
          rawArgs: args,
          sessionId,
          runId,
          ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
          toolCallId,
          workspace: options.workspace,
          dataDir: runtimeDataDir,
          permission: options.permission,
          mode: input.permissionMode ?? 'auto',
          headless: input.headless ?? options.headless ?? false,
          signal: controller.signal,
          ...(options.tracker !== undefined ? { tracker: options.tracker } : {}),
          ...(runtimeSnapshots !== undefined ? { snapshots: runtimeSnapshots } : {}),
          ...(runtimePatchJournals !== undefined ? { patchJournals: runtimePatchJournals } : {}),
          ...(options.memory !== undefined ? { memory: options.memory } : {}),
          ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
          ...(options.env !== undefined ? { env: options.env } : {}),
          ...(options.timeoutSources !== undefined ? { timeoutSources: options.timeoutSources } : {}),
          approvals: async (context) => {
            const handler = input.approvals ?? options.approvalHandler;
            if (handler === undefined) {
              return { allow: false, scope: 'once', reason: '未配置审批处理器' };
            }
            return handler(context);
          },
          emitDurable,
          ...(emitEphemeral !== undefined ? { emitEphemeral } : {}),
          onPlanUpdate: async (items) => {
            await emitDurable({
              type: 'plan.updated',
              data: { items },
              runId,
            });
            await hooks.onPlanUpdated?.(items);
          },
        });

        let result = outcome.result;
        let persistedContent = outcome.persistedContent;
        if (repeatCount === LOOP_REPEAT_REMINDER) {
          const reminder = '[循环提醒] 相同工具与参数已连续重复 3 次，请更换策略或结束当前任务。\n';
          result = { ...result, content: `${reminder}${result.content}` };
          persistedContent = `${reminder}${persistedContent}`;
        }
        if (result.ok) {
          consecutiveToolFailures = 0;
        } else {
          consecutiveToolFailures += 1;
        }
        const messageId = makeId('msg');
        const toolMessage: RuntimeMessage = {
          id: messageId,
          role: 'tool',
          kind: 'tool',
          content: persistedContent,
          toolCallId,
          ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
        };
        toolResultCount += 1;
        await afterToolResult({
          messageId,
          toolMessage,
          toolCallId,
          toolName,
          args,
          result,
          ok: result.ok,
          durationMs: outcome.durationMs,
          round,
          toolCallCount: toolResultCount,
        });
        toolEvents.push({
          toolCallId,
          tool: toolName,
          args: redactValue(args, outcome.credential, ['path', 'cwd']),
          ok: result.ok,
          durationMs: outcome.durationMs,
          contentPreview: maskSecrets(persistedContent).slice(0, 200),
        });
        if (consecutiveToolFailures >= MAX_CONSECUTIVE_TOOL_FAILURES) {
          fatalError = new AgentError(
            `工具连续失败 ${String(consecutiveToolFailures)} 次，运行终止。`,
            'too_many_failures',
          );
          controller.abort();
        }
        if (loopDetected) {
          fatalError = fatalError ?? new AgentError('检测到循环工具调用，已停止运行。', 'loop_detected');
          controller.abort();
        }
        return new ToolMessage({
          content: result.content,
          tool_call_id: toolCallId,
          name: toolName,
          status: result.ok ? 'success' : 'error',
        });
      },
    });

    const agent = createAgent({
      model: chatModel,
      tools: lcTools,
      systemPrompt: input.systemPrompt,
      middleware: [middleware],
    });

    const initialMessages = taskToMessages(input.task)
      .filter((message) => message.role !== 'system')
      .map(runtimeMessageToLangChain);
    const seedMessages =
      initialMessages.length > 0 ? initialMessages : [new HumanMessage({ content: '' })];
    const recursionLimit = Math.max(4, maxRounds * 2 + 4);

    const abortFromParent = (): void => controller.abort();
    if (input.signal.aborted) {
      controller.abort();
    } else {
      input.signal.addEventListener('abort', abortFromParent, { once: true });
    }
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (input.budget.timeoutMs !== undefined && input.budget.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, input.budget.timeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as unknown as { unref: () => void }).unref();
      }
    }

    let finishReason: TaskResult['finishReason'] = 'stop';
    let error: TaskError | undefined;
    try {
      await agent.invoke({ messages: seedMessages }, { recursionLimit, signal: controller.signal });
      if (budgetError !== undefined) {
        throw budgetError;
      }
      if (fatalError !== undefined) {
        throw fatalError;
      }
      if (loopDetected) {
        throw new AgentError('检测到循环工具调用，已停止运行。', 'loop_detected');
      }
      finishReason = finalizeHappened ? 'max_rounds' : 'stop';
    } catch (caught) {
      suppressLateEvents = true;
      if (fatalError !== undefined || budgetError !== undefined) {
        finishReason = 'error';
        error = classifyRuntimeError(fatalError ?? budgetError);
      } else {
        const aborted = input.signal.aborted || timedOut || isAbortError(caught);
        if (aborted) {
          finishReason = 'cancelled';
          if (timedOut && !input.signal.aborted) {
            error = { code: 'timeout', message: '运行超时，已取消', retryable: false };
          }
        } else {
          finishReason = 'error';
          error = classifyRuntimeError(caught);
        }
      }
    } finally {
      suppressLateEvents = true;
      controller.abort();
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      input.signal.removeEventListener('abort', abortFromParent);
    }

    if (finishReason === 'cancelled' || finishReason === 'error') {
      runMessages = backfillDanglingToolMessages(
        runMessages,
        error?.message ?? (finishReason === 'cancelled' ? '运行已取消' : '运行失败'),
      );
    }

    const result: TaskResult = {
      text: finalText || lastAssistantText(runMessages),
      messages: runMessages.map((message) => ({ ...message })),
      usage: summarizeUsage(usageCalls),
      toolEvents,
      finishReason,
      ...(error !== undefined ? { error } : {}),
    };
    return result;
  }

  return { runTask: runTaskInternal };
}

function createAbortError(): Error {
  const error = new Error('运行已取消');
  error.name = 'AbortError';
  return error;
}

function backfillDanglingToolMessages(messages: RuntimeMessage[], reason: string): RuntimeMessage[] {
  const result = messages.map((message) => ({ ...message }));
  const toolIds = new Set(
    result
      .filter((message) => message.role === 'tool' && message.toolCallId !== undefined)
      .map((message) => message.toolCallId as string),
  );
  for (const message of [...result]) {
    if (message.role !== 'assistant' || message.toolCalls === undefined) {
      continue;
    }
    for (const call of message.toolCalls) {
      if (toolIds.has(call.id)) {
        continue;
      }
      result.push({
        role: 'tool',
        kind: 'tool',
        content: `错误：${reason}（工具 ${call.name} 未完成）`,
        toolCallId: call.id,
        ...(message.turnId !== undefined ? { turnId: message.turnId } : {}),
      });
      toolIds.add(call.id);
    }
  }
  return result;
}

function lastAssistantText(messages: readonly RuntimeMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message !== undefined && message.role === 'assistant' && message.content !== '') {
      return message.content;
    }
  }
  return '';
}

function classifyRuntimeError(error: unknown): TaskError {
  let cursor: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 8 && typeof cursor === 'object' && cursor !== null; depth += 1) {
    if (seen.has(cursor)) {
      break;
    }
    seen.add(cursor);
    if (cursor instanceof AgentError) {
      return { code: cursor.code, message: cursor.message, retryable: cursor.retryable };
    }
    const candidate = cursor as {
      code?: unknown;
      message?: unknown;
      retryable?: unknown;
      name?: unknown;
      cause?: unknown;
    };
    if (typeof candidate.code === 'string' && candidate.code !== '') {
      const message =
        typeof candidate.message === 'string' && candidate.message !== ''
          ? maskSecrets(candidate.message)
          : maskSecrets(String(cursor));
      return {
        code: candidate.code,
        message,
        ...(typeof candidate.retryable === 'boolean' ? { retryable: candidate.retryable } : {}),
      };
    }
    cursor = candidate.cause;
  }
  const candidate = (typeof error === 'object' && error !== null ? error : {}) as {
    message?: unknown;
    retryable?: unknown;
    name?: unknown;
  };
  const message =
    typeof candidate.message === 'string'
      ? maskSecrets(candidate.message)
      : maskSecrets(String(error));
  const code =
    typeof candidate.name === 'string' && candidate.name !== ''
      ? candidate.name
      : 'runtime_error';
  return {
    code,
    message: message !== '' ? message : '运行时错误',
    ...(typeof candidate.retryable === 'boolean' ? { retryable: candidate.retryable } : {}),
  };
}

