import { isRecord, type PlanItem } from '@cra2/protocol';
import { toolDefinitionFromZod } from '../context/builder.js';
import type { ContextManager } from '../context/manager.js';
import { renderAgentStatus } from '../context/render.js';
import { ApprovalError } from '../permissions/engine.js';
import { maskSecrets } from '../permissions/redact.js';
import { StorageError } from '../storage/errors.js';
import type { ToolDef } from '../tools/types.js';
import type { PreparedModelCall, TaskRuntimeHooks } from './contracts.js';
import type { SessionAgentContext } from './session-agent-context.js';
import { danglingToolErrorContent, findDanglingToolCalls } from './tool-backfill.js';

/** Mutable state for one sendMessage run, shared by hooks and terminal persistence. */
export interface RunState {
  readonly ctx: SessionAgentContext;
  readonly runId: string;
  readonly runModel: string;
  readonly turnId: string;
  readonly runController: AbortController;
  readonly maxRounds: number;
  readonly contentOverrides: Map<string, string>;
  planItems: PlanItem[];
  toolCallCount: number;
  finalizeStatusAppended: boolean;
  assistantEpoch: number;
  runTerminal: boolean;
}

export function createRunState(input: {
  ctx: SessionAgentContext;
  runId: string;
  runModel: string;
  turnId: string;
  runController: AbortController;
  maxRounds: number;
  planItems: PlanItem[];
}): RunState {
  return {
    ...input,
    contentOverrides: new Map<string, string>(),
    toolCallCount: 0,
    finalizeStatusAppended: false,
    assistantEpoch: 0,
    runTerminal: false,
  };
}

/** Appends the persisted status bar message and its `status.updated` event. */
export async function appendRunStatus(
  state: RunState,
  args: { round: number; note?: string; pendingApprovals?: number },
): Promise<void> {
  const { ctx, runId, turnId, maxRounds } = state;
  const latestUsage = ctx.sessions.latestCallUsage(ctx.sessionId);
  const status = {
    cwd: ctx.workspace.root,
    plan: state.planItems,
    toolCallCount: state.toolCallCount,
    round: args.round,
    maxRounds,
    ...(latestUsage !== undefined
      ? { contextTokens: latestUsage.inputTokens + latestUsage.outputTokens }
      : {}),
    maxContextTokens: ctx.context.effectiveMaxContextTokens(ctx.sessionId),
    pendingApprovals:
      args.pendingApprovals ??
      ctx.storage.approvals.list({ status: 'pending', sessionId: ctx.sessionId, runId }).length,
    ...(args.note !== undefined ? { note: args.note } : {}),
  };
  const { message } = await ctx.context.appendInjected(ctx.sessionId, {
    kind: 'internal_status',
    content: renderAgentStatus(status),
    turnId,
  });
  await ctx.appendDurable(
    {
      type: 'status.updated',
      data: { status, messageSeq: message.seq },
    },
    runId,
  );
}

/** Adds synthetic tool replies and events for assistant tool calls left unanswered by an interrupted run. */
export async function backfillMissingToolMessages(state: RunState, reason: string): Promise<void> {
  const { ctx, runId, turnId } = state;
  const messages = ctx.sessions.listMessages(ctx.sessionId, { turnId });
  const events = ctx.sessions.listEvents(ctx.sessionId, { runId });
  const maskedReason = maskSecrets(reason);
  for (const call of findDanglingToolCalls(messages)) {
    const content = danglingToolErrorContent(maskedReason, call.toolName);
    const hasStarted = events.some(
      (event) =>
        event.type === 'tool.started' &&
        isRecord(event.data) &&
        event.data.toolCallId === call.toolCallId,
    );
    const hasCompleted = events.some(
      (event) =>
        event.type === 'tool.completed' &&
        isRecord(event.data) &&
        event.data.toolCallId === call.toolCallId,
    );
    if (!hasStarted) {
      await ctx.appendDurable(
        {
          type: 'tool.started',
          data: {
            toolCallId: call.toolCallId,
            tool: call.toolName,
            argsSummary: '（运行中断，未执行）',
          },
        },
        runId,
      );
    }
    if (!hasCompleted) {
      await ctx.appendDurable(
        {
          type: 'tool.completed',
          data: {
            toolCallId: call.toolCallId,
            ok: false,
            durationMs: 0,
            preview: maskSecrets(content).slice(0, 600),
            error: maskSecrets(content).slice(0, 600),
          },
        },
        runId,
      );
    }
    const synthetic = await ctx.sessions.appendMessage({
      sessionId: ctx.sessionId,
      role: 'tool',
      kind: 'tool',
      content,
      toolCallId: call.toolCallId,
      turnId,
      epoch: ctx.requireSession().contextEpoch,
    });
    await ctx.appendDurable(
      {
        type: 'message.completed',
        data: {
          messageId: synthetic.id,
          role: 'tool',
          turnId,
          content,
        },
      },
      runId,
    );
  }
}

