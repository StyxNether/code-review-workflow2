import type { ChatMessage, ChatModelPort } from '../llm/model.js';
import type { MessageRecord } from '../session/types.js';
import { truncateToTokenLimit, estimateTokens } from './tokens.js';

/** LLM-backed archive summary generator port (optional; failure falls back). */
export interface ContextSummarizer {
  summarize(input: {
    sessionId: string;
    messages: readonly MessageRecord[];
    previousSummary?: string;
    maxTokens: number;
    signal?: AbortSignal;
  }): Promise<string>;
}

export type SummaryFallbackReason = 'no_summarizer' | 'summarizer_error' | 'empty_output';

export interface SummaryGenerationResult {
  text: string;
  tokens: number;
  truncated: boolean;
  usedFallback: boolean;
  fallbackReason?: SummaryFallbackReason;
}

const SECTION_LIMIT = 12;
const SNIPPET_LIMIT = 200;

function snippet(text: string, limit = SNIPPET_LIMIT): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= limit) {
    return collapsed;
  }
  return `${collapsed.slice(0, limit)}…`;
}

/**
 * Deterministic fallback summary used when the LLM summarizer is unavailable
 * or fails (Design §8.2 step 1). Covers goals, conclusions, tool usage and
 * carries forward any previous summary verbatim.
 */
export function deterministicFoldSummary(messages: readonly MessageRecord[]): string {
  const previousSummaries: string[] = [];
  const goals: string[] = [];
  const conclusions: string[] = [];
  const toolNotes: string[] = [];

  for (const message of messages) {
    if (message.kind === 'internal_summary') {
      previousSummaries.push(message.content.trim());
      continue;
    }
    if (message.kind === 'internal_status' || message.kind === 'internal_environment') {
      continue;
    }
    if (message.kind === 'internal_memory') {
      continue;
    }
    if (message.role === 'user') {
      if (message.content.trim() !== '') {
        goals.push(snippet(message.content));
      }
    } else if (message.role === 'assistant') {
      if (message.content.trim() !== '') {
        conclusions.push(snippet(message.content));
      }
      if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
        for (const call of message.toolCalls) {
          toolNotes.push(`${call.name}(${snippet(JSON.stringify(call.args ?? {}), 120)})`);
        }
      }
    } else if (message.role === 'tool') {
      toolNotes.push(`tool result: ${snippet(message.content, 160)}`);
    }
  }

  const lines: string[] = ['[上下文摘要（确定性折叠）]'];
  if (previousSummaries.length > 0) {
    lines.push('既有摘要：');
    for (const summary of previousSummaries) {
      lines.push(summary);
    }
  }
  if (goals.length > 0) {
    lines.push('目标与用户请求：');
    for (const goal of goals.slice(-SECTION_LIMIT)) {
      lines.push(`- ${goal}`);
    }
  }
  if (conclusions.length > 0) {
    lines.push('已完成与结论：');
    for (const item of conclusions.slice(-SECTION_LIMIT)) {
      lines.push(`- ${item}`);
    }
  }
  if (toolNotes.length > 0) {
    lines.push('工具与文件：');
    for (const note of toolNotes.slice(-SECTION_LIMIT)) {
      lines.push(`- ${note}`);
    }
  }
  if (lines.length === 1) {
    lines.push('- （无可归档内容）');
  }
  return lines.join('\n');
}

/** System prompt for LLM archive summaries (Design §8.2 step 1). */
export const ARCHIVE_SUMMARY_SYSTEM_PROMPT = `你是上下文压缩归档摘要器。请把给定的会话片段压缩成一份简洁、可操作的归档摘要，供后续对话继续使用。
必须覆盖以下小节（没有内容的小节写“无”）：
- 目标：用户目标与当前任务
- 约束：必须遵守的约束与用户偏好
- 决策：已经做出的关键决策
- 已完成：已完成的工作与结论
- 未决：尚未解决的问题
- 失败与原因：失败过的尝试及原因
- 文件路径：涉及的重要文件路径
- 记忆 id：引用到的记忆 id
只输出摘要正文，不要输出工具调用或额外说明。摘要应尽量控制在约 {{MAX_TOKENS}} tokens 以内，保留关键细节，不要编造未出现的信息。`;

const ARCHIVE_MESSAGE_CHAR_LIMIT = 4000;

