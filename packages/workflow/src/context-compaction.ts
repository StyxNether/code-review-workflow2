import {
  computeRequestPrefixFingerprint,
  hashHistoryMessages,
  sha256CanonicalJson,
} from './fingerprints.js';
import {
  ContextRebuildError,
  defaultEstimateTokens,
  type ArchivedCoversSeq,
  type CompactContextParams,
  type NodeContextStore,
  type NodeMessageRow,
} from './context-types.js';
import { decodeStoredMessage, storedMessageTokenText } from './context-messages.js';

export interface PromptState {
  readonly contextKey: string;
  readonly epochNo: number;
  readonly messages: readonly NodeMessageRow[];
  readonly tokenCount: number;
  readonly summaryMessageId: string | null;
  readonly summaryHash: string | null;
  readonly committedHistoryHash: string;
  readonly requestPrefixFingerprint: string;
}

export interface PromptStateInput {
  readonly contextKey: string;
  readonly epochNo?: number;
  readonly rolePrefixFingerprint: string;
  readonly estimateTokens?: (text: string) => number;
}

/**
 * Computes the canonical prompt state for an epoch: committed message rows,
 * token estimate, summary hash, committed history hash and request prefix
 * fingerprint (Design §8.2). Used both at execution time and on rebuild.
 */
export function computePromptState(store: NodeContextStore, input: PromptStateInput): PromptState {
  const context = store.getContext(input.contextKey);
  if (context === undefined) {
    throw new ContextRebuildError(`节点上下文不存在：${input.contextKey}`);
  }
  const epochNo = input.epochNo ?? context.currentEpoch;
  const epoch = store.getEpoch(input.contextKey, epochNo);
  if (epoch === undefined) {
    throw new ContextRebuildError(`节点上下文纪元不存在：${input.contextKey}#${epochNo}`);
  }
  const messages = store.getPromptMessages(input.contextKey, epochNo);
  const estimate = input.estimateTokens ?? defaultEstimateTokens;
  let tokenCount = 0;
  for (const row of messages) {
    const decoded = decodeStoredMessage(row);
    tokenCount += estimate(storedMessageTokenText(decoded)) + 4;
  }
  const summaryRow =
    epoch.summaryMessageId !== null
      ? messages.find((row) => String(row.id) === epoch.summaryMessageId)
      : undefined;
  const summaryHash = summaryRow !== undefined ? sha256CanonicalJson({ contentRef: summaryRow.contentRef }) : null;
  const committedHistoryHash = hashHistoryMessages(messages.map((row) => decodeStoredMessage(row)));
  const requestPrefixFingerprint = computeRequestPrefixFingerprint({
    rolePrefixFingerprint: input.rolePrefixFingerprint,
    epochNo,
    summaryHash,
    committedHistoryHash,
  });
  return {
    contextKey: input.contextKey,
    epochNo,
    messages,
    tokenCount,
    summaryMessageId: epoch.summaryMessageId,
    summaryHash,
    committedHistoryHash,
    requestPrefixFingerprint,
  };
}

/** Rebuilds the current epoch prompt and fails loudly on prefix mismatch. */
export function verifyNodeContextRebuild(
  store: NodeContextStore,
  input: PromptStateInput,
): PromptState {
  const state = computePromptState(store, input);
  const epoch = store.getEpoch(input.contextKey, state.epochNo);
  if (epoch === undefined) {
    throw new ContextRebuildError(
      `节点上下文纪元不存在：${input.contextKey}#${state.epochNo}`,
    );
  }
  if (epoch.newRequestPrefixFp === null) {
    throw new ContextRebuildError(
      `节点上下文纪元 ${input.contextKey}#${state.epochNo} 尚未记录重建前缀指纹，无法验证前缀一致性；请先记录进度或显式 restart-from-version`,
    );
  }
  if (epoch.newRequestPrefixFp !== state.requestPrefixFingerprint) {
    throw new ContextRebuildError(
      `节点上下文重建前缀指纹不一致（${input.contextKey}#${state.epochNo}）：存储 ${epoch.newRequestPrefixFp}，重算 ${state.requestPrefixFingerprint}；请显式 restart-from-version`,
    );
  }
  return state;
}

export interface CompactionRowPartition {
  readonly retainedRows: NodeMessageRow[];
  readonly archivedRows: NodeMessageRow[];
  /** Archived committed seq coverage; null when no committed row was archived. */
  readonly archivedCoversSeq: ArchivedCoversSeq | null;
}

/** Splits epoch rows into the retained tail and the archived remainder. */
export function partitionCompactionRows(
  rows: readonly NodeMessageRow[],
  retainedFromSeq: number,
): CompactionRowPartition {
  const retainedRows = rows.filter(
    (row) => row.seq >= retainedFromSeq && row.status === 'committed',
  );
  const retainedIds = new Set(retainedRows.map((row) => row.id));
  const archivedRows = rows.filter((row) => !retainedIds.has(row.id));
  const archivedCommittedRows = archivedRows.filter((row) => row.status === 'committed');
  const archivedCoversSeq: ArchivedCoversSeq | null =
    archivedCommittedRows.length > 0
      ? {
          fromSeq: Math.min(...archivedCommittedRows.map((row) => row.seq)),
          toSeq: Math.max(...archivedCommittedRows.map((row) => row.seq)),
        }
      : null;
  return { retainedRows, archivedRows, archivedCoversSeq };
}

export interface CompactionSummaryOwner {
  readonly executionKey: string;
  readonly attemptKey: string;
  readonly attempt: number;
}

/** Picks the attempt that owns the summary row: last retained row of another attempt, else the last retained row. */
export function selectCompactionSummaryOwner(
  retainedRows: readonly NodeMessageRow[],
  fallback: Pick<CompactContextParams, 'executionKey' | 'attemptKey' | 'attempt'>,
): CompactionSummaryOwner {
  const lastRetained = retainedRows[retainedRows.length - 1];
  const summaryOwner =
    [...retainedRows].reverse().find((row) => row.attemptKey !== fallback.attemptKey) ?? lastRetained;
  return {
    executionKey: summaryOwner?.executionKey ?? fallback.executionKey,
    attemptKey: summaryOwner?.attemptKey ?? fallback.attemptKey,
    attempt: summaryOwner?.attempt ?? fallback.attempt,
  };
}
