import {
  computePromptState,
  decodeStoredMessage,
  encodeStoredMessage,
  makeContextKey,
  storedMessageTokenText,
  type CompactionResult,
  type ContextBinding,
  type NodeMessageRow,
  type PromptState,
} from './context.js';
import { NodeExecutionError } from './contracts.js';
import { canonicalMessageRecord } from './fingerprints.js';
import type { ChatMessage } from './core-port.js';
import type { NodeAttemptContext, NodeRuntimeHost } from './runtime-host.js';
import type { NodeSpec } from './spec.js';

// ---------------------------------------------------------------------------
// Context preparation, compaction & message persistence (Design §8.2)
// ---------------------------------------------------------------------------

export interface PreparedNodeContext {
  readonly contextKey: string;
  readonly epochNo: number;
  readonly rolePromptHash: string;
  readonly rolePrefixFingerprint: string;
  readonly requestPrefixFingerprint: string;
  readonly tokenCount: number;
  readonly binding: ContextBinding;
  readonly createdNewEpoch: boolean;
}

const DEFAULT_CONTEXT_TOKEN_BUDGET = 8192;
const COMPACTION_DEFAULT_THRESHOLD = 0.8;
const COMPACTION_RETAIN_MAX_MESSAGES = 8;

export function estimateWithCore(host: NodeRuntimeHost, text: string): number {
  return host.core.context.estimateTokens(text);
}

export function promptStateFor(
  host: NodeRuntimeHost,
  contextKey: string,
  epochNo: number,
  rolePrefixFingerprint: string,
): PromptState {
  return computePromptState(host.contextStore, {
    contextKey,
    epochNo,
    rolePrefixFingerprint,
    estimateTokens: (text) => estimateWithCore(host, text),
  });
}

/** Verifies the rebuilt prompt prefix matches the stored epoch fingerprint. */
export function verifyPromptStateMatchesEpoch(
  host: NodeRuntimeHost,
  ctx: NodeAttemptContext,
  state: PromptState,
): void {
  const epoch = host.contextStore.getEpoch(ctx.contextKey, state.epochNo);
  if (
    epoch !== undefined &&
    epoch.newRequestPrefixFp !== null &&
    epoch.newRequestPrefixFp !== state.requestPrefixFingerprint
  ) {
    throw new NodeExecutionError(
      'fatal',
      'context_rebuild_mismatch',
      `节点上下文前缀指纹不一致（${ctx.contextKey}#${state.epochNo}）：存储 ${epoch.newRequestPrefixFp}，重算 ${state.requestPrefixFingerprint}；请显式 restart-from-version`,
    );
  }
}

export function prepareNodeContext(
  host: NodeRuntimeHost,
  node: NodeSpec,
  rolePromptHash: string,
  toolSchemaHash: string,
  rolePrefixFingerprint: string,
): PreparedNodeContext {
  const contextKey = makeContextKey(
    host.sessionId !== undefined
      ? { sessionId: host.sessionId, nodeId: node.id }
      : { runId: host.runId, nodeId: node.id },
  );
  const binding: ContextBinding = {
    specHash: host.specHash,
    rolePromptHash,
    toolSchemaHash,
  };
  const ensured = host.contextStore.ensureEpoch({
    contextKey,
    binding,
    rolePrefixFingerprint,
  });
  const state = promptStateFor(host, contextKey, ensured.epoch.epochNo, rolePrefixFingerprint);
  if (
    ensured.epoch.newRequestPrefixFp !== null &&
    ensured.epoch.newRequestPrefixFp !== state.requestPrefixFingerprint
  ) {
    throw new NodeExecutionError(
      'fatal',
      'context_rebuild_mismatch',
      `节点上下文重建前缀指纹不一致（${contextKey}#${ensured.epoch.epochNo}）：存储 ${ensured.epoch.newRequestPrefixFp}，重算 ${state.requestPrefixFingerprint}；请显式 restart-from-version`,
    );
  }
  const updated = host.contextStore.updateEpochProgress({
    contextKey,
    epochNo: ensured.epoch.epochNo,
    rolePrefixFingerprint,
    requestPrefixFingerprint: state.requestPrefixFingerprint,
    tokenCount: state.tokenCount,
  });
  if (ensured.createdNewEpoch) {
    host.emitEvent('context.epoch_started', {
      nodeId: node.id,
      contextKey,
      epochNo: updated.epochNo,
      reason: ensured.epochCreated ? 'initial' : 'drift',
      binding,
      rolePrefixFingerprint,
      requestPrefixFingerprint: state.requestPrefixFingerprint,
      tokenCount: state.tokenCount,
    });
  }
  return {
    contextKey,
    epochNo: updated.epochNo,
    rolePromptHash,
    rolePrefixFingerprint,
    requestPrefixFingerprint: state.requestPrefixFingerprint,
    tokenCount: state.tokenCount,
    binding,
    createdNewEpoch: ensured.createdNewEpoch,
  };
}