function renderArchiveTranscript(input: {
  messages: readonly MessageRecord[];
  previousSummary?: string;
}): string {
  const parts: string[] = [];
  if (input.previousSummary !== undefined && input.previousSummary.trim() !== '') {
    parts.push('既有摘要：', input.previousSummary.trim(), '');
  }
  parts.push('待归档会话片段：');
  for (const message of input.messages) {
    if (message.kind === 'internal_summary') {
      continue;
    }
    if (
      message.kind === 'internal_status' ||
      message.kind === 'internal_environment' ||
      message.kind === 'internal_memory'
    ) {
      continue;
    }
    const roleLabel =
      message.role === 'user' ? '用户' : message.role === 'assistant' ? '助手' : '工具';
    let body = message.content.trim();
    if (body.length > ARCHIVE_MESSAGE_CHAR_LIMIT) {
      body = `${body.slice(0, ARCHIVE_MESSAGE_CHAR_LIMIT)}…[truncated]`;
    }
    if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
      body += `\n[toolCalls: ${JSON.stringify(message.toolCalls)}]`;
    }
    if (message.toolCallId !== undefined) {
      body += `\n[toolCallId: ${message.toolCallId}]`;
    }
    parts.push(`[${roleLabel}] ${body}`);
  }
  if (input.messages.length === 0) {
    parts.push('（无消息）');
  }
  return parts.join('\n');
}

/** Model instance or per-session resolver invoked on every compaction (so model switches apply). */
export type LlmSummarizerModelResolver =
  | ChatModelPort
  | ((input: { sessionId: string }) => ChatModelPort | undefined | Promise<ChatModelPort | undefined>);

export interface LlmSummarizerOptions {
  model: LlmSummarizerModelResolver;
  /** Abort a single archive-summary call after this many milliseconds (default 60000). */
  timeoutMs?: number;
}

const DEFAULT_SUMMARY_TIMEOUT_MS = 60_000;

function createSummaryAbortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

/**
 * Creates a ChatModelPort-backed archive summarizer (Design §8.2): one
 * tool-less model call with a structured archive prompt, abortable by timeout
 * or the caller's signal. Errors propagate to `generateSummary`, which falls
 * back to the deterministic fold (never silently).
 */
export function createLlmSummarizer(options: LlmSummarizerOptions): ContextSummarizer {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS;
  return {
    async summarize(input) {
      if (input.signal?.aborted) {
        throw createSummaryAbortError('摘要生成已取消');
      }
      const model =
        typeof options.model === 'function'
          ? await options.model({ sessionId: input.sessionId })
          : options.model;
      if (model === undefined) {
        throw new Error('未配置可用的摘要模型');
      }
      const systemPrompt = ARCHIVE_SUMMARY_SYSTEM_PROMPT.replace(
        '{{MAX_TOKENS}}',
        String(input.maxTokens),
      );
      const transcript = renderArchiveTranscript({
        messages: input.messages,
        ...(input.previousSummary !== undefined ? { previousSummary: input.previousSummary } : {}),
      });
      const messages: ChatMessage[] = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: transcript },
      ];
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as unknown as { unref: () => void }).unref();
      }
      const onExternalAbort = (): void => controller.abort();
      if (input.signal !== undefined) {
        if (input.signal.aborted) {
          controller.abort();
        } else {
          input.signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }
      try {
        // No tools are supplied: the summarizer is a single plain completion call.
        const response = await model.invoke(messages, { signal: controller.signal });
        if (timedOut) {
          throw createSummaryAbortError('摘要生成超时');
        }
        if (input.signal?.aborted) {
          throw createSummaryAbortError('摘要生成已取消');
        }
        // Blank output is returned as-is so `generateSummary` records the
        // `empty_output` fallback reason instead of a generic error.
        return typeof response.content === 'string' ? response.content.trim() : '';
      } finally {
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

/**
 * Generates the archive summary with the injected LLM summarizer when
 * available, falling back to deterministic folding on failure/blank output.
 * Output is always truncated to `maxTokens` with a truncation marker.
 */
export async function generateSummary(input: {
  sessionId: string;
  messages: readonly MessageRecord[];
  previousSummary?: string;
  maxTokens: number;
  summarizer?: ContextSummarizer;
  signal?: AbortSignal;
}): Promise<SummaryGenerationResult> {
  let text: string | undefined;
  let usedFallback = false;
  let fallbackReason: SummaryFallbackReason | undefined;
  if (input.summarizer !== undefined) {
    try {
      const generated = await input.summarizer.summarize({
        sessionId: input.sessionId,
        messages: input.messages,
        ...(input.previousSummary !== undefined ? { previousSummary: input.previousSummary } : {}),
        maxTokens: input.maxTokens,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      if (typeof generated === 'string' && generated.trim() !== '') {
        text = generated;
      } else {
        fallbackReason = 'empty_output';
      }
    } catch {
      fallbackReason = 'summarizer_error';
    }
  } else {
    fallbackReason = 'no_summarizer';
  }
  if (text === undefined) {
    usedFallback = true;
    text = deterministicFoldSummary(input.messages);
    fallbackReason = fallbackReason ?? 'no_summarizer';
  }
  const truncated = truncateToTokenLimit(text, input.maxTokens);
  return {
    text: truncated.text,
    tokens: estimateTokens(truncated.text),
    truncated: truncated.truncated,
    usedFallback,
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
  };
}