/**
 * Repairs dangling assistant tool_calls across the whole live history before a
 * new run starts, covering anomalies not healed by startup recovery. Undone
 * turns and messages outside the current context epoch are already excluded by
 * `loadLogicalHistory`.
 */
export async function backfillSessionDanglingToolMessages(
  ctx: SessionAgentContext,
  reason: string,
): Promise<void> {
  const dangling = findDanglingToolCalls(ctx.context.loadLogicalHistory(ctx.sessionId));
  if (dangling.length === 0) {
    return;
  }
  const turns = ctx.sessions.listTurns(ctx.sessionId);
  const runIdByTurnId = new Map<string, string>();
  for (const turn of turns) {
    if (turn.runId !== undefined) {
      runIdByTurnId.set(turn.id, turn.runId);
    }
  }
  const events = ctx.sessions.listEvents(ctx.sessionId);
  const maskedReason = maskSecrets(reason);
  const epoch = ctx.requireSession().contextEpoch;
  for (const call of dangling) {
    const content = danglingToolErrorContent(maskedReason, call.toolName);
    const runId = call.turnId !== undefined ? runIdByTurnId.get(call.turnId) : undefined;
    const hasStarted = events.some(
      (event) =>
        event.type === 'tool.started' &&
        isRecord(event.data) &&
        event.data.toolCallId === call.toolCallId,
    );
    const hasCompleted = events.some(
      (event) =>
        event.type === 'tool.completed' &&
        isRecord(event.data) &&
        event.data.toolCallId === call.toolCallId,
    );
    if (!hasStarted) {
      await ctx.appendDurable(
        {
          type: 'tool.started',
          data: {
            toolCallId: call.toolCallId,
            tool: call.toolName,
            argsSummary: '（运行中断，未执行）',
          },
        },
        runId,
      );
    }
    if (!hasCompleted) {
      await ctx.appendDurable(
        {
          type: 'tool.completed',
          data: {
            toolCallId: call.toolCallId,
            ok: false,
            durationMs: 0,
            preview: maskSecrets(content).slice(0, 600),
            error: maskSecrets(content).slice(0, 600),
          },
        },
        runId,
      );
    }
    const synthetic = await ctx.sessions.appendMessage({
      sessionId: ctx.sessionId,
      role: 'tool',
      kind: 'tool',
      content,
      toolCallId: call.toolCallId,
      ...(call.turnId !== undefined ? { turnId: call.turnId } : {}),
      epoch,
    });
    await ctx.appendDurable(
      {
        type: 'message.completed',
        data: {
          messageId: synthetic.id,
          role: 'tool',
          ...(call.turnId !== undefined ? { turnId: call.turnId } : {}),
          content,
        },
      },
      runId,
    );
  }
}

