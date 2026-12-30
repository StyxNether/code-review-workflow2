import { ApprovalError } from '../permissions/engine.js';
import { createSessionService } from '../session/service.js';
import { AgentError } from './errors.js';
import { createSessionAgentContext } from './session-agent-context.js';
import { createSendMessage } from './session-agent-send.js';
import type {
  SessionAgent,
  SessionAgentOptions,
} from './session-agent-types.js';

export { DEFAULT_CHAT_SYSTEM_PROMPT } from './session-agent-types.js';
export type {
  AgentEvent,
  SendMessageInput,
  SessionAgentDiagnostic,
  SessionAgentDiagnosticCode,
  SessionAgentOptions,
  SessionAgent,
  SessionRunResult,
} from './session-agent-types.js';

/**
 * H1 session-bound agent: wraps TaskRuntime with session storage, context
 * epochs/compaction, environment/pinned/recall/status injections, persisted
 * approvals, durable/ephemeral event bridging, usage recording and undo.
 */
export function createSessionAgent(options: SessionAgentOptions): SessionAgent {
  const ctx = createSessionAgentContext(options);
  const { storage, sessions, clock, sessionId, context, permission } = ctx;

  const agent: SessionAgent = {
    sessionId,

    sendMessage: createSendMessage(ctx),

    cancel(reason) {
      if (ctx.active === undefined) {
        return false;
      }
      ctx.active.cancelReason = reason ?? '用户取消';
      ctx.active.controller.abort();
      return true;
    },

    getActiveRunId() {
      return ctx.active?.runId;
    },

    async resolveApproval(approvalId, input) {
      const waiter = ctx.approvalWaiters.get(approvalId);
      if (waiter !== undefined) {
        if (waiter.claimed) {
          throw new ApprovalError('审批已处理，不能重复决定。', 'conflict');
        }
        const current = storage.approvals.get(approvalId);
        if (current !== undefined && current.status !== 'pending') {
          throw new ApprovalError(`审批已处理（当前状态：${current.status}），不能重复决定。`, 'conflict');
        }
        waiter.claimed = true;
        waiter.decision(input);
        return waiter.completion;
      }
      const existing = storage.approvals.get(approvalId);
      if (existing === undefined) {
        throw new ApprovalError(`审批不存在：${approvalId}`, 'not_found');
      }
      if (existing.sessionId !== sessionId) {
        throw new ApprovalError('审批不属于当前会话', 'conflict');
      }
      const resolved = permission.resolveApproval(approvalId, input, 'user');
      await ctx.appendDurable(
        {
          type: 'approval.resolved',
          data: {
            approvalId: resolved.id,
            toolCallId: resolved.toolCallId,
            status: resolved.status,
            ...(resolved.decision !== undefined ? { decision: resolved.decision } : {}),
          },
        },
        existing.runId,
      );
      return resolved;
    },

    async undoLastTurn(undoOptions = {}) {
      if (ctx.active !== undefined) {
        throw new AgentError('运行进行中，不能撤销上一轮', 'run_active');
      }
      const service = createSessionService({
        database: storage.database,
        sessions,
        snapshots: storage.snapshots,
        context,
        reviews: storage.reviews,
        clock,
      });
      const lastSeqBefore = sessions.listEvents(sessionId).at(-1)?.seq ?? 0;
      const undo = await service.undoLastTurn(sessionId, undoOptions);
      if (options.eventSink !== undefined) {
        for (const event of sessions.listEvents(sessionId, { afterSeq: lastSeqBefore })) {
          options.eventSink({ kind: 'durable', ...ctx.toEnvelope(event) });
        }
      }
      return undo;
    },
  };

  return agent;
}
