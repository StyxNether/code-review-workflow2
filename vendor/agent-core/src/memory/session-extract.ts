import type { MemoryCandidate } from '@cra2/protocol';
import type { ChatMessage, ChatModelPort } from '../llm/model.js';
import { maskSecrets } from '../permissions/redact.js';
import type { SessionRecord, MessageRecord } from '../session/types.js';
import { withAbortTimeout } from '../util/abort.js';
import type { MemoryService } from './service.js';

/** System prompt for session-archive memory extraction (Design §9.3). */
export const SESSION_MEMORY_EXTRACTION_SYSTEM_PROMPT = `你是会话记忆提取器。请从给定的会话片段中提炼值得长期保留的候选记忆（项目约定、架构事实、常用命令、已知坑、历史决策、用户长期偏好与纠正反馈）。
只输出 JSON 数组；没有值得长期保留的内容时输出 []。每个元素必须是对象，字段如下：
{"kind":"semantic"|"episodic"|"procedural","scope":"project"|"user","key":"可选主题键","content":"一条独立、可复用的记忆（不超过 1000 字）","evidence":["来源证据（必填，至少一条，引用会话中的实际内容）"],"importance":0到1,"ttl":可选的正整数秒}
规则：
- 不要记录闲聊、一次性信息、完整代码、密钥/令牌/密码（含 sk- 等凭证）或未验证的推测；
- evidence 必须引用会话中真实出现的内容（例如用户原话、消息/文件路径、命令输出）；
- 仅当有值得长期保留的内容时才输出条目，宁可少而准。`;

const DEFAULT_EXTRACTION_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_MESSAGES = 20;
const DEFAULT_MAX_CHARS = 6000;
const MESSAGE_CHAR_LIMIT = 800;
const SUMMARY_CHAR_LIMIT = 2000;

export type SessionMemorySkipReason =
  | 'disabled'
  | 'already_extracted'
  | 'in_flight'
  | 'no_messages';

export interface SessionMemoryExtractionReport {
  status: 'extracted' | 'skipped' | 'failed';
  reason?: SessionMemorySkipReason;
  candidates: number;
  committed: number;
  rejected: number;
  error?: string;
}

/** Port invoked by SessionService when a session is archived. */
export interface SessionMemoryExtractorPort {
  extractFromSession(session: SessionRecord): Promise<SessionMemoryExtractionReport>;
}

export interface SessionMemoryExtractorOptions {
  sessions: {
    getSession(id: string): SessionRecord | undefined;
    listMessages(sessionId: string): MessageRecord[];
    updateSession(
      id: string,
      patch: { memoryExtractedAt?: string | null },
    ): Promise<SessionRecord | undefined>;
  };
  memory: MemoryService;
  /** Chat model or per-session resolver (current session model). */
  llm: ChatModelPort | ((session: SessionRecord) => ChatModelPort);
  /** Returns false when `settings.memory.enabled` is off (no model call). */
  enabled?: () => boolean;
  timeoutMs?: number;
  maxMessages?: number;
  maxChars?: number;
  /** Observable diagnostic sink for failures and rejected candidates. */
  onDiagnostic?: (info: { sessionId: string; message: string; cause?: unknown }) => void;
  clock?: () => Date;
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function isVisibleMessage(message: MessageRecord): boolean {
  if (message.internal) {
    return false;
  }
  return message.kind === 'user' || message.kind === 'assistant' || message.kind === 'tool';
}

/** Renders a controlled, truncated transcript of the session for extraction. */
export function renderSessionMemoryTranscript(input: {
  session: SessionRecord;
  messages: readonly MessageRecord[];
  maxMessages: number;
  maxChars: number;
}): string {
  const lines: string[] = [`会话标题：${input.session.title || '（未命名）'}`];
  const summary = [...input.messages].reverse().find((message) => message.kind === 'internal_summary');
  if (summary !== undefined && summary.content.trim() !== '') {
    lines.push(`会话摘要：${truncate(summary.content.trim(), SUMMARY_CHAR_LIMIT)}`);
  }
  const visible = input.messages.filter(isVisibleMessage).slice(-input.maxMessages);
  lines.push('最近消息：');
  let used = 0;
  let appended = 0;
  for (const message of visible) {
    const role = message.role === 'user' ? '用户' : message.role === 'assistant' ? '助手' : '工具';
    let body = message.content.replace(/\s+/g, ' ').trim();
    if (body.length > MESSAGE_CHAR_LIMIT) {
      body = `${body.slice(0, MESSAGE_CHAR_LIMIT)}…`;
    }
    if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
      body += ` [toolCalls: ${JSON.stringify(message.toolCalls).slice(0, 300)}]`;
    }
    const line = `[${role}] ${body}`;
    if (used + line.length > input.maxChars && appended > 0) {
      lines.push('…（更多较早消息已截断）');
      break;
    }
    lines.push(line);
    used += line.length;
    appended += 1;
  }
  if (appended === 0) {
    lines.push('（无可见消息）');
  }
  return lines.join('\n');
}

