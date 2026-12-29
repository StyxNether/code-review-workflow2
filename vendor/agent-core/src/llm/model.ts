import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import { ChatOpenAI } from '@langchain/openai';
import type { CallUsage } from '@cra2/protocol';
import type { ResolvedModel } from '../config/service.js';
import { LLMError, translateLLMError } from './errors.js';
import { resolveThinkingParams, ThinkingLevelError } from './thinking.js';
import { parseMessageUsage } from './usage.js';

export const DEFAULT_TEMPERATURE = 0.2;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_RETRIES = 3;
export const PROBE_TIMEOUT_MS = 15_000;
export const PROBE_MAX_TOKENS = 1;

export type ChatRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface ChatModelInvokeOptions {
  signal?: AbortSignal;
}

export interface ChatToolCall {
  id?: string;
  name: string;
  arguments: string;
}

export interface ChatModelResponse {
  content: string;
  reasoning?: string;
  finishReason?: string;
  toolCalls?: ChatToolCall[];
  usage?: CallUsage;
}

export type ChatStreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'done'; response: ChatModelResponse };

/** Core-owned model interface; LangChain types never cross this boundary. */
export interface ChatModelPort {
  readonly modelRef: string;
  readonly model: string;
  invoke(messages: readonly ChatMessage[], options?: ChatModelInvokeOptions): Promise<ChatModelResponse>;
  stream(
    messages: readonly ChatMessage[],
    options?: ChatModelInvokeOptions,
  ): AsyncIterable<ChatStreamEvent>;
}

export interface LlmClientOptions {
  /** Injected fetch implementation (fake HTTP in tests / proxy in runtime). */
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  maxTokens?: number;
}

/**
 * Temperature policy (Design §5.4): per-model explicit override wins; non-
 * reasoning models default to 0.2; reasoning/thinking models omit temperature.
 */
export function resolveTemperature(
  resolved: Pick<ResolvedModel, 'temperature' | 'reasoning'>,
): number | undefined {
  if (resolved.temperature !== undefined) {
    return resolved.temperature;
  }
  return resolved.reasoning ? undefined : DEFAULT_TEMPERATURE;
}

function toLangChainMessages(messages: readonly ChatMessage[]): BaseMessage[] {
  return messages.map((message) => {
    switch (message.role) {
      case 'system':
        return new SystemMessage(message.content);
      case 'assistant':
        return new AIMessage(message.content);
      case 'user':
        return new HumanMessage(message.content);
    }
  });
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const block of content) {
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

interface LangChainMessageLike {
  content?: unknown;
  additional_kwargs?: Record<string, unknown> | undefined;
  response_metadata?: Record<string, unknown> | undefined;
  usage_metadata?: unknown;
  tool_calls?: unknown;
  tool_call_chunks?: unknown;
}

function reasoningFromMessage(message: LangChainMessageLike): string | undefined {
  const value = message.additional_kwargs?.reasoning_content;
  if (typeof value === 'string' && value !== '') {
    return value;
  }
  return undefined;
}

function finishReasonFromMessage(message: LangChainMessageLike): string | undefined {
  const metadata = message.response_metadata;
  if (metadata === undefined) {
    return undefined;
  }
  const finish = metadata.finish_reason;
  if (typeof finish === 'string' && finish !== '') {
    return finish;
  }
  const normalized = metadata.normalized_finish_reason;
  if (typeof normalized === 'string' && normalized !== '') {
    return normalized;
  }
  return undefined;
}

function toolCallsFromMessage(message: LangChainMessageLike): ChatToolCall[] {
  if (!Array.isArray(message.tool_calls)) {
    return [];
  }
  const calls: ChatToolCall[] = [];
  for (const entry of message.tool_calls) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name : undefined;
    if (name === undefined) {
      continue;
    }
    const args = record.args;
    calls.push({
      ...(typeof record.id === 'string' ? { id: record.id } : {}),
      name,
      arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
    });
  }
  return calls;
}

