import { canonicalJson, type CachePrefixChangeReason } from '@cra2/protocol';
import type { StorageDatabase } from '../storage/database.js';
import { StorageError } from '../storage/errors.js';
import type { SessionStore } from '../session/store.js';
import type {
  CompactionResult,
  EventRecord,
  MessageRecord,
  SessionRecord,
} from '../session/types.js';
import {
  buildRequest,
  canonicalizeTools,
  estimateRequestTokens,
  fingerprint,
  type ContextMessage,
  type ContextToolDefinition,
  type RequestBundle,
} from './builder.js';
import { ContextError } from './errors.js';
import { generateSummary, type ContextSummarizer, type SummaryFallbackReason } from './summary.js';

export interface ContextManagerOptions {
  database: StorageDatabase;
  sessions: SessionStore;
  /** Fallback max context token budget when no model metadata resolves (default 100000). */
  maxContextTokens?: number;
  /**
   * Optional per-model budget resolver (e.g. `context_window` capped by an
   * explicit env budget; Design §8.2). Sessions without an explicit
   * `max_context_tokens` override derive their budget from this resolver.
   */
  modelBudget?: (modelRef: string) => number | undefined;
  /** Compaction trigger fraction of the budget (default 0.8); a getter enables live settings refresh. */
  compactionThreshold?: number | (() => number);
  /** Hard cap for generated summaries in tokens (default 4000). */
  summaryMaxTokens?: number;
  summarizer?: ContextSummarizer;
  /** Notified when compaction falls back to deterministic folding (observability). */
  onSummaryFallback?: (info: {
    sessionId: string;
    reason: SummaryFallbackReason;
    errorMessage?: string;
  }) => void;
  /** Optional live notification for emitted durable events. */
  onEvent?: (event: EventRecord) => void;
}

export interface PrepareCallInput {
  systemPrompt?: string;
  tools?: readonly ContextToolDefinition[];
  mode?: 'normal' | 'max_rounds_finalize';
  /** In-memory content overrides for specific message ids (e.g. credential reads). */
  contentOverrides?: ReadonlyMap<string, string>;
}

export interface PreparedCall {
  session: SessionRecord;
  bundle: RequestBundle;
  history: MessageRecord[];
  prefixChangeEvent?: EventRecord;
  isFinalize: boolean;
  /** True when the next call should be preceded by compaction (Design §8.2). */
  needsCompaction: boolean;
}

export interface AppendInjectedInput {
  kind: 'internal_status' | 'internal_memory' | 'internal_environment';
  content: string;
  turnId?: string;
  coversSeq?: { from?: number; to?: number };
  epoch?: number;
}

export interface ContextManager {
  readonly maxContextTokens: number;
  readonly compactionThreshold: number;
  readonly summaryMaxTokens: number;
  /**
   * Effective context token budget for a session: explicit per-session
   * override, otherwise the model budget resolver, otherwise the fallback.
   */
  effectiveMaxContextTokens(sessionId: string): number;
  /** Default budget for a model reference, ignoring per-session overrides. */
  budgetForModelRef(modelRef: string): number;
  loadLogicalHistory(sessionId: string): MessageRecord[];
  prepareCall(sessionId: string, input: PrepareCallInput): Promise<PreparedCall>;
  appendInjected(sessionId: string, input: AppendInjectedInput): Promise<{ message: MessageRecord }>;
  needsCompaction(
    sessionId: string,
    options?: { usage?: { inputTokens: number; outputTokens: number }; maxContextTokens?: number },
  ): boolean;
  compact(
    sessionId: string,
    options?: { summarizer?: ContextSummarizer; aggressive?: boolean; signal?: AbortSignal },
  ): Promise<CompactionResult>;
  compactForOverflow(
    sessionId: string,
    options?: { summarizer?: ContextSummarizer; signal?: AbortSignal },
  ): Promise<CompactionResult>;
  recordUndoPrefixChange(sessionId: string): Promise<{ prefixChanged: boolean; event?: EventRecord; epoch: number }>;
  /** Replace the live notification callback for emitted durable events. */
  setEventSink(listener?: (event: EventRecord) => void): void;
  /** Add a live listener for emitted durable events; returns an unsubscribe function. */
  addEventSink(listener: (event: EventRecord) => void): () => void;
}