/** Parses the model output into an array of raw candidates (validated later by MemoryService). */
export function parseSessionMemoryExtractionOutput(text: string): unknown[] {
  let payload = text.trim();
  if (payload.startsWith('```')) {
    payload = payload
      .replace(/^```[a-zA-Z0-9_-]*\s*/, '')
      .replace(/```\s*$/, '')
      .trim();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload) as unknown;
  } catch {
    throw new Error('记忆提取输出不是合法 JSON');
  }
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    Array.isArray((parsed as { candidates?: unknown }).candidates)
  ) {
    return (parsed as { candidates: unknown[] }).candidates;
  }
  throw new Error('记忆提取输出必须是 JSON 数组');
}

/**
 * Creates the archive-time memory extractor (Design §9.3): one structured,
 * tool-less call using the session's current model; candidates go through
 * MemoryService.commitSessionSummary (evidence required, secret rejection,
 * PII masking, dedupe/supersede). Failures are reported via onDiagnostic and
 * never propagate to the archive operation.
 */
export function createSessionMemoryExtractor(
  options: SessionMemoryExtractorOptions,
): SessionMemoryExtractorPort {
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXTRACTION_TIMEOUT_MS;
  const maxMessages = options.maxMessages ?? DEFAULT_MAX_MESSAGES;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const clock = options.clock ?? (() => new Date());
  const inFlight = new Set<string>();

  function report(
    sessionId: string,
    message: string,
    cause?: unknown,
  ): string {
    const masked = maskSecrets(message);
    options.onDiagnostic?.({
      sessionId,
      message: masked,
      ...(cause !== undefined ? { cause } : {}),
    });
    return masked;
  }

  return {
    async extractFromSession(session) {
      const sessionId = session.id;
      if (options.enabled !== undefined && !options.enabled()) {
        return {
          status: 'skipped',
          reason: 'disabled',
          candidates: 0,
          committed: 0,
          rejected: 0,
        };
      }
      const fresh = options.sessions.getSession(sessionId) ?? session;
      if (fresh.memoryExtractedAt !== undefined) {
        return {
          status: 'skipped',
          reason: 'already_extracted',
          candidates: 0,
          committed: 0,
          rejected: 0,
        };
      }
      if (inFlight.has(sessionId)) {
        return {
          status: 'skipped',
          reason: 'in_flight',
          candidates: 0,
          committed: 0,
          rejected: 0,
        };
      }
      inFlight.add(sessionId);
      try {
        const messages = options.sessions.listMessages(sessionId);
        if (!messages.some(isVisibleMessage)) {
          return {
            status: 'skipped',
            reason: 'no_messages',
            candidates: 0,
            committed: 0,
            rejected: 0,
          };
        }
        const model =
          typeof options.llm === 'function' ? options.llm(fresh) : options.llm;
        const transcript = renderSessionMemoryTranscript({
          session: fresh,
          messages,
          maxMessages,
          maxChars,
        });
        const chatMessages: ChatMessage[] = [
          { role: 'system', content: SESSION_MEMORY_EXTRACTION_SYSTEM_PROMPT },
          { role: 'user', content: transcript },
        ];
        let content: string;
        try {
          // Hard timeout rejects even if the model port ignores the abort signal.
          const response = await withAbortTimeout(
            (signal) => model.invoke(chatMessages, { signal }),
            {
              timeoutMs,
              timeoutMessage: `会话记忆提取模型调用超时（${String(timeoutMs)}ms）`,
            },
          );
          content = typeof response.content === 'string' ? response.content : '';
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const errorText = report(
            sessionId,
            detail.includes('超时') ? detail : `会话记忆提取模型调用失败：${detail}`,
            error,
          );
          return {
            status: 'failed',
            candidates: 0,
            committed: 0,
            rejected: 0,
            error: errorText,
          };
        }

        let rawCandidates: unknown[];
        try {
          rawCandidates = parseSessionMemoryExtractionOutput(content);
        } catch (error) {
          const errorText = report(
            sessionId,
            error instanceof Error ? error.message : String(error),
            error,
          );
          return {
            status: 'failed',
            candidates: 0,
            committed: 0,
            rejected: 0,
            error: errorText,
          };
        }

        let committed = 0;
        let rejected = 0;
        const rejectionReasons: string[] = [];
        for (const candidate of rawCandidates) {
          try {
            const results = await options.memory.commitSessionSummary(
              [candidate as MemoryCandidate],
              {
                ...(fresh.workspaceId !== undefined ? { projectId: fresh.workspaceId } : {}),
                sessionId,
                actor: 'assistant',
              },
            );
            committed += results.length;
          } catch (error) {
            rejected += 1;
            rejectionReasons.push(error instanceof Error ? error.message : String(error));
          }
        }
        if (rejectionReasons.length > 0) {
          report(
            sessionId,
            `会话记忆候选中 ${String(rejected)}/${String(rawCandidates.length)} 条被拒绝：${rejectionReasons.join('；')}`,
          );
        }
        await options.sessions.updateSession(sessionId, {
          memoryExtractedAt: clock().toISOString(),
        });
        return {
          status: 'extracted',
          candidates: rawCandidates.length,
          committed,
          rejected,
          ...(rejectionReasons.length > 0
            ? { error: maskSecrets(rejectionReasons.join('；')) }
            : {}),
        };
      } catch (error) {
        const errorText = report(
          sessionId,
          `会话记忆提取失败：${error instanceof Error ? error.message : String(error)}`,
          error,
        );
        return {
          status: 'failed',
          candidates: 0,
          committed: 0,
          rejected: 0,
          error: errorText,
        };
      } finally {
        inFlight.delete(sessionId);
      }
    },
  };
}