/** Recomputes and persists the current epoch prefix fingerprint/token count. */
export function refreshContextProgress(host: NodeRuntimeHost, ctx: NodeAttemptContext): PromptState {
  const state = promptStateFor(host, ctx.contextKey, ctx.epochNo, ctx.rolePrefixFingerprint);
  host.contextStore.updateEpochProgress({
    contextKey: ctx.contextKey,
    epochNo: ctx.epochNo,
    rolePrefixFingerprint: ctx.rolePrefixFingerprint,
    requestPrefixFingerprint: state.requestPrefixFingerprint,
    tokenCount: state.tokenCount,
  });
  return state;
}

export function resolveContextTokenBudget(host: NodeRuntimeHost, node: NodeSpec): number {
  if (host.contextTokenBudget !== undefined && host.contextTokenBudget > 0) {
    return host.contextTokenBudget;
  }
  // Context-window budget defaults to 8192 tokens; explicit node/spec total
  // limits cap it (taking the minimum so large run budgets don't disable compaction).
  const candidates: number[] = [DEFAULT_CONTEXT_TOKEN_BUDGET];
  if (node.type === 'agent' && node.limits?.maxTotalTokens !== undefined) {
    candidates.push(node.limits.maxTotalTokens);
  }
  if (node.type === 'agent' && node.budget?.maxTokens !== undefined) {
    candidates.push(node.budget.maxTokens);
  }
  if (host.spec.limits.maxTotalTokens !== undefined) {
    candidates.push(host.spec.limits.maxTotalTokens);
  }
  return Math.max(1, Math.min(...candidates));
}

export function buildCompactionSummary(
  nodeId: string,
  archived: readonly NodeMessageRow[],
  retainedFromSeq: number,
): string {
  const roleCounts: Record<string, number> = {};
  const memoryIds = new Set<string>();
  for (const row of archived) {
    const decoded = decodeStoredMessage(row);
    roleCounts[decoded.role] = (roleCounts[decoded.role] ?? 0) + 1;
    for (const match of decoded.content.matchAll(/\brm_[A-Za-z0-9_-]{4,64}\b/g)) {
      memoryIds.add(match[0]);
    }
  }
  const snippets = archived
    .slice(-3)
    .map((row) => decodeStoredMessage(row).content.replace(/\s+/g, ' ').trim().slice(0, 160))
    .filter((snippet) => snippet.length > 0);
  const base = `节点 ${nodeId} 上下文压缩：归档 ${archived.length} 条历史消息（${JSON.stringify(
    roleCounts,
  )}），保留 seq>=${retainedFromSeq} 的尾段。${
    memoryIds.size > 0 ? `记忆引用：${[...memoryIds].slice(0, 10).join(',')}。` : ''
  }要点：${snippets.join(' | ')}`;
  return base.length > 900 ? base.slice(0, 900) : base;
}

/**
 * Compaction trigger (Design §8.2): when the epoch prompt exceeds the
 * configured budget threshold, archive old rows into a new epoch with a
 * summary + retained tail, never editing archived rows.
 */
