import type { PlanItem, RunError, RunKind } from '@cra2/protocol';
import { renderMemoryContext } from '../context/render.js';
import type { RunRecord, TurnRecord } from '../session/types.js';
import { createBuiltinTools } from '../tools/builtin.js';
import { createMessage, isAbortError } from '../util/abort.js';
import type { ApprovalHandler, TaskRunInput } from './contracts.js';
import { AgentError } from './errors.js';
import type { SessionAgentContext } from './session-agent-context.js';
import {
  appendRunStatus,
  backfillMissingToolMessages,
  backfillSessionDanglingToolMessages,
  buildTaskHooks,
  cancelPendingRunApprovals,
  createRunState,
} from './session-agent-run.js';
import {
  errorToRunError,
  extractInjectedMemoryIds,
  recordToRuntimeMessage,
} from './session-agent-support.js';
import {
  DEFAULT_CHAT_SYSTEM_PROMPT,
  type ActiveRun,
  type SendMessageInput,
  type SessionRunResult,
} from './session-agent-types.js';
import { createTaskRuntime } from './task-runtime.js';

const MAX_ROUNDS_LIMIT = 50;
const DEFAULT_MAX_ROUNDS = 10;

/** Builds the `sendMessage` handler bound to one agent's shared context. */
export function createSendMessage(
  ctx: SessionAgentContext,
): (input: SendMessageInput) => Promise<SessionRunResult> {
  const { storage, sessions, options, sessionId, context, permission, workspace, dataDir, clock, tracker } = ctx;

  return async function sendMessage(input: SendMessageInput): Promise<SessionRunResult> {
    if (input.text.trim() === '') {
      throw new AgentError('消息内容不能为空', 'invalid_input');
    }
    if (ctx.active !== undefined || sessions.findRunningRun(sessionId) !== undefined) {
      throw new AgentError('会话已有活动运行，不能并发发送消息', 'run_active');
    }
    const session = ctx.requireSession();
    const runKind: RunKind = input.runKind ?? options.runKind ?? 'chat';
    const explicitPrompt = input.systemPrompt ?? options.systemPrompt;
    const hasExplicitPrefix =
      input.tools !== undefined ||
      options.tools !== undefined ||
      input.systemPrompt !== undefined ||
      options.systemPrompt !== undefined;
    // Review sessions persist a restricted tool set and review prompt; switching
    // them to default chat tools would violate the fixed static-prefix invariant
    // and fail every turn silently. Reject the misuse before creating a run.
    if (
      !hasExplicitPrefix &&
      runKind !== 'review' &&
      (storage.reviews.list({ sessionId }).length > 0 ||
        storage.sessions.listRuns(sessionId).some((run) => run.kind === 'review'))
    ) {
      throw new AgentError(
        '该会话是代码审查会话（只读），不能在聊天中继续发送消息；请从审查页创建普通修复会话。',
        'review_session_read_only',
      );
    }
    const llm = ctx.resolveLlm(session, input.model);
    const permissionMode = input.permissionMode ?? session.permissionMode;
    const toolList = ctx.sortedTools(input.tools ?? options.tools ?? createBuiltinTools());
    const systemPrompt = explicitPrompt ?? session.systemPrompt ?? DEFAULT_CHAT_SYSTEM_PROMPT;
    const maxRounds = Math.min(
      MAX_ROUNDS_LIMIT,
      Math.max(1, Math.floor(input.maxRounds ?? options.maxRounds ?? DEFAULT_MAX_ROUNDS)),
    );

    const runController = new AbortController();
    const activeRun: ActiveRun = { runId: '', turnId: '', controller: runController };
    ctx.active = activeRun;
    const onCallerAbort = (): void => {
      activeRun.cancelReason = '调用方取消';
      runController.abort();
    };
    if (input.signal !== undefined) {
      if (input.signal.aborted) {
        onCallerAbort();
      } else {
        input.signal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }

    let run: RunRecord | undefined;
    let turn: TurnRecord | undefined;
    try {
      await storage.database.writeTransaction(async () => {
        if (input.clientMessageId !== undefined) {
          const existing = sessions.getTurnByClientMessageId(sessionId, input.clientMessageId);
          if (existing !== undefined) {
            throw new AgentError(`clientMessageId 已存在：${input.clientMessageId}`, 'invalid_input');
          }
        }
        const createdRun = await sessions.createRun({
          sessionId,
          kind: runKind,
          model: llm.model || session.modelRef,
          permissionMode,
        });
        run = createdRun;
        activeRun.runId = createdRun.id;
        const createdTurn = await sessions.createTurn({
          sessionId,
          runId: createdRun.id,
          status: 'running',
          ...(input.clientMessageId !== undefined ? { clientMessageId: input.clientMessageId } : {}),
        });
        turn = createdTurn;
        activeRun.turnId = createdTurn.id;
      });
    } catch (error) {
      ctx.active = undefined;
      input.signal?.removeEventListener('abort', onCallerAbort);
      throw error;
    }
    if (run === undefined || turn === undefined) {
      ctx.active = undefined;
      throw new AgentError('运行初始化失败', 'not_initialized');
    }

    const runId = run.id;
    const runModel = run.model;
    const turnId = turn.id;
    const priorPlanEvent = [...sessions.listEvents(sessionId)]
      .reverse()
      .find((event) => event.type === 'plan.updated');
    const priorPlanItems =
      priorPlanEvent !== undefined &&
      typeof priorPlanEvent.data === 'object' &&
      priorPlanEvent.data !== null &&
      Array.isArray((priorPlanEvent.data as { items?: unknown }).items)
        ? (priorPlanEvent.data as { items: PlanItem[] }).items
        : [];
    const state = createRunState({
      ctx,
      runId,
      runModel,
      turnId,
      runController,
      maxRounds,
      planItems: priorPlanItems.map((item) => ({ ...item })),
    });
    const unsubscribeContextEvents =
      options.eventSink === undefined
        ? undefined
        : context.addEventSink((event) => {
            if (event.sessionId === sessionId) {
              options.eventSink?.({ kind: 'durable', ...ctx.toEnvelope(event) });
            }
          });

    try {
      await backfillSessionDanglingToolMessages(ctx, '上次运行未完成');
      await ctx.ensureSessionStartInjections(toolList);
      const userMessage = await sessions.appendMessage({
        sessionId,
        role: 'user',
        kind: 'user',
        content: input.text,
        turnId,
        epoch: ctx.requireSession().contextEpoch,
      });
      turn = (await sessions.updateTurn(turnId, { userMessageId: userMessage.id })) ?? turn;
      await ctx.appendDurable(
        {
          type: 'run.started',
          data: { runId, kind: runKind, model: run.model, permissionMode },
        },
        runId,
      );
      await ctx.appendDurable(
        {
          type: 'turn.started',
          data: { turnId, userMessageId: userMessage.id, userMessageSeq: userMessage.seq },
        },
        runId,
      );
      await sessions.updateSession(sessionId, { status: 'running' });

      if (options.memory !== undefined) {
        const logical = context.loadLogicalHistory(sessionId);
        const recalled = await options.memory.recall(input.text, {
          ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
        });
        const seen = extractInjectedMemoryIds(logical);
        const freshInjections = recalled.injections.filter((injection) => !seen.has(injection.id));
        if (freshInjections.length > 0) {
          await context.appendInjected(sessionId, {
            kind: 'internal_memory',
            content: renderMemoryContext(freshInjections, {
              ...(recalled.omitted > 0 ? { omitted: recalled.omitted } : {}),
            }),
            turnId,
            coversSeq: { from: userMessage.seq, to: userMessage.seq },
          });
        }
      }
      await appendRunStatus(state, { round: 1 });

      const approvalHandlerForRun: ApprovalHandler = async (approvalContext) => {
        if (options.approvalHandler !== undefined) {
          return options.approvalHandler(approvalContext);
        }
        const waiter =
          ctx.approvalWaiters.get(approvalContext.approval.id) ??
          ctx.ensureApprovalWaiter(approvalContext.approval.id, runController.signal);
        return waiter.decisionPromise;
      };
      const hooks = buildTaskHooks(state, { systemPrompt, toolList });

      const runtime = createTaskRuntime({
        llm,
        tools: toolList,
        permission,
        memory: options.memory,
        workspace,
        dataDir,
        ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.timeoutSources !== undefined ? { timeoutSources: options.timeoutSources } : {}),
        snapshots: storage.snapshots,
        patchJournals: storage.patchJournals,
        tracker,
        headless: options.headless ?? false,
        maxRounds,
      });

      const runInput: TaskRunInput = {
        systemPrompt,
        tools: toolList,
        history: [],
        task: input.text,
        approvals: approvalHandlerForRun,
        budget: {
          maxRounds,
          ...(input.maxTotalTokens !== undefined
            ? { maxTotalTokens: input.maxTotalTokens }
            : options.maxTotalTokens !== undefined
              ? { maxTotalTokens: options.maxTotalTokens }
              : {}),
          ...(input.timeoutMs !== undefined
            ? { timeoutMs: input.timeoutMs }
            : options.timeoutMs !== undefined
              ? { timeoutMs: options.timeoutMs }
              : {}),
        },
        signal: runController.signal,
        eventSink: () => undefined,
        hooks,
        sessionId,
        runId,
        turnId,
        permissionMode,
        headless: options.headless ?? false,
      };

      const execution = runtime.runTask(runInput);
      const taskResult = await execution;
      state.runTerminal = true;
      const activeCancelReason = activeRun.cancelReason;
      ctx.active = undefined;

      // Ensure history has a tool reply for every assistant tool_call before
      // marking a cancelled/failed run terminal, then cancel pending approvals.
      if (taskResult.finishReason === 'cancelled' || taskResult.finishReason === 'error') {
        const missingReason =
          taskResult.finishReason === 'cancelled'
            ? `运行已取消${activeCancelReason !== undefined ? `（${activeCancelReason}）` : ''}`
            : `运行失败${taskResult.error?.message !== undefined ? `：${taskResult.error.message}` : ''}`;
        await cancelPendingRunApprovals(ctx, runId);
        await backfillMissingToolMessages(state, missingReason);
      }
      for (const [approvalId, waiter] of [...ctx.approvalWaiters.entries()]) {
        waiter.rejectAll(createMessage('AbortError', '运行已结束'));
        ctx.approvalWaiters.delete(approvalId);
      }

      const finishedAt = clock().toISOString();
      const usageSummary = sessions.summarizeUsage({ runId });
      let runStatus: RunRecord['status'];
      let turnStatus: TurnRecord['status'];
      let runError: RunError | undefined;
      let finishReason = taskResult.finishReason;
      const finalText = taskResult.text;
      if (taskResult.finishReason === 'cancelled') {
        finishReason = 'cancelled';
        runStatus = 'cancelled';
        turnStatus = 'cancelled';
        const reason = activeCancelReason ?? taskResult.error?.message ?? '运行已取消';
        await sessions.updateRun(runId, { status: runStatus, finishedAt, usageSummary });
        await sessions.updateTurn(turnId, { status: turnStatus, finishedAt });
        await ctx.appendDurable({ type: 'run.cancelled', data: { runId, reason } }, runId);
      } else if (taskResult.finishReason === 'error') {
        finishReason = 'error';
        runStatus = 'failed';
        turnStatus = 'failed';
        runError = {
          code: taskResult.error?.code ?? 'runtime_error',
          message: taskResult.error?.message ?? '运行时错误',
          ...(taskResult.error?.retryable !== undefined ? { retryable: taskResult.error.retryable } : {}),
        };
        await sessions.updateRun(runId, { status: runStatus, finishedAt, usageSummary, error: runError });
        await sessions.updateTurn(turnId, { status: turnStatus, finishedAt });
        await ctx.appendDurable({ type: 'run.failed', data: { runId, error: runError } }, runId);
      } else {
        runStatus = 'completed';
        turnStatus = 'completed';
        await sessions.updateRun(runId, { status: runStatus, finishedAt, usageSummary });
        await sessions.updateTurn(turnId, { status: turnStatus, finishedAt });
        await ctx.appendDurable(
          { type: 'run.completed', data: { runId, finishReason, usageSummary } },
          runId,
        );
      }
      await sessions.updateSession(sessionId, { status: runStatus === 'failed' ? 'error' : 'idle' });
      const turnMessages = sessions
        .listMessages(sessionId, { turnId })
        .map(recordToRuntimeMessage);
      const updatedRun = sessions.getRun(runId) ?? run;
      const updatedTurn = sessions.getTurn(turnId) ?? turn;
      return {
        run: updatedRun,
        turn: updatedTurn,
        runId,
        turnId,
        finishReason,
        text: finalText,
        usage: usageSummary,
        messages: turnMessages,
        toolEvents: taskResult.toolEvents,
        ...(runError !== undefined ? { error: taskResult.error ?? runError } : {}),
      };
    } catch (caught) {
      state.runTerminal = true;
      const cancelledReason = activeRun.cancelReason;
      ctx.active = undefined;
      const isCancelled =
        runController.signal.aborted || isAbortError(caught) || caught instanceof AgentError && caught.code === 'cancelled';
      for (const [approvalId, waiter] of [...ctx.approvalWaiters.entries()]) {
        waiter.rejectAll(createMessage('AbortError', '运行已结束'));
        ctx.approvalWaiters.delete(approvalId);
      }
      await cancelPendingRunApprovals(ctx, runId);
      await backfillMissingToolMessages(
        state,
        isCancelled
          ? `运行已取消${cancelledReason !== undefined ? `（${cancelledReason}）` : ''}`
          : `运行失败：${errorToRunError(caught).message}`,
      );
      const finishedAt = clock().toISOString();
      const usageSummary = sessions.summarizeUsage({ runId });
      if (isCancelled) {
        await sessions.updateRun(runId, { status: 'cancelled', finishedAt, usageSummary });
        await sessions.updateTurn(turnId, { status: 'cancelled', finishedAt });
        const reason = cancelledReason ?? '运行已取消';
        await ctx.appendDurable(
          { type: 'run.cancelled', data: { runId, reason } },
          runId,
        );
        await sessions.updateSession(sessionId, { status: 'idle' });
        return {
          run: sessions.getRun(runId) ?? run,
          turn: sessions.getTurn(turnId) ?? turn,
          runId,
          turnId,
          finishReason: 'cancelled',
          text: '',
          usage: usageSummary,
          messages: sessions.listMessages(sessionId, { turnId }).map(recordToRuntimeMessage),
          toolEvents: [],
          error: { code: 'cancelled', message: cancelledReason ?? '运行已取消' },
        };
      }
      const runError = errorToRunError(caught);
      await sessions.updateRun(runId, { status: 'failed', finishedAt, usageSummary, error: runError });
      await sessions.updateTurn(turnId, { status: 'failed', finishedAt });
      // Secondary persistence failures must stay observable (diagnostic sink)
      // without replacing the primary runtime error that is rethrown below.
      try {
        await ctx.appendDurable({ type: 'run.failed', data: { runId, error: runError } }, runId);
      } catch (persistError) {
        options.onDiagnostic?.({
          code: 'run_failed_event_persist_failed',
          sessionId,
          runId,
          message: errorToRunError(persistError).message,
          cause: persistError,
        });
      }
      try {
        await sessions.updateSession(sessionId, { status: 'error' });
      } catch (persistError) {
        options.onDiagnostic?.({
          code: 'session_status_persist_failed',
          sessionId,
          runId,
          message: errorToRunError(persistError).message,
          cause: persistError,
        });
      }
      throw caught;
    } finally {
      ctx.active = undefined;
      unsubscribeContextEvents?.();
      input.signal?.removeEventListener('abort', onCallerAbort);
    }
  };
}
