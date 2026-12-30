import {
  CallUsageRecordSchema,
  ContextSnapshotSchema,
  DurableEventTypeSchema,
  MessageContentSchema,
  MessageKindSchema,
  MessageRoleSchema,
  PermissionModeSchema,
  RunKindSchema,
  RunStatusSchema,
  SessionStatusSchema,
  ToolCallSchema,
  TurnStatusSchema,
  UsageSummarySchema,
} from '@cra2/protocol';
import { StorageError } from '../storage/errors.js';
import type {
  callUsageTable,
  contextSnapshotsTable,
  eventsTable,
  messagesTable,
  runsTable,
  sessionsTable,
  turnsTable,
} from '../storage/schema.js';
import type {
  CallUsageRecord,
  ContextSnapshotRecord,
  EventRecord,
  MessageRecord,
  RunRecord,
  SessionRecord,
  TurnRecord,
} from './types.js';

export type SessionRow = typeof sessionsTable.$inferSelect;
export type MessageRow = typeof messagesTable.$inferSelect;
export type TurnRow = typeof turnsTable.$inferSelect;
export type RunRow = typeof runsTable.$inferSelect;
export type EventRow = typeof eventsTable.$inferSelect;
export type CallUsageRow = typeof callUsageTable.$inferSelect;
export type SnapshotRow = typeof contextSnapshotsTable.$inferSelect;

