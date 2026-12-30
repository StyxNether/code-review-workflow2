import type { Approval, EventEnvelope } from '@cra2/protocol';
import { EphemeralEventSchema } from '@cra2/protocol';
import type { ContextManager } from '../context/manager.js';
import { renderEnvironment, type EnvironmentInput } from '../context/render.js';
import { ReadTracker } from '../files/read-tracker.js';
import type { ChatModelPort } from '../llm/model.js';
import type { PermissionEngine, ResolveApprovalInput } from '../permissions/engine.js';
import { SessionError } from '../session/errors.js';
import type { EventRecord, SessionRecord } from '../session/types.js';
import type { Storage } from '../storage/index.js';
import type { ToolDef } from '../tools/types.js';
import { createMessage } from '../util/abort.js';
import type { Workspace } from '../workspace/workspace.js';
import type { CoreDurableEvent, CoreEphemeralEvent } from './contracts.js';
import type {
  ActiveRun,
  ApprovalWaiter,
  SessionAgentOptions,
} from './session-agent-types.js';

/** Shared per-agent state and helpers used by sendMessage/approvals/undo. */
export interface SessionAgentContext {
  readonly options: SessionAgentOptions;
  readonly storage: Storage;
  readonly sessions: Storage['sessions'];
  readonly clock: () => Date;
  readonly tracker: ReadTracker;
  readonly sessionId: string;
  readonly context: ContextManager;
  readonly permission: PermissionEngine;
  readonly workspace: Workspace;
  readonly dataDir: string;
  active: ActiveRun | undefined;
  readonly approvalWaiters: Map<string, ApprovalWaiter>;
  toEnvelope(event: EventRecord): EventEnvelope;
  requireSession(): SessionRecord;
  ensureApprovalWaiter(approvalId: string, signal?: AbortSignal): ApprovalWaiter;
  appendDurable(event: CoreDurableEvent, runId?: string, signal?: AbortSignal): Promise<EventRecord>;
  emitEphemeral(event: CoreEphemeralEvent, runId: string): void;
  resolveLlm(session: SessionRecord, override?: ChatModelPort): ChatModelPort;
  sortedTools(tools: readonly ToolDef[]): ToolDef<unknown>[];
  ensureSessionStartInjections(toolList: readonly ToolDef<unknown>[]): Promise<void>;
}

