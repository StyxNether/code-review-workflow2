import type { ReviewStore } from '../review/store.js';
import type { SessionExportData } from './types.js';
import type { SessionStore } from './store.js';

/** Builds the export payload from persisted session data (no regeneration). */
export function buildSessionExportData(
  sessions: SessionStore,
  sessionId: string,
  clock: () => Date = () => new Date(),
  reviews?: ReviewStore,
): SessionExportData {
  const session = sessions.getSession(sessionId);
  if (session === undefined) {
    throw new Error(`会话不存在：${sessionId}`);
  }
  const events = sessions.listEvents(sessionId);
  const toolStarted = new Map<string, string>();
  const toolSummary: SessionExportData['toolSummary'] = [];
  for (const event of events) {
    if (event.type === 'tool.started') {
      const data = event.data as { toolCallId?: string; tool?: string };
      if (typeof data.toolCallId === 'string' && typeof data.tool === 'string') {
        toolStarted.set(data.toolCallId, data.tool);
      }
    } else if (event.type === 'tool.completed') {
      const data = event.data as {
        toolCallId?: string;
        ok?: boolean;
        durationMs?: number;
      };
      if (typeof data.toolCallId === 'string') {
        toolSummary.push({
          toolCallId: data.toolCallId,
          tool: toolStarted.get(data.toolCallId) ?? 'unknown',
          ok: data.ok === true,
          durationMs: typeof data.durationMs === 'number' ? data.durationMs : 0,
        });
      }
    }
  }
  const findings: SessionExportData['findings'] =
    reviews === undefined
      ? []
      : reviews.list({ sessionId }).flatMap((review) =>
          review.result.files.flatMap((file) =>
            file.findings.map((finding) => ({
              ...finding,
              file: file.file,
              reviewId: review.id,
              runId: review.runId,
            })),
          ),
        );
  return {
    version: 1,
    exportedAt: clock().toISOString(),
    session,
    turns: sessions.listTurns(sessionId),
    messages: sessions.listMessages(sessionId),
    events,
    runs: sessions.listRuns(sessionId),
    usage: sessions.summarizeUsage({ sessionId }),
    findings,
    toolSummary,
    contextSnapshots: sessions.listSnapshots(sessionId),
  };
}

function fence(text: string): string {
  return '```text\n' + text.replace(/```/g, '`\u200b``') + '\n```';
}

/** Renders session export data as Markdown. */
export function renderSessionMarkdown(data: SessionExportData): string {
  const { session, usage } = data;
  const lines: string[] = [];
  lines.push(`# ${session.title.trim() === '' ? session.id : session.title}`);
  lines.push('');
  lines.push(`- session_id: ${session.id}`);
  if (session.workspaceId !== undefined) lines.push(`- workspace_id: ${session.workspaceId}`);
  lines.push(`- model: ${session.modelRef}`);
  lines.push(`- permission_mode: ${session.permissionMode}`);
  lines.push(`- status: ${session.status}${session.archived ? ' (archived)' : ''}`);
  lines.push(`- created_at: ${session.createdAt}`);
  lines.push(`- updated_at: ${session.updatedAt}`);
  lines.push(`- context_epoch: ${String(session.contextEpoch)}`);
  if (session.staticPrefixFingerprint !== undefined) {
    lines.push(`- static_prefix_fingerprint: ${session.staticPrefixFingerprint}`);
  }
  lines.push(`- exported_at: ${data.exportedAt}`);
  lines.push('');
  lines.push('## 用量');
  lines.push('');
  lines.push(`- calls: ${String(usage.calls)}`);
  lines.push(`- input_tokens: ${String(usage.inputTokens)}`);
  lines.push(`- output_tokens: ${String(usage.outputTokens)}`);
  if (usage.cachedTokens !== undefined) lines.push(`- cached_tokens: ${String(usage.cachedTokens)}`);
  if (usage.cacheHitRate !== undefined) {
    lines.push(`- cache_hit_rate: ${usage.cacheHitRate.toFixed(4)}`);
  }
  if (usage.byModel !== undefined) {
    for (const [model, summary] of Object.entries(usage.byModel)) {
      lines.push(
        `- model ${model}: calls=${String(summary.calls)}, input=${String(summary.inputTokens)}, output=${String(summary.outputTokens)}${
          summary.cachedTokens !== undefined ? `, cached=${String(summary.cachedTokens)}` : ''
        }`,
      );
    }
  }
  lines.push('');

  if (data.contextSnapshots.length > 0) {
    lines.push('## 上下文压缩');
    lines.push('');
    for (const snapshot of data.contextSnapshots) {
      lines.push(
        `- epoch ${String(snapshot.epoch)}: covers_seq ${String(snapshot.coversSeqStart)}–${String(snapshot.coversSeqEnd)}, tokens ${String(snapshot.tokensBefore)} → ${String(snapshot.tokensAfter)}, summary_tokens ${String(snapshot.summaryTokens)}`,
      );
    }
    lines.push('');
  }

  lines.push('## 对话');
  lines.push('');
  for (const message of data.messages) {
    const turn = message.turnId !== undefined ? `, turn=${message.turnId}` : '';
    lines.push(
      `### #${String(message.seq)} ${message.role}${message.internal ? ` (${message.kind})` : ''}${turn}, epoch=${String(message.epoch)}`,
    );
    lines.push('');
    lines.push(fence(message.content));
    if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
      lines.push('');
      lines.push(`tool_calls: ${JSON.stringify(message.toolCalls)}`);
    }
    if (message.toolCallId !== undefined) {
      lines.push('');
      lines.push(`tool_call_id: ${message.toolCallId}`);
    }
    lines.push('');
  }

  if (data.findings.length > 0) {
    lines.push('## 审查发现');
    lines.push('');
    const oneLine = (value: string): string => value.replace(/\r?\n/g, ' ');
    for (const finding of data.findings) {
      lines.push(
        `- [${finding.severity ?? '?'}] ${finding.file ?? '?'} @ ${finding.location ?? '?'}: ${oneLine(finding.issue ?? '')}${
          finding.suggestion !== undefined && finding.suggestion !== ''
            ? ` — ${oneLine(finding.suggestion)}`
            : ''
        }`,
      );
    }
    lines.push('');
  }

  lines.push('## 工具摘要');
  lines.push('');
  if (data.toolSummary.length === 0) {
    lines.push('- （无）');
  } else {
    for (const tool of data.toolSummary) {
      lines.push(
        `- ${tool.tool} (${tool.toolCallId}): ${tool.ok ? 'ok' : 'failed'}, ${String(tool.durationMs)}ms`,
      );
    }
  }
  lines.push('');

  lines.push('## 事件');
  lines.push('');
  if (data.events.length === 0) {
    lines.push('- （无）');
  } else {
    for (const event of data.events) {
      lines.push(
        `- #${String(event.seq)} ${event.type}${event.runId !== undefined ? ` (run=${event.runId})` : ''}: ${JSON.stringify(event.data)}`,
      );
    }
  }
  lines.push('');

  if (data.turns.length > 0) {
    lines.push('## Turns');
    lines.push('');
    for (const turn of data.turns) {
      lines.push(
        `- ${turn.id}: status=${turn.status}${turn.runId !== undefined ? `, run=${turn.runId}` : ''}${turn.finishedAt !== undefined ? `, finished=${turn.finishedAt}` : ''}`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}