function toModelResponse(message: unknown): ChatModelResponse {
  const like = (typeof message === 'object' && message !== null ? message : {}) as LangChainMessageLike;
  const content = textFromContent(like.content);
  const reasoning = reasoningFromMessage(like);
  const finishReason = finishReasonFromMessage(like);
  const toolCalls = toolCallsFromMessage(like);
  const usage = parseMessageUsage(like);
  return {
    content,
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(finishReason !== undefined ? { finishReason } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

function validateBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (trimmed === '') {
    throw new LLMError({
      code: 'config',
      retryable: false,
      message: '未配置 base_url：请在供应商配置中补充有效的 http(s) 接入点。',
    });
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('unsupported protocol');
    }
  } catch (error) {
    throw new LLMError({
      code: 'config',
      retryable: false,
      message: `base_url 不是有效的 http(s) 地址：${trimmed}`,
      cause: error,
    });
  }
  return trimmed;
}

function buildChatClient(resolved: ResolvedModel, options: LlmClientOptions): ChatOpenAI {
  const apiKey = resolved.apiKey.trim();
  if (apiKey === '') {
    throw new LLMError({
      code: 'config',
      retryable: false,
      message: '未配置 API key：请在供应商配置中补充，或设置对应供应商的 API key 环境变量。',
    });
  }
  let modelKwargs: Record<string, unknown> | undefined;
  if (resolved.thinking !== undefined && resolved.thinking.trim() !== '') {
    try {
      modelKwargs = resolveThinkingParams(resolved.thinking);
    } catch (error) {
      if (error instanceof ThinkingLevelError) {
        throw new LLMError({
          code: 'config',
          retryable: false,
          message: `思考挡位不合法：${error.message}`,
          cause: error,
        });
      }
      throw error;
    }
  }
  const temperature = resolveTemperature(resolved);
  const configuration: { baseURL: string; fetch?: typeof fetch } = {
    baseURL: validateBaseUrl(resolved.baseUrl),
  };
  if (options.fetch !== undefined) {
    configuration.fetch = options.fetch;
  }
  return new ChatOpenAI({
    model: resolved.model,
    apiKey,
    configuration: configuration as ConstructorParameters<typeof ChatOpenAI>[0] extends
      | { configuration?: infer C }
      | undefined
      ? C
      : never,
    ...(temperature !== undefined ? { temperature } : {}),
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    // Locked @langchain/openai 1.9.1 routes maxRetries through LangChain's
    // AsyncCaller (OpenAI SDK client itself uses maxRetries=0); see PROGRESS
    // for the observed framework retry policy (it also retries some 4xx).
    maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
    streamUsage: true,
    ...(modelKwargs !== undefined ? { modelKwargs } : {}),
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
  });
}

class ChatOpenAIModel implements ChatModelPort {
  readonly modelRef: string;
  readonly model: string;
  private readonly chat: ChatOpenAI;
  private readonly apiKey: string;

  constructor(resolved: ResolvedModel, chat: ChatOpenAI) {
    this.modelRef = resolved.modelRef;
    this.model = resolved.model;
    this.chat = chat;
    this.apiKey = resolved.apiKey;
  }

  async invoke(
    messages: readonly ChatMessage[],
    options: ChatModelInvokeOptions = {},
  ): Promise<ChatModelResponse> {
    try {
      const result = await this.chat.invoke(toLangChainMessages(messages), {
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      return toModelResponse(result);
    } catch (error) {
      throw translateLLMError(error, { secrets: [this.apiKey] });
    }
  }

  async *stream(
    messages: readonly ChatMessage[],
    options: ChatModelInvokeOptions = {},
  ): AsyncIterable<ChatStreamEvent> {
    let started = false;
    let content = '';
    let reasoning = '';
    let finishReason: string | undefined;
    let usage: CallUsage | undefined;
    const partialToolCalls = new Map<number, ChatToolCall>();
    try {
      // Any transport failure from here on belongs to the stream path; HTTP
      // status errors still keep their normal classification in translateLLMError.
      started = true;
      const stream = await this.chat.stream(toLangChainMessages(messages), {
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      for await (const chunk of stream) {
        const like = (typeof chunk === 'object' && chunk !== null ? chunk : {}) as LangChainMessageLike;
        const text = textFromContent(like.content);
        if (text !== '') {
          content += text;
          yield { type: 'text', delta: text };
        }
        const reasoningDelta = reasoningFromMessage(like);
        if (reasoningDelta !== undefined) {
          reasoning += reasoningDelta;
          yield { type: 'reasoning', delta: reasoningDelta };
        }
        const toolChunk = (chunk as { tool_call_chunks?: unknown } | null)?.tool_call_chunks;
        if (Array.isArray(toolChunk)) {
          for (const entry of toolChunk) {
            if (typeof entry !== 'object' || entry === null) {
              continue;
            }
            const record = entry as Record<string, unknown>;
            const index = typeof record.index === 'number' ? record.index : 0;
            const existing = partialToolCalls.get(index) ?? { name: '', arguments: '' };
            if (typeof record.id === 'string' && record.id !== '') {
              existing.id = record.id;
            }
            if (typeof record.name === 'string' && record.name !== '') {
              existing.name = record.name;
            }
            if (typeof record.args === 'string') {
              existing.arguments += record.args;
            }
            partialToolCalls.set(index, existing);
          }
        }
        const chunkFinish = finishReasonFromMessage(like);
        if (chunkFinish !== undefined) {
          finishReason = chunkFinish;
        }
        const chunkUsage = parseMessageUsage(like);
        if (chunkUsage !== undefined) {
          usage = chunkUsage;
        }
      }
    } catch (error) {
      throw translateLLMError(error, { secrets: [this.apiKey], duringStream: started });
    }
    const toolCalls = [...partialToolCalls.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, call]) => call)
      .filter((call) => call.name !== '');
    const response: ChatModelResponse = {
      content,
      ...(reasoning !== '' ? { reasoning } : {}),
      ...(finishReason !== undefined ? { finishReason } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(usage !== undefined ? { usage } : {}),
    };
    yield { type: 'done', response };
  }
}

/**
 * Builds a core ChatModelPort backed by LangChain ChatOpenAI (OpenAI-compatible).
 * Temperature, timeout, retry, stream_usage and thinking request fields are
 * configured per Design §5.2/§5.4.
 */
export function createModel(resolved: ResolvedModel, options: LlmClientOptions = {}): ChatModelPort {
  const chat = buildChatClient(resolved, options);
  return new ChatOpenAIModel(resolved, chat);
}
