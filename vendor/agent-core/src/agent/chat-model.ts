import { BaseChatModel, type BaseChatModelCallOptions } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager';
import type { ChatResult } from '@langchain/core/outputs';
import { z } from 'zod';
import type {
  ChatMessage,
  ChatModelPort,
  ChatModelResponse,
  ChatToolCall,
  ChatToolDefinition,
} from '../llm/model.js';

/** Mutable per-call state shared between the runtime and the adapter. */
export interface CoreChatCallState {
  messageId?: string;
  onDelta?: (kind: 'text' | 'reasoning', delta: string) => void;
  onComplete?: (response: ChatModelResponse, durationMs: number) => void;
  now?: () => number;
}

export interface CoreChatModelOptions {
  port: ChatModelPort;
  callState: CoreChatCallState;
  boundTools?: ChatToolDefinition[];
  boundToolChoice?: 'auto' | 'none' | 'required';
}

function messageText(content: unknown): string {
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

function parseToolArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function toChatMessage(message: BaseMessage): ChatMessage {
  if (SystemMessage.isInstance(message)) {
    return { role: 'system', content: messageText(message.content) };
  }
  if (HumanMessage.isInstance(message)) {
    return { role: 'user', content: messageText(message.content) };
  }
  if (ToolMessage.isInstance(message)) {
    return {
      role: 'tool',
      content: messageText(message.content),
      toolCallId: (message as { tool_call_id?: string }).tool_call_id ?? '',
      ...(typeof (message as { name?: unknown }).name === 'string'
        ? { name: (message as { name: string }).name }
        : {}),
    };
  }
  if (AIMessage.isInstance(message)) {
    const toolCalls = Array.isArray(message.tool_calls)
      ? message.tool_calls.map((call) => ({
          ...(typeof call.id === 'string' && call.id !== '' ? { id: call.id } : {}),
          name: call.name,
          arguments: JSON.stringify(call.args ?? {}),
        }))
      : [];
    return {
      role: 'assistant',
      content: messageText(message.content),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    };
  }
  return { role: 'user', content: messageText(message.content) };
}

function toolDefinitionFromLangChainTool(tool: unknown): ChatToolDefinition {
  const candidate = (typeof tool === 'object' && tool !== null ? tool : {}) as {
    name?: unknown;
    description?: unknown;
    schema?: unknown;
  };
  const name = typeof candidate.name === 'string' ? candidate.name : '';
  const description = typeof candidate.description === 'string' ? candidate.description : '';
  let parameters: Record<string, unknown> = { type: 'object', properties: {} };
  if (candidate.schema !== undefined) {
    try {
      parameters = z.toJSONSchema(candidate.schema as z.ZodType) as Record<string, unknown>;
    } catch {
      parameters = { type: 'object', properties: {} };
    }
  }
  return { name, description, parameters };
}

/**
 * LangChain BaseChatModel adapter over the core-owned ChatModelPort. It keeps
 * LangChain/LangGraph types inside core and forwards streaming deltas through
 * callbacks so the runtime can normalize them into ephemeral events.
 */
export class CoreChatModel extends BaseChatModel<BaseChatModelCallOptions> {
  private readonly port: ChatModelPort;
  private readonly callState: CoreChatCallState;
  private readonly boundTools: ChatToolDefinition[];
  private readonly boundToolChoice?: 'auto' | 'none' | 'required';

  constructor(options: CoreChatModelOptions) {
    super({});
    this.port = options.port;
    this.callState = options.callState;
    this.boundTools = options.boundTools ?? [];
    this.boundToolChoice = options.boundToolChoice;
  }

  _llmType(): string {
    return 'cra2-core';
  }

  override bindTools(tools: unknown[], kwargs?: Partial<BaseChatModelCallOptions>): this {
    const toolChoiceRaw = (kwargs as { tool_choice?: unknown } | undefined)?.tool_choice;
    let toolChoice: 'auto' | 'none' | 'required' | undefined;
    if (toolChoiceRaw === 'auto' || toolChoiceRaw === 'none' || toolChoiceRaw === 'required') {
      toolChoice = toolChoiceRaw;
    } else if (toolChoiceRaw === 'any') {
      toolChoice = 'required';
    }
    const next = new CoreChatModel({
      port: this.port,
      callState: this.callState,
      boundTools: tools.map(toolDefinitionFromLangChainTool),
      ...(toolChoice !== undefined ? { boundToolChoice: toolChoice } : {}),
    });
    return next as unknown as this;
  }

  async _generate(
    messages: BaseMessage[],
    options: this['ParsedCallOptions'],
    _runManager?: CallbackManagerForLLMRun,
  ): Promise<ChatResult> {
    const signal = (options as { signal?: AbortSignal }).signal;
    const now = this.callState.now ?? ((): number => Date.now());
    const startedAt = now();
    const chatMessages = messages.map(toChatMessage);
    let response: ChatModelResponse | undefined;
    for await (const event of this.port.stream(chatMessages, {
      ...(signal !== undefined ? { signal } : {}),
      ...(this.boundTools.length > 0 ? { tools: this.boundTools } : {}),
      ...(this.boundToolChoice !== undefined ? { toolChoice: this.boundToolChoice } : {}),
    })) {
      if (event.type === 'text') {
        this.callState.onDelta?.('text', event.delta);
      } else if (event.type === 'reasoning') {
        this.callState.onDelta?.('reasoning', event.delta);
      } else {
        response = event.response;
      }
    }
    if (response === undefined) {
      throw new Error('模型流未返回最终响应');
    }
    const durationMs = Math.max(0, now() - startedAt);
    this.callState.onComplete?.(response, durationMs);

    const toolCalls: ChatToolCall[] = response.toolCalls ?? [];
    const lcToolCalls = toolCalls.map((call, index) => ({
      id: call.id ?? `call_${this.callState.messageId ?? 'msg'}_${String(index)}`,
      name: call.name,
      args: parseToolArgs(call.arguments),
      type: 'tool_call' as const,
    }));
    const message = new AIMessage({
      id: this.callState.messageId ?? `msg_${String(startedAt)}`,
      content: response.content,
      ...(lcToolCalls.length > 0 ? { tool_calls: lcToolCalls } : {}),
      response_metadata: {
        ...(response.finishReason !== undefined ? { finish_reason: response.finishReason } : {}),
      },
    });
    const result: ChatResult = {
      generations: [
        {
          text: response.content,
          message,
        },
      ],
      llmOutput: response.usage
        ? {
            tokenUsage: {
              promptTokens: response.usage.inputTokens,
              completionTokens: response.usage.outputTokens,
            },
          }
        : {},
    };
    return result;
  }
}