export function parseJson(raw: string | null, field: string): unknown {
  if (raw === null) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new StorageError(
      `字段 ${field} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
      'invalid_data',
      { cause: error },
    );
  }
}

export function rowToSession(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    ...(row.workspaceId !== null ? { workspaceId: row.workspaceId } : {}),
    title: row.title,
    modelRef: row.modelRef,
    permissionMode: PermissionModeSchema.parse(row.permissionMode),
    status: SessionStatusSchema.parse(row.status),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    archived: row.archived !== 0,
    ...(row.staticPrefixFingerprint !== null ? { staticPrefixFingerprint: row.staticPrefixFingerprint } : {}),
    contextEpoch: row.contextEpoch,
    ...(row.maxContextTokens !== null ? { maxContextTokens: row.maxContextTokens } : {}),
    ...(row.systemPrompt !== null ? { systemPrompt: row.systemPrompt } : {}),
    ...(row.toolsCanonicalJson !== null ? { toolsCanonicalJson: row.toolsCanonicalJson } : {}),
    ...(row.lastRequestStaticPrefixFingerprint !== null
      ? { lastRequestStaticPrefixFingerprint: row.lastRequestStaticPrefixFingerprint }
      : {}),
    ...(row.lastRequestPrefixFingerprint !== null
      ? { lastRequestPrefixFingerprint: row.lastRequestPrefixFingerprint }
      : {}),
    ...(row.lastRequestHistoryJson !== null ? { lastRequestHistoryJson: row.lastRequestHistoryJson } : {}),
    ...(row.lastRequestEpoch !== null ? { lastRequestEpoch: row.lastRequestEpoch } : {}),
    ...(row.memoryExtractedAt !== null ? { memoryExtractedAt: row.memoryExtractedAt } : {}),
  };
}

export function rowToMessage(row: MessageRow): MessageRecord {
  const content = MessageContentSchema.safeParse(parseJson(row.contentJson, 'content_json'));
  if (!content.success) {
    throw new StorageError(`消息 ${row.id} 内容校验失败：${content.error.message}`, 'invalid_data');
  }
  let toolCalls: MessageRecord['toolCalls'];
  if (row.toolCallsJson !== null) {
    const parsed = ToolCallSchema.array().safeParse(parseJson(row.toolCallsJson, 'tool_calls_json'));
    if (!parsed.success) {
      throw new StorageError(`消息 ${row.id} 工具调用校验失败：${parsed.error.message}`, 'invalid_data');
    }
    toolCalls = parsed.data;
  }
  return {
    id: row.id,
    sessionId: row.sessionId,
    seq: row.seq,
    role: MessageRoleSchema.parse(row.role),
    kind: MessageKindSchema.parse(row.kind),
    content: content.data.text,
    ...(toolCalls !== undefined ? { toolCalls } : {}),
    ...(row.toolCallId !== null ? { toolCallId: row.toolCallId } : {}),
    internal: row.internal !== 0,
    ...(row.turnId !== null ? { turnId: row.turnId } : {}),
    epoch: row.epoch,
    ...(row.coversSeqStart !== null ? { coversSeqStart: row.coversSeqStart } : {}),
    ...(row.coversSeqEnd !== null ? { coversSeqEnd: row.coversSeqEnd } : {}),
    createdAt: row.createdAt,
  };
}

export function rowToTurn(row: TurnRow): TurnRecord {
  return {
    id: row.id,
    sessionId: row.sessionId,
    ...(row.runId !== null ? { runId: row.runId } : {}),
    ...(row.userMessageId !== null ? { userMessageId: row.userMessageId } : {}),
    ...(row.clientMessageId !== null ? { clientMessageId: row.clientMessageId } : {}),
    status: TurnStatusSchema.parse(row.status),
    createdAt: row.createdAt,
    ...(row.finishedAt !== null ? { finishedAt: row.finishedAt } : {}),
  };
}

export function rowToRun(row: RunRow): RunRecord {
  const usage =
    row.usageJson !== null ? UsageSummarySchema.safeParse(parseJson(row.usageJson, 'usage_json')) : undefined;
  const error =
    row.errorJson !== null
      ? (parseJson(row.errorJson, 'error_json') as RunRecord['error'])
      : undefined;
  return {
    id: row.id,
    sessionId: row.sessionId,
    kind: RunKindSchema.parse(row.kind),
    status: RunStatusSchema.parse(row.status),
    model: row.model,
    startedAt: row.startedAt,
    ...(row.finishedAt !== null ? { finishedAt: row.finishedAt } : {}),
    ...(usage?.success ? { usageSummary: usage.data } : {}),
    ...(error !== undefined ? { error } : {}),
    permissionMode: PermissionModeSchema.parse(row.permissionMode),
  };
}

export function rowToEvent(row: EventRow): EventRecord {
  const type = DurableEventTypeSchema.parse(row.type);
  const data = parseJson(row.dataJson, 'data_json');
  return {
    id: row.id,
    seq: row.seq,
    ts: row.createdAt,
    sessionId: row.sessionId,
    ...(row.runId !== null ? { runId: row.runId } : {}),
    type,
    data,
  };
}

export function rowToCallUsage(row: CallUsageRow): CallUsageRecord {
  const record: Record<string, unknown> = {
    id: row.id,
    sessionId: row.sessionId,
    callIndex: row.callIndex,
    model: row.model,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    createdAt: row.createdAt,
  };
  if (row.runId !== null) record.runId = row.runId;
  if (row.cachedTokens !== null) record.cachedTokens = row.cachedTokens;
  if (row.reasoningTokens !== null) record.reasoningTokens = row.reasoningTokens;
  if (row.cacheHitRate !== null) record.cacheHitRate = row.cacheHitRate;
  if (row.staticPrefixFingerprint !== null) record.staticPrefixFingerprint = row.staticPrefixFingerprint;
  if (row.requestPrefixFingerprint !== null) record.requestPrefixFingerprint = row.requestPrefixFingerprint;
  if (row.contextEpoch !== null) record.contextEpoch = row.contextEpoch;
  if (row.durationMs !== null) record.durationMs = row.durationMs;
  if (row.finishReason !== null) record.finishReason = row.finishReason;
  if (row.toolCallCount !== null) record.toolCallCount = row.toolCallCount;
  const parsed = CallUsageRecordSchema.safeParse(record);
  if (!parsed.success) {
    throw new StorageError(`用量记录 ${row.id} 校验失败：${parsed.error.message}`, 'invalid_data');
  }
  return parsed.data;
}

export function rowToSnapshot(row: SnapshotRow): ContextSnapshotRecord {
  const candidate: Record<string, unknown> = {
    id: row.id,
    sessionId: row.sessionId,
    epoch: row.epoch,
    coversSeqStart: row.coversSeqStart,
    coversSeqEnd: row.coversSeqEnd,
    tokensBefore: row.tokensBefore,
    tokensAfter: row.tokensAfter,
    summaryTokens: row.summaryTokens,
    createdAt: row.createdAt,
  };
  if (row.summaryMessageId !== null) candidate.summaryMessageId = row.summaryMessageId;
  if (row.retainedFromSeq !== null) candidate.retainedFromSeq = row.retainedFromSeq;
  const parsed = ContextSnapshotSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new StorageError(`上下文快照 ${row.id} 校验失败：${parsed.error.message}`, 'invalid_data');
  }
  return parsed.data;
}