export function createSessionAgentContext(options: SessionAgentOptions): SessionAgentContext {
  const { storage, context, permission, workspace, dataDir, sessionId } = options;
  const { sessions } = storage;
  const clock = options.clock ?? storage.database.clock;
  const tracker = options.tracker ?? new ReadTracker(clock);
  const approvalWaiters = new Map<string, ApprovalWaiter>();

  function toEnvelope(event: EventRecord): EventEnvelope {
    return {
      seq: event.seq,
      ts: event.ts,
      sessionId: event.sessionId,
      ...(event.runId !== undefined ? { runId: event.runId } : {}),
      type: event.type,
      data: event.data,
    };
  }

  function requireSession(): SessionRecord {
    const session = sessions.getSession(sessionId);
    if (session === undefined) {
      throw new SessionError(`会话不存在：${sessionId}`, 'not_found');
    }
    return session;
  }

  function ensureApprovalWaiter(approvalId: string, signal?: AbortSignal): ApprovalWaiter {
    const existing = approvalWaiters.get(approvalId);
    if (existing !== undefined) {
      return existing;
    }
    let resolveDecision!: (input: ResolveApprovalInput) => void;
    let rejectDecision!: (error: Error) => void;
    const decisionPromise = new Promise<ResolveApprovalInput>((resolve, reject) => {
      resolveDecision = resolve;
      rejectDecision = reject;
    });
    let resolveCompletion!: (approval: Approval) => void;
    let rejectCompletion!: (error: Error) => void;
    const completion = new Promise<Approval>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });
    // Avoid unhandled rejections when nobody is awaiting completion.
    void completion.catch(() => undefined);
    const onAbort = (): void => {
      const error = createMessage('AbortError', '运行已取消');
      rejectDecision(error);
      rejectCompletion(error);
      approvalWaiters.delete(approvalId);
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };
    const waiter: ApprovalWaiter = {
      decision: resolveDecision,
      decisionPromise,
      completion,
      claimed: false,
      resolveCompletion(approval) {
        cleanup();
        approvalWaiters.delete(approvalId);
        resolveCompletion(approval);
      },
      rejectAll(error) {
        cleanup();
        approvalWaiters.delete(approvalId);
        rejectDecision(error);
        rejectCompletion(error);
      },
      cleanup,
    };
    approvalWaiters.set(approvalId, waiter);
    return waiter;
  }

  async function appendDurable(
    event: CoreDurableEvent,
    runId?: string,
    signal?: AbortSignal,
  ): Promise<EventRecord> {
    if (event.type === 'approval.requested' && options.approvalHandler === undefined) {
      const data = event.data as { approvalId?: unknown };
      if (typeof data.approvalId === 'string') {
        ensureApprovalWaiter(data.approvalId, signal);
      }
    }
    const record = await sessions.appendEvent(sessionId, {
      type: event.type,
      data: event.data,
      ...(event.runId !== undefined || runId !== undefined
        ? { runId: event.runId ?? runId }
        : {}),
    });
    options.eventSink?.({ kind: 'durable', ...toEnvelope(record) });
    if (record.type === 'approval.resolved') {
      const data = record.data as { approvalId?: unknown };
      if (typeof data.approvalId === 'string') {
        const waiter = approvalWaiters.get(data.approvalId);
        const resolved = storage.approvals.get(data.approvalId);
        if (waiter !== undefined && resolved !== undefined) {
          waiter.resolveCompletion(resolved);
        }
      }
    }
    return record;
  }

  function emitEphemeral(event: CoreEphemeralEvent, runId: string): void {
    const ephemeral = EphemeralEventSchema.parse({
      ts: clock().toISOString(),
      sessionId,
      runId,
      type: event.type,
      ...(event.messageId !== undefined ? { messageId: event.messageId } : {}),
      ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
      data: event.data,
    });
    options.eventSink?.({ kind: 'ephemeral', ...ephemeral });
  }

  function resolveLlm(session: SessionRecord, override?: ChatModelPort): ChatModelPort {
    if (override !== undefined) {
      return override;
    }
    if (typeof options.llm === 'function') {
      return options.llm(session);
    }
    return options.llm;
  }

  function sortedTools(tools: readonly ToolDef[]): ToolDef<unknown>[] {
    return [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  async function ensureSessionStartInjections(toolList: readonly ToolDef<unknown>[]): Promise<void> {
    const messages = sessions.listMessages(sessionId);
    if (!messages.some((message) => message.kind === 'internal_environment')) {
      const environment: EnvironmentInput =
        options.environment ??
        {
          platform: process.platform,
          os: `${process.platform} ${process.arch}`,
          cwd: workspace.root,
          workspaceRoot: workspace.root,
          ...(options.env?.SHELL !== undefined ? { shell: options.env.SHELL } : {}),
          tools: toolList.map((tool) => tool.name),
          now: clock().toISOString(),
        };
      await context.appendInjected(sessionId, {
        kind: 'internal_environment',
        content: renderEnvironment(environment),
      });
    }
    if (options.memory !== undefined) {
      const hasPinned = messages.some(
        (message) => message.kind === 'internal_memory' && message.content.includes('<memory_context pinned="true">'),
      );
      if (!hasPinned) {
        const pinned = options.memory.selectPinned({
          ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
          now: clock(),
        });
        if (pinned.injections.length > 0) {
          await context.appendInjected(sessionId, {
            kind: 'internal_memory',
            content: pinned.content,
          });
        }
      }
    }
  }

  return {
    options,
    storage,
    sessions,
    clock,
    tracker,
    sessionId,
    context,
    permission,
    workspace,
    dataDir,
    active: undefined,
    approvalWaiters,
    toEnvelope,
    requireSession,
    ensureApprovalWaiter,
    appendDurable,
    emitEphemeral,
    resolveLlm,
    sortedTools,
    ensureSessionStartInjections,
  };
}