/** Cancels pending approvals for a run and records `approval.resolved` for each. */
export async function cancelPendingRunApprovals(
  ctx: SessionAgentContext,
  targetRunId: string,
): Promise<void> {
  try {
    const cancelled = ctx.permission.cancelPendingApprovals({
      sessionId: ctx.sessionId,
      runId: targetRunId,
    });
    for (const approval of cancelled) {
      await ctx.appendDurable(
        {
          type: 'approval.resolved',
          data: {
            approvalId: approval.id,
            toolCallId: approval.toolCallId,
            status: approval.status,
            ...(approval.decision !== undefined ? { decision: approval.decision } : {}),
          },
        },
        targetRunId,
      );
    }
  } catch (error) {
    if (!(error instanceof ApprovalError) || error.code !== 'store_missing') {
      throw error;
    }
  }
}

/** Builds the TaskRuntime hooks that bind a run to session storage and context state. */
export function buildTaskHooks(
  state: RunState,
  input: { systemPrompt: string; toolList: readonly ToolDef[] },
): TaskRuntimeHooks {
  const { ctx, runId, turnId, runController, maxRounds, runModel } = state;
  const { systemPrompt, toolList } = input;

  return {
    async prepareModelCall(args) {
      const mode = args.isFinalize ? 'max_rounds_finalize' : 'normal';
      const contextTools = toolList.map((tool) => toolDefinitionFromZod(tool));
      const prepareOnce = async (): Promise<PreparedModelCall> => {
        const prepared = await ctx.context.prepareCall(ctx.sessionId, {
          systemPrompt,
          tools: contextTools,
          mode,
          ...(state.contentOverrides.size > 0 ? { contentOverrides: state.contentOverrides } : {}),
        });
        if (prepared.needsCompaction) {
          await compactSafely();
          const next = await ctx.context.prepareCall(ctx.sessionId, {
            systemPrompt,
            tools: contextTools,
            mode,
            ...(state.contentOverrides.size > 0 ? { contentOverrides: state.contentOverrides } : {}),
          });
          return toPreparedModelCall(next);
        }
        return toPreparedModelCall(prepared);
      };

      const compactSafely = async (): Promise<void> => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            await ctx.context.compact(ctx.sessionId, { signal: runController.signal });
            return;
          } catch (error) {
            if (
              attempt === 0 &&
              error instanceof StorageError &&
              (error as { code?: string }).code === 'conflict'
            ) {
              continue;
            }
            throw error;
          }
        }
      };

      const toPreparedModelCall = (
        prepared: Awaited<ReturnType<ContextManager['prepareCall']>>,
      ): PreparedModelCall => {
        state.assistantEpoch = prepared.bundle.epoch;
        return {
          systemPrompt: prepared.bundle.systemPrompt,
          messages: prepared.bundle.messages
            .filter((message) => message.role !== 'system')
            .map((message) => ({
              role: message.role,
              content: message.content,
              ...(message.kind !== undefined ? { kind: message.kind } : {}),
              ...(message.toolCalls !== undefined ? { toolCalls: message.toolCalls } : {}),
              ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
              ...(message.internal !== undefined ? { internal: message.internal } : {}),
              ...(message.epoch !== undefined ? { epoch: message.epoch } : {}),
            })),
          tools: prepared.bundle.tools,
          staticPrefixFingerprint: prepared.bundle.staticPrefixFingerprint,
          requestPrefixFingerprint: prepared.bundle.requestPrefixFingerprint,
          epoch: prepared.bundle.epoch,
          mode,
          raw: prepared,
        };
      };

      if (args.isFinalize && !state.finalizeStatusAppended) {
        state.finalizeStatusAppended = true;
        await appendRunStatus(state, {
          round: maxRounds + 1,
          note: '已达到最大工具轮次，工具已禁用；这是无工具收尾调用，请基于当前信息直接给出最终答复，不要再请求工具。',
        });
        await ctx.context.appendInjected(ctx.sessionId, {
          kind: 'internal_status',
          content:
            '[系统收尾指令] 已达到最大工具轮次，工具已禁用；这是无工具收尾调用，请基于当前信息直接给出最终答复，不要再请求工具。',
          turnId,
        });
      }
      if (ctx.context.needsCompaction(ctx.sessionId)) {
        await compactSafely();
      }
      return prepareOnce();
    },

    async onOverflowRetry() {
      await ctx.context.compactForOverflow(ctx.sessionId, { signal: runController.signal });
    },

    async onModelResponse(responseArgs) {
      if (state.runTerminal) {
        return;
      }
      const epoch = state.assistantEpoch;
      const toolCalls = responseArgs.assistantMessage.toolCalls;
      await ctx.sessions.appendMessage({
        id: responseArgs.messageId,
        sessionId: ctx.sessionId,
        role: 'assistant',
        kind: 'assistant',
        content: responseArgs.assistantMessage.content,
        ...(toolCalls !== undefined && toolCalls.length > 0 ? { toolCalls } : {}),
        turnId,
        epoch,
      });
      await ctx.appendDurable(
        {
          type: 'message.completed',
          data: {
            messageId: responseArgs.messageId,
            role: 'assistant',
            turnId,
            content: responseArgs.assistantMessage.content,
            ...(toolCalls !== undefined && toolCalls.length > 0 ? { toolCalls } : {}),
            ...(responseArgs.isFinalize
              ? { stopReason: 'max_rounds' }
              : responseArgs.response.finishReason !== undefined
                ? { stopReason: responseArgs.response.finishReason }
                : {}),
          },
        },
        runId,
      );
      if (responseArgs.usage !== undefined) {
        const record = await ctx.sessions.recordCallUsage({
          sessionId: ctx.sessionId,
          runId,
          model: runModel,
          usage: responseArgs.usage,
          staticPrefixFingerprint: responseArgs.prepared.staticPrefixFingerprint,
          requestPrefixFingerprint: responseArgs.prepared.requestPrefixFingerprint,
          contextEpoch: responseArgs.prepared.epoch,
          durationMs: responseArgs.durationMs,
          ...(responseArgs.isFinalize
            ? { finishReason: 'max_rounds' }
            : responseArgs.response.finishReason !== undefined
              ? { finishReason: responseArgs.response.finishReason }
              : {}),
          toolCallCount: toolCalls?.length ?? 0,
        });
        await ctx.appendDurable(
          {
            type: 'usage.updated',
            data: {
              runId,
              callIndex: record.callIndex,
              usage: responseArgs.usage,
              sessionTotals: ctx.sessions.summarizeUsage({ sessionId: ctx.sessionId }),
            },
          },
          runId,
        );
      }
    },

    async onToolResult(toolArgs) {
      if (state.runTerminal) {
        return;
      }
      const epoch = ctx.requireSession().contextEpoch;
      await ctx.sessions.appendMessage({
        id: toolArgs.messageId,
        sessionId: ctx.sessionId,
        role: 'tool',
        kind: 'tool',
        content: toolArgs.toolMessage.content,
        toolCallId: toolArgs.toolCallId,
        turnId,
        epoch,
      });
      if (toolArgs.result.content !== toolArgs.toolMessage.content) {
        state.contentOverrides.set(toolArgs.messageId, toolArgs.result.content);
      }
      await ctx.appendDurable(
        {
          type: 'message.completed',
          data: {
            messageId: toolArgs.messageId,
            role: 'tool',
            turnId,
            content: toolArgs.toolMessage.content,
          },
        },
        runId,
      );
      state.toolCallCount = toolArgs.toolCallCount;
      await appendRunStatus(state, {
        round: toolArgs.round,
        pendingApprovals: ctx.storage.approvals.list({ status: 'pending', sessionId: ctx.sessionId, runId }).length,
      });
    },

    async onPlanUpdated(items) {
      state.planItems = items;
    },

    async emitDurable(event) {
      if (state.runTerminal) {
        return;
      }
      await ctx.appendDurable(event, runId, runController.signal);
    },

    emitEphemeral(event) {
      if (state.runTerminal) {
        return;
      }
      ctx.emitEphemeral(event, runId);
    },
  };
}