export function maybeCompactContext(
  host: NodeRuntimeHost,
  ctx: NodeAttemptContext,
): CompactionResult | undefined {
  const node = ctx.node;
  const budget = resolveContextTokenBudget(host, node);
  const threshold =
    node.type === 'agent'
      ? node.config?.compactionThreshold ??
        host.defaultCompactionThreshold ??
        COMPACTION_DEFAULT_THRESHOLD
      : host.defaultCompactionThreshold ?? COMPACTION_DEFAULT_THRESHOLD;
  const state = promptStateFor(host, ctx.contextKey, ctx.epochNo, ctx.rolePrefixFingerprint);
  if (state.tokenCount <= threshold * budget) return undefined;
  const rows = [...state.messages];
  if (rows.length <= 1) return undefined;
  // Do not repeatedly re-compact the summary/tail of a freshly compacted epoch.
  if (state.summaryMessageId !== null && rows.length <= COMPACTION_RETAIN_MAX_MESSAGES + 2) {
    return undefined;
  }
  const retainBudget = Math.max(1, Math.floor(threshold * budget * 0.4));
  let retainedCount = 0;
  let retainedTokens = 0;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    const cost =
      estimateWithCore(host, storedMessageTokenText(decodeStoredMessage(row))) + 4;
    if (
      retainedCount >= COMPACTION_RETAIN_MAX_MESSAGES ||
      (retainedCount >= 1 && retainedTokens + cost > retainBudget)
    ) {
      break;
    }
    retainedCount += 1;
    retainedTokens += cost;
  }
  if (retainedCount >= rows.length) return undefined;
  const retainedStartRow = rows[rows.length - retainedCount]!;
  const retainedFromSeq = retainedStartRow.seq;
  const archived = rows.filter((row) => row.seq < retainedFromSeq);
  if (archived.length === 0) return undefined;
  let summary = buildCompactionSummary(node.id, archived, retainedFromSeq);
  const maxSummaryTokens = Math.max(8, Math.floor(threshold * budget * 0.25));
  while (summary.length > 20 && estimateWithCore(host, summary) + 4 > maxSummaryTokens) {
    summary = summary.slice(0, Math.max(20, Math.floor(summary.length * 0.7)));
  }
  const oldEpochNo = ctx.epochNo;
  const result = host.contextStore.compactContext({
    contextKey: ctx.contextKey,
    epochNo: oldEpochNo,
    executionKey: ctx.executionKey,
    attemptKey: ctx.attemptKey,
    attempt: ctx.attemptNo,
    summary,
    retainedFromSeq,
    rolePrefixFingerprint: ctx.rolePrefixFingerprint,
    estimateTokens: (text) => estimateWithCore(host, text),
  });
  ctx.epochNo = result.epoch.epochNo;
  ctx.decisions.push({
    kind: 'context.compaction',
    detail: `epoch ${oldEpochNo}->${result.epoch.epochNo} archived=${archived.length} retained=${result.retainedMessages.length} tokens=${state.tokenCount}->${result.epoch.newTokens ?? 0}`,
    outcome: 'compacted',
  });
  host.emitEvent('context.compacted', {
    nodeId: node.id,
    contextKey: ctx.contextKey,
    fromEpoch: oldEpochNo,
    toEpoch: result.epoch.epochNo,
    archivedCoversSeq: result.archivedCoversSeq,
    summaryMessageId: result.summaryMessageId,
    oldRolePrefixFp: result.archivedEpoch.oldRolePrefixFp,
    newRolePrefixFp: result.archivedEpoch.newRolePrefixFp,
    oldRequestPrefixFp: result.archivedEpoch.oldRequestPrefixFp,
    newRequestPrefixFp: result.archivedEpoch.newRequestPrefixFp,
    oldRolePrefixFingerprint: result.archivedEpoch.oldRolePrefixFp,
    newRolePrefixFingerprint: result.archivedEpoch.newRolePrefixFp,
    oldRequestPrefixFingerprint: result.archivedEpoch.oldRequestPrefixFp,
    newRequestPrefixFingerprint: result.archivedEpoch.newRequestPrefixFp,
    oldTokens: result.archivedEpoch.oldTokens,
    newTokens: result.epoch.newTokens,
  });
  host.emitEvent('context.epoch_started', {
    nodeId: node.id,
    contextKey: ctx.contextKey,
    epochNo: result.epoch.epochNo,
    reason: 'compaction',
    binding: result.epoch.binding,
    rolePrefixFingerprint: ctx.rolePrefixFingerprint,
    requestPrefixFingerprint: result.epoch.newRequestPrefixFp,
    tokenCount: result.epoch.newTokens,
  });
  return result;
}

export function decodeMessageRow(row: NodeMessageRow): ChatMessage {
  return decodeStoredMessage(row) as ChatMessage;
}

/** Logical prompt history: committed rows of previous attempts in the epoch. */
export function readAttemptHistory(
  host: NodeRuntimeHost,
  contextKey: string,
  epochNo: number,
  attemptKey: string,
): ChatMessage[] {
  return host.contextStore
    .getPromptMessages(contextKey, epochNo)
    .filter((row) => row.attemptKey !== attemptKey)
    .map(decodeMessageRow);
}

/** Appends one message row for the current attempt (inside caller's transaction). */
export function appendAttemptMessageRow(
  host: NodeRuntimeHost,
  ctx: NodeAttemptContext,
  message: ChatMessage,
  status: 'committed' | 'abandoned' = 'committed',
): NodeMessageRow {
  return host.contextStore.appendMessage({
    contextKey: ctx.contextKey,
    epochNo: ctx.epochNo,
    executionKey: ctx.executionKey,
    attemptKey: ctx.attemptKey,
    attempt: ctx.attemptNo,
    role: message.role,
    contentRef: encodeStoredMessage(message),
    status,
  });
}

/**
 * Persists the per-attempt dynamic tail blocks (status / memory / task) once.
 * A crash-resumed attempt reuses its persisted tail so replay fingerprints stay
 * identical even when volatile status fields (e.g. spent budget) changed.
 */