interface StoredStaticInfo {
  systemPrompt: string;
  tools: ContextToolDefinition[];
  toolsJson: string;
  staticPrefixFingerprint: string;
}

function toContextMessage(record: MessageRecord): ContextMessage {
  return {
    id: record.id,
    seq: record.seq,
    role: record.role,
    content: record.content,
    kind: record.kind,
    internal: record.internal,
    ...(record.toolCalls !== undefined ? { toolCalls: record.toolCalls } : {}),
    ...(record.toolCallId !== undefined ? { toolCallId: record.toolCallId } : {}),
    ...(record.turnId !== undefined ? { turnId: record.turnId } : {}),
    epoch: record.epoch,
    ...(record.coversSeqStart !== undefined ? { coversSeqStart: record.coversSeqStart } : {}),
    ...(record.coversSeqEnd !== undefined ? { coversSeqEnd: record.coversSeqEnd } : {}),
  };
}

function parseHistoryIds(raw: string | undefined): string[] {
  if (raw === undefined) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function isPrefix(previous: readonly string[], current: readonly string[]): boolean {
  if (previous.length > current.length) {
    return false;
  }
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index] !== current[index]) {
      return false;
    }
  }
  return true;
}

function storedStaticInfo(session: SessionRecord): StoredStaticInfo {
  const systemPrompt = session.systemPrompt ?? '';
  let parsedTools: ContextToolDefinition[] = [];
  if (session.toolsCanonicalJson !== undefined) {
    try {
      const parsed = JSON.parse(session.toolsCanonicalJson) as unknown;
      if (Array.isArray(parsed)) {
        parsedTools = parsed as ContextToolDefinition[];
      }
    } catch {
      parsedTools = [];
    }
  }
  const fp = fingerprint({ systemPrompt, tools: parsedTools, history: [], epoch: 0 });
  return {
    systemPrompt,
    tools: fp.tools,
    toolsJson: fp.toolsJson,
    staticPrefixFingerprint: session.staticPrefixFingerprint ?? fp.staticPrefixFingerprint,
  };
}

/**
 * Stateful context manager: loads logical history from stored bytes only,
 * enforces the fixed static prefix invariant, records prefix continuity and
 * compacts history into new epochs (Design §8.1/§8.2).
 */