function extractPersistedTail(
  host: NodeRuntimeHost,
  ctx: NodeAttemptContext,
  epochNo: number,
): ChatMessage[] {
  const rows = host.contextStore
    .listMessages(ctx.contextKey, epochNo, { attemptKey: ctx.attemptKey })
    .filter((row) => row.status === 'committed');
  const persistedTail: ChatMessage[] = [];
  for (const row of rows) {
    const decoded = decodeMessageRow(row);
    if (decoded.role === 'system') continue; // compaction summary row
    if (decoded.role !== 'user') break;
    persistedTail.push(decoded);
  }
  return persistedTail;
}

export function prepareAttemptTailMessages(
  host: NodeRuntimeHost,
  ctx: NodeAttemptContext,
  tailMessages: readonly ChatMessage[],
): ChatMessage[] {
  // The attempt's full tail is persisted in the epoch where it started; after
  // compaction some/all tail rows may live only in an archived epoch. Find the
  // full original tail and make sure the current epoch also contains it so the
  // rebuilt prompt (built from current-epoch promptState) never loses task/
  // status/memory messages after a crash.
  const epochs = host.contextStore
    .listEpochs(ctx.contextKey)
    .map((epoch) => epoch.epochNo)
    .sort((a, b) => a - b);
  let fullTail: ChatMessage[] | undefined;
  for (const epochNo of epochs) {
    const tail = extractPersistedTail(host, ctx, epochNo);
    if (tail.length > 0) {
      fullTail = tail;
      break;
    }
  }
  if (fullTail === undefined) {
    host.owner.transaction(() => {
      for (const message of tailMessages) appendAttemptMessageRow(host, ctx, message);
      refreshContextProgress(host, ctx);
    });
    return [...tailMessages];
  }
  const currentRows = host.contextStore
    .listMessages(ctx.contextKey, ctx.epochNo, { attemptKey: ctx.attemptKey })
    .filter((row) => row.status === 'committed');
  const existingKeys = new Set(
    currentRows.map((row) => JSON.stringify(canonicalMessageRecord(decodeMessageRow(row)))),
  );
  const missing = fullTail.filter(
    (message) => !existingKeys.has(JSON.stringify(canonicalMessageRecord(message))),
  );
  if (missing.length > 0) {
    host.owner.transaction(() => {
      for (const message of missing) appendAttemptMessageRow(host, ctx, message);
      refreshContextProgress(host, ctx);
    });
  }
  return [...fullTail];
}

/** Appends a tool result message row if the call id is not already persisted. */
export function appendToolMessageIfMissing(
  host: NodeRuntimeHost,
  ctx: NodeAttemptContext,
  message: ChatMessage,
): void {
  const existing = host.contextStore
    .listMessages(ctx.contextKey, ctx.epochNo, { attemptKey: ctx.attemptKey })
    .map(decodeMessageRow)
    .filter((row) => row.role === 'tool');
  if (
    message.toolCallId !== undefined &&
    existing.some((row) => row.toolCallId === message.toolCallId)
  ) {
    return;
  }
  host.owner.transaction(() => {
    appendAttemptMessageRow(host, ctx, message);
    refreshContextProgress(host, ctx);
  });
}

/**
 * Captures tool result messages produced inside TaskRuntime without going
 * through our executor wrapper (e.g. approval-denied calls) so the next
 * request and crash rebuild see the same history.
 */
export function syncToolMessagesFromRequest(
  host: NodeRuntimeHost,
  ctx: NodeAttemptContext,
  messages: readonly ChatMessage[],
  activeToolCallIds: ReadonlySet<string>,
): void {
  if (activeToolCallIds.size === 0) return;
  const existing = host.contextStore
    .listMessages(ctx.contextKey, ctx.epochNo, { attemptKey: ctx.attemptKey })
    .map(decodeMessageRow)
    .filter((row) => row.role === 'tool');
  const knownCallIds = new Set(
    existing.map((row) => row.toolCallId).filter((id): id is string => id !== undefined),
  );
  // Only sync tool results for calls emitted by this TaskRuntime run (e.g.
  // approval-denied tools); historical/archived tool messages stay untouched.
  const missing = messages.filter(
    (message) =>
      message.role === 'tool' &&
      message.toolCallId !== undefined &&
      activeToolCallIds.has(message.toolCallId) &&
      !knownCallIds.has(message.toolCallId),
  );
  if (missing.length === 0) return;
  host.owner.transaction(() => {
    for (const message of missing) {
      appendAttemptMessageRow(host, ctx, message);
      if (message.toolCallId !== undefined) knownCallIds.add(message.toolCallId);
    }
    refreshContextProgress(host, ctx);
  });
}