export function createContextManager(options: ContextManagerOptions): ContextManager {
  const { database, sessions } = options;
  const maxContextTokens = options.maxContextTokens ?? 100_000;
  const summaryMaxTokens = options.summaryMaxTokens ?? 4000;

  function currentCompactionThreshold(): number {
    const configured =
      typeof options.compactionThreshold === 'function'
        ? options.compactionThreshold()
        : (options.compactionThreshold ?? 0.8);
    return Number.isFinite(configured) && configured > 0 && configured <= 1 ? configured : 0.8;
  }

  function budgetForModelRef(modelRef: string): number {
    const resolved = options.modelBudget?.(modelRef);
    return resolved !== undefined && Number.isFinite(resolved) && resolved > 0
      ? resolved
      : maxContextTokens;
  }

  const eventListeners = new Set<(event: EventRecord) => void>();
  if (options.onEvent !== undefined) {
    eventListeners.add(options.onEvent);
  }
  function emit(event: EventRecord | undefined): void {
    if (event !== undefined) {
      for (const listener of [...eventListeners]) {
        listener(event);
      }
    }
  }

  function requireSession(sessionId: string): SessionRecord {
    const session = sessions.getSession(sessionId);
    if (session === undefined) {
      throw new ContextError(`会话不存在：${sessionId}`, 'session_not_found');
    }
    return session;
  }

  function loadLogicalHistory(sessionId: string): MessageRecord[] {
    const session = requireSession(sessionId);
    const undoneTurns = sessions.listTurns(sessionId).filter((turn) => turn.status === 'undone');
    const undoneTurnIds = new Set(undoneTurns.map((turn) => turn.id));
    const undoneMessageIds = new Set(
      undoneTurns
        .map((turn) => turn.userMessageId)
        .filter((id): id is string => id !== undefined),
    );
    const all = sessions.listMessages(sessionId).filter(
      (message) =>
        !(message.turnId !== undefined && undoneTurnIds.has(message.turnId)) &&
        !undoneMessageIds.has(message.id),
    );
    if (session.contextEpoch === 0) {
      return all;
    }
    const snapshot = sessions.latestSnapshot(sessionId, session.contextEpoch);
    if (snapshot === undefined) {
      return all;
    }
    const summary =
      snapshot.summaryMessageId !== undefined ? all.find((message) => message.id === snapshot.summaryMessageId) : undefined;
    const retainedFrom = snapshot.retainedFromSeq;
    const rows = all.filter(
      (message) =>
        message.id !== summary?.id &&
        message.kind !== 'internal_summary' &&
        (message.epoch === session.contextEpoch ||
          (retainedFrom !== undefined && message.seq >= retainedFrom)),
    );
    return summary !== undefined ? [summary, ...rows] : rows;
  }

  const manager: ContextManager = {
    maxContextTokens,
    get compactionThreshold() {
      return currentCompactionThreshold();
    },
    summaryMaxTokens,

    budgetForModelRef,

    effectiveMaxContextTokens(sessionId) {
      const session = requireSession(sessionId);
      return session.maxContextTokens ?? budgetForModelRef(session.modelRef);
    },

    loadLogicalHistory,

    async prepareCall(sessionId, input) {
      return database.writeTransaction(async () => {
        const session = requireSession(sessionId);
        const mode = input.mode ?? 'normal';
        let systemPrompt: string;
        let tools: ContextToolDefinition[];

        if (session.systemPrompt === undefined || session.toolsCanonicalJson === undefined) {
          if (mode !== 'normal') {
            throw new ContextError('会话尚未初始化上下文，无法执行收尾调用', 'invalid_state');
          }
          if (input.systemPrompt === undefined || input.tools === undefined) {
            throw new ContextError('首次构建上下文需要提供 systemPrompt 与 tools', 'invalid_state');
          }
          const fp = fingerprint({
            systemPrompt: input.systemPrompt,
            tools: input.tools,
            history: [],
            epoch: session.contextEpoch,
          });
          systemPrompt = input.systemPrompt;
          tools = fp.tools;
          await sessions.updateContextState(sessionId, {
            systemPrompt,
            toolsCanonicalJson: fp.toolsJson,
            staticPrefixFingerprint: fp.staticPrefixFingerprint,
          });
        } else {
          const stored = storedStaticInfo(session);
          systemPrompt = stored.systemPrompt;
          if (input.systemPrompt !== undefined && input.systemPrompt !== stored.systemPrompt) {
            throw new ContextError(
              '正常调用不得修改 system prompt（固定前缀不变式）',
              'static_prefix_changed',
            );
          }
          if (mode === 'max_rounds_finalize') {
            // The finalization exception is always a single tool-less call.
            const finalizeFp = fingerprint({
              systemPrompt,
              tools: [],
              history: [],
              epoch: 0,
            });
            tools = finalizeFp.tools;
          } else {
            if (input.tools !== undefined) {
              const requested = canonicalizeTools(input.tools);
              if (canonicalJson(requested) !== stored.toolsJson) {
                throw new ContextError(
                  '正常调用不得修改工具定义（固定前缀不变式）',
                  'static_prefix_changed',
                );
              }
            }
            tools = stored.tools;
          }
        }

        const storedHistory = loadLogicalHistory(sessionId);
        const history =
          input.contentOverrides === undefined
            ? storedHistory
            : storedHistory.map((message) => {
                const override = input.contentOverrides?.get(message.id);
                return override !== undefined ? { ...message, content: override } : message;
              });
        const bundle = buildRequest({
          systemPrompt,
          tools,
          history: history.map(toContextMessage),
          epoch: session.contextEpoch,
        });
        const currentIds = history.map((message) => message.id);
        const previousIds = parseHistoryIds(session.lastRequestHistoryJson);
        const hasPrevious =
          session.lastRequestStaticPrefixFingerprint !== undefined ||
          session.lastRequestPrefixFingerprint !== undefined;
        let reason: CachePrefixChangeReason | undefined;
        if (mode === 'max_rounds_finalize') {
          reason = 'max_rounds_finalize';
        } else if (hasPrevious) {
          const staticChanged = session.lastRequestStaticPrefixFingerprint !== bundle.staticPrefixFingerprint;
          const epochChanged =
            session.lastRequestEpoch !== undefined && session.lastRequestEpoch !== session.contextEpoch;
          const prefixBroken = !isPrefix(previousIds, currentIds);
          if (staticChanged || epochChanged || prefixBroken) {
            reason = 'history_rewrite';
          }
        }

        let prefixChangeEvent: EventRecord | undefined;
        if (reason !== undefined) {
          prefixChangeEvent = await sessions.appendEvent(sessionId, {
            type: 'cache.prefix_changed',
            data: {
              reason,
              staticPrefixFingerprint: bundle.staticPrefixFingerprint,
              requestPrefixFingerprint: bundle.requestPrefixFingerprint,
              ...(session.lastRequestPrefixFingerprint !== undefined
                ? { previousRequestPrefixFingerprint: session.lastRequestPrefixFingerprint }
                : {}),
              epoch: session.contextEpoch,
            },
          });
          emit(prefixChangeEvent);
        }

        const updated =
          (await sessions.updateContextState(sessionId, {
            lastRequestStaticPrefixFingerprint: bundle.staticPrefixFingerprint,
            lastRequestPrefixFingerprint: bundle.requestPrefixFingerprint,
            lastRequestHistoryJson: JSON.stringify(currentIds),
            lastRequestEpoch: session.contextEpoch,
          })) ?? session;

        const needsCompaction = manager.needsCompaction(sessionId);
        return {
          session: updated,
          bundle,
          history,
          ...(prefixChangeEvent !== undefined ? { prefixChangeEvent } : {}),
          isFinalize: mode === 'max_rounds_finalize',
          needsCompaction,
        };
      });
    },

    async appendInjected(sessionId, input) {
      return database.writeTransaction(async () => {
        const session = requireSession(sessionId);
        const existing = sessions.listMessages(sessionId);
        const maxSeq = existing.length === 0 ? 0 : (existing[existing.length - 1]?.seq ?? 0);
        const from = input.coversSeq?.from ?? 0;
        const to = input.coversSeq?.to ?? maxSeq;
        const message = await sessions.appendMessage({
          sessionId,
          role: 'user',
          kind: input.kind,
          content: input.content,
          internal: true,
          ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
          epoch: input.epoch ?? session.contextEpoch,
          coversSeqStart: from,
          coversSeqEnd: to,
        });
        return { message };
      });
    },

    needsCompaction(sessionId, compactOptions = {}) {
      const session = requireSession(sessionId);
      const budget =
        compactOptions.maxContextTokens ??
        session.maxContextTokens ??
        budgetForModelRef(session.modelRef);
      if (budget <= 0) {
        return false;
      }
      const latestSnapshot = sessions.latestSnapshot(sessionId);
      const latestUsage = sessions.latestCallUsage(sessionId);
      // Minimum interval: require at least one new call after the last compaction,
      // regardless of whether the caller passes usage explicitly.
      if (
        latestSnapshot !== undefined &&
        (latestUsage === undefined || latestSnapshot.createdAt >= latestUsage.createdAt)
      ) {
        return false;
      }
      let total: number;
      if (compactOptions.usage !== undefined) {
        total = compactOptions.usage.inputTokens + compactOptions.usage.outputTokens;
      } else if (latestUsage !== undefined) {
        total = latestUsage.inputTokens + latestUsage.outputTokens;
      } else {
        const history = loadLogicalHistory(sessionId);
        const staticInfo = storedStaticInfo(session);
        total = estimateRequestTokens(
          staticInfo.systemPrompt,
          staticInfo.toolsJson,
          history.map(toContextMessage),
        );
      }
      return total >= currentCompactionThreshold() * budget;
    },

    async compact(sessionId, compactOptions = {}) {
      const session = requireSession(sessionId);
      const epochBefore = session.contextEpoch;
      const history = loadLogicalHistory(sessionId);
      if (history.length === 0) {
        throw new ContextError('没有可压缩的会话历史', 'invalid_state');
      }
      // Snapshot the mutable state so concurrent appends/undos during the async
      // summarizer call are detected and never silently lost.
      const messagesBefore = sessions.listMessages(sessionId);
      const maxSeqBefore = messagesBefore.length === 0 ? 0 : (messagesBefore[messagesBefore.length - 1]?.seq ?? 0);
      const turnStateBefore = sessions
        .listTurns(sessionId)
        .map((turn) => `${turn.id}:${turn.status}`)
        .join('|');
      const aggressive = compactOptions.aggressive === true;
      const allTurns = sessions.listTurns(sessionId);
      const turns = allTurns.filter((turn) => turn.status !== 'undone' && turn.status !== 'running');
      const runningTurns = allTurns.filter((turn) => turn.status === 'running');

      let retainedMessages: MessageRecord[] = [];
      let retainedFromSeq: number | undefined;
      let summarized: MessageRecord[];

      if (aggressive) {
        summarized = history.slice();
      } else {
        const turnsWithMessages = turns
          .map((turn) => ({
            turn,
            messages: history.filter(
              (message) =>
                message.kind !== 'internal_summary' &&
                (message.turnId === turn.id ||
                  (turn.userMessageId !== undefined && message.id === turn.userMessageId)),
            ),
          }))
          .filter((entry) => entry.messages.length > 0);
        const runningWithMessages = runningTurns
          .map((turn) => ({
            turn,
            messages: history.filter(
              (message) =>
                message.kind !== 'internal_summary' &&
                (message.turnId === turn.id ||
                  (turn.userMessageId !== undefined && message.id === turn.userMessageId)),
            ),
          }))
          .filter((entry) => entry.messages.length > 0);
        // Retain the last two complete turns plus the current in-progress turn
        // (if any) so a mid-turn compaction never drops the active request/tool results.
        const retainedEntries = [...turnsWithMessages.slice(-2), ...runningWithMessages];
        if (retainedEntries.length > 0) {
          let minSeq = Number.POSITIVE_INFINITY;
          for (const entry of retainedEntries) {
            for (const message of entry.messages) {
              if (message.seq < minSeq) {
                minSeq = message.seq;
              }
            }
          }
          const retainedTurnIds = new Set(retainedEntries.map((entry) => entry.turn.id));
          const retainedUserMessageIds = new Set(
            retainedEntries
              .map((entry) => entry.turn.userMessageId)
              .filter((id): id is string => id !== undefined),
          );
          retainedMessages = history.filter(
            (message) =>
              message.kind !== 'internal_summary' &&
              (retainedTurnIds.has(message.turnId ?? '') ||
                retainedUserMessageIds.has(message.id) ||
                message.seq >= minSeq),
          );
          retainedFromSeq = Number.isFinite(minSeq) ? minSeq : undefined;
          const retainedMessageIds = new Set(retainedMessages.map((message) => message.id));
          summarized = history.filter((message) => !retainedMessageIds.has(message.id));
        } else {
          summarized = history.slice();
        }
      }

      const previousSnapshot = sessions.latestSnapshot(sessionId, epochBefore);
      const previousSummaryMessage = history.find((message) => message.kind === 'internal_summary');
      const summarizedReal = summarized.filter((message) => message.kind !== 'internal_summary');
      const minSummarizedSeq =
        summarizedReal.length > 0 ? Math.min(...summarizedReal.map((message) => message.seq)) : undefined;
      const maxSummarizedSeq =
        summarized.length > 0
          ? Math.max(...summarized.map((message) => message.seq))
          : (previousSnapshot?.coversSeqEnd ?? 0);
      const coversFrom = previousSnapshot?.coversSeqStart ?? minSummarizedSeq ?? 0;
      const coversTo = maxSummarizedSeq;

      const latestStatus = [...history].reverse().find((message) => message.kind === 'internal_status');
      const retainedMessageIds = new Set(retainedMessages.map((message) => message.id));
      const shouldCopyStatus = latestStatus !== undefined && !retainedMessageIds.has(latestStatus.id);

      const summaryResult = await generateSummary({
        sessionId,
        messages: summarized,
        ...(previousSummaryMessage !== undefined ? { previousSummary: previousSummaryMessage.content } : {}),
        maxTokens: summaryMaxTokens,
        ...(compactOptions.summarizer !== undefined
          ? { summarizer: compactOptions.summarizer }
          : options.summarizer !== undefined
            ? { summarizer: options.summarizer }
            : {}),
        ...(compactOptions.signal !== undefined ? { signal: compactOptions.signal } : {}),
      });
      if (summaryResult.usedFallback) {
        options.onSummaryFallback?.({
          sessionId,
          reason: summaryResult.fallbackReason ?? 'no_summarizer',
          ...(summaryResult.fallbackError !== undefined
            ? { errorMessage: summaryResult.fallbackError }
            : {}),
        });
      }

      const staticInfo = storedStaticInfo(session);
      const tokensBefore = estimateRequestTokens(
        staticInfo.systemPrompt,
        staticInfo.toolsJson,
        history.map(toContextMessage),
      );

      return database.writeTransaction(async () => {
        const current = requireSession(sessionId);
        if (current.contextEpoch !== epochBefore) {
          throw new StorageError('上下文 epoch 已变化，压缩中止', 'conflict');
        }
        const messagesNow = sessions.listMessages(sessionId);
        const maxSeqNow = messagesNow.length === 0 ? 0 : (messagesNow[messagesNow.length - 1]?.seq ?? 0);
        const turnStateNow = sessions
          .listTurns(sessionId)
          .map((turn) => `${turn.id}:${turn.status}`)
          .join('|');
        if (maxSeqNow !== maxSeqBefore || turnStateNow !== turnStateBefore) {
          throw new StorageError('会话在压缩期间发生变化，压缩中止，请重试', 'conflict');
        }
        const newEpoch = epochBefore + 1;
        const summaryMessage = await sessions.appendMessage({
          sessionId,
          role: 'user',
          kind: 'internal_summary',
          content: summaryResult.text,
          internal: true,
          epoch: newEpoch,
          coversSeqStart: coversFrom,
          coversSeqEnd: coversTo,
        });
        let statusCopy: MessageRecord | undefined;
        if (shouldCopyStatus && latestStatus !== undefined) {
          statusCopy = await sessions.appendMessage({
            sessionId,
            role: 'user',
            kind: 'internal_status',
            content: latestStatus.content,
            internal: true,
            epoch: newEpoch,
            coversSeqStart: latestStatus.coversSeqStart ?? coversFrom,
            coversSeqEnd: latestStatus.coversSeqEnd ?? coversTo,
          });
        }
        const newLogical: ContextMessage[] = [
          toContextMessage(summaryMessage),
          ...retainedMessages.map(toContextMessage),
          ...(statusCopy !== undefined ? [toContextMessage(statusCopy)] : []),
        ];
        const newBundle = buildRequest({
          systemPrompt: staticInfo.systemPrompt,
          tools: staticInfo.tools,
          history: newLogical,
          epoch: newEpoch,
        });
        const tokensAfter = estimateRequestTokens(
          staticInfo.systemPrompt,
          staticInfo.toolsJson,
          newLogical,
        );
        const summaryTokens = summaryResult.tokens;
        const snapshot = await sessions.createSnapshot({
          sessionId,
          epoch: newEpoch,
          summaryMessageId: summaryMessage.id,
          ...(retainedFromSeq !== undefined ? { retainedFromSeq } : {}),
          coversSeqStart: coversFrom,
          coversSeqEnd: coversTo,
          tokensBefore,
          tokensAfter,
          summaryTokens,
        });
        await sessions.updateContextState(sessionId, {
          contextEpoch: newEpoch,
          lastRequestStaticPrefixFingerprint: newBundle.staticPrefixFingerprint,
          lastRequestPrefixFingerprint: newBundle.requestPrefixFingerprint,
          lastRequestHistoryJson: JSON.stringify(newLogical.map((message) => message.id)),
          lastRequestEpoch: newEpoch,
        });
        const compactedEvent = await sessions.appendEvent(sessionId, {
          type: 'context.compacted',
          data: {
            epoch: newEpoch,
            coversSeq: { from: coversFrom, to: coversTo },
            tokensBefore,
            tokensAfter,
            summaryTokens,
          },
        });
        const prefixEvent = await sessions.appendEvent(sessionId, {
          type: 'cache.prefix_changed',
          data: {
            reason: 'compaction',
            staticPrefixFingerprint: newBundle.staticPrefixFingerprint,
            requestPrefixFingerprint: newBundle.requestPrefixFingerprint,
            ...(current.lastRequestPrefixFingerprint !== undefined
              ? { previousRequestPrefixFingerprint: current.lastRequestPrefixFingerprint }
              : {}),
            epoch: newEpoch,
          },
        });
        emit(compactedEvent);
        emit(prefixEvent);
        return {
          sessionId,
          epoch: newEpoch,
          summaryMessage,
          snapshot,
          coversSeq: { from: coversFrom, to: coversTo },
          ...(retainedFromSeq !== undefined ? { retainedFromSeq } : {}),
          tokensBefore,
          tokensAfter,
          summaryTokens,
          usedFallbackSummary: summaryResult.usedFallback,
          ...(current.lastRequestPrefixFingerprint !== undefined
            ? { previousRequestPrefixFingerprint: current.lastRequestPrefixFingerprint }
            : {}),
          prefixChangeReason: 'compaction',
        } satisfies CompactionResult;
      });
    },

    async compactForOverflow(sessionId, compactOptions = {}) {
      return manager.compact(sessionId, {
        aggressive: true,
        ...(compactOptions.summarizer !== undefined ? { summarizer: compactOptions.summarizer } : {}),
        ...(compactOptions.signal !== undefined ? { signal: compactOptions.signal } : {}),
      });
    },

    async recordUndoPrefixChange(sessionId) {
      return database.writeTransaction(async () => {
        const session = requireSession(sessionId);
        const history = loadLogicalHistory(sessionId);
        const currentIds = history.map((message) => message.id);
        const previousIds = parseHistoryIds(session.lastRequestHistoryJson);
        const hasPrevious =
          session.lastRequestPrefixFingerprint !== undefined ||
          session.lastRequestStaticPrefixFingerprint !== undefined;
        const staticInfo = storedStaticInfo(session);
        const bundle = buildRequest({
          systemPrompt: staticInfo.systemPrompt,
          tools: staticInfo.tools,
          history: history.map(toContextMessage),
          epoch: session.contextEpoch,
        });
        const prefixBroken = !isPrefix(previousIds, currentIds);
        const staticChanged = session.lastRequestStaticPrefixFingerprint !== bundle.staticPrefixFingerprint;
        const epochChanged =
          session.lastRequestEpoch !== undefined && session.lastRequestEpoch !== session.contextEpoch;
        const prefixChanged = hasPrevious && (prefixBroken || staticChanged || epochChanged);
        let event: EventRecord | undefined;
        if (prefixChanged) {
          event = await sessions.appendEvent(sessionId, {
            type: 'cache.prefix_changed',
            data: {
              reason: 'undo',
              staticPrefixFingerprint: bundle.staticPrefixFingerprint,
              requestPrefixFingerprint: bundle.requestPrefixFingerprint,
              ...(session.lastRequestPrefixFingerprint !== undefined
                ? { previousRequestPrefixFingerprint: session.lastRequestPrefixFingerprint }
                : {}),
              epoch: session.contextEpoch,
            },
          });
          emit(event);
        }
        // Only touch continuity state when a real request was prepared before;
        // otherwise an undo before the first call would poison the first prepare.
        if (hasPrevious) {
          await sessions.updateContextState(sessionId, {
            lastRequestStaticPrefixFingerprint: bundle.staticPrefixFingerprint,
            lastRequestPrefixFingerprint: bundle.requestPrefixFingerprint,
            lastRequestHistoryJson: JSON.stringify(currentIds),
            lastRequestEpoch: session.contextEpoch,
          });
        }
        return {
          prefixChanged,
          ...(event !== undefined ? { event } : {}),
          epoch: session.contextEpoch,
        };
      });
    },

    setEventSink(listener) {
      eventListeners.clear();
      if (listener !== undefined) {
        eventListeners.add(listener);
      }
    },

    addEventSink(listener) {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
  };

  return manager;
}

/** Default overflow classifier: matches the LLM layer's context-length code/hints. */
export function isContextOverflowError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const candidate = error as { code?: unknown; message?: unknown; cause?: unknown };
  if (candidate.code === 'context_length') {
    return true;
  }
  const message = typeof candidate.message === 'string' ? candidate.message.toLowerCase() : '';
  if (
    message.includes('context_length_exceeded') ||
    message.includes('context length') ||
    message.includes('maximum context') ||
    message.includes('exceeds the context window') ||
    message.includes('too many tokens')
  ) {
    return true;
  }
  if (candidate.cause !== undefined && candidate.cause !== error) {
    return isContextOverflowError(candidate.cause);
  }
  return false;
}

export interface OverflowCompactionResult<T> {
  result: T;
  retried: boolean;
  compaction?: CompactionResult;
}

/**
 * Runs one call; on a context-overflow error compacts aggressively once (new
 * epoch) and retries the call exactly once (prevents death spirals).
 */
export async function withOverflowCompaction<T>(
  manager: ContextManager,
  sessionId: string,
  retryOptions: {
    isOverflow?: (error: unknown) => boolean;
    run: () => Promise<T>;
    summarizer?: ContextSummarizer;
  },
): Promise<OverflowCompactionResult<T>> {
  const isOverflow = retryOptions.isOverflow ?? isContextOverflowError;
  try {
    return { result: await retryOptions.run(), retried: false };
  } catch (error) {
    if (!isOverflow(error)) {
      throw error;
    }
    const compaction = await manager.compactForOverflow(
      sessionId,
      retryOptions.summarizer !== undefined ? { summarizer: retryOptions.summarizer } : {},
    );
    const result = await retryOptions.run();
    return { result, retried: true, compaction };
  }
}
