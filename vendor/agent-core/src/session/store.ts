import {
  CallUsageRecordSchema,
  CallUsageSchema,
  ContextSnapshotSchema,
  DURABLE_EVENT_PAYLOAD_SCHEMAS,
  DurableEventTypeSchema,
  MessageContentSchema,
  MessageKindSchema,
  MessageRoleSchema,
  ModelUsageSummarySchema,
  PermissionModeSchema,
  RunErrorSchema,
  RunKindSchema,
  RunStatusSchema,
  SessionStatusSchema,
  ToolCallSchema,
  TurnStatusSchema,
  UsageSummarySchema,
  type CallUsageRecord as ProtocolCallUsageRecord,
  type DurableEventType,
  type UsageSummary,
} from '@cra2/protocol';
import { and, asc, desc, eq, sql, type SQL } from 'drizzle-orm';
import { makeId } from '../util/id.js';
import type { StorageDatabase } from '../storage/database.js';
import { StorageError } from '../storage/errors.js';
import {
  callUsageTable,
  contextSnapshotsTable,
  eventsTable,
  messagesTable,
  runsTable,
  sessionsTable,
  turnsTable,
} from '../storage/schema.js';
import type {
  AppendEventInput,
  AppendMessageInput,
  CallUsageRecord,
  ContextSnapshotRecord,
  CreateContextSnapshotInput,
  CreateSessionInput,
  EventRecord,
  MessageRecord,
  RecordCallUsageInput,
  RunRecord,
  SessionContextStatePatch,
  SessionPatch,
  SessionRecord,
  TurnRecord,
} from './types.js';

const INTERNAL_KINDS = new Set([
  'internal_status',
  'internal_memory',
  'internal_environment',
  'internal_summary',
]);

type SessionRow = typeof sessionsTable.$inferSelect;
type MessageRow = typeof messagesTable.$inferSelect;
type TurnRow = typeof turnsTable.$inferSelect;
type RunRow = typeof runsTable.$inferSelect;
type EventRow = typeof eventsTable.$inferSelect;
type CallUsageRow = typeof callUsageTable.$inferSelect;
type SnapshotRow = typeof contextSnapshotsTable.$inferSelect;

function parseJson(raw: string | null, field: string): unknown {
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

function rowToSession(row: SessionRow): SessionRecord {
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

function rowToMessage(row: MessageRow): MessageRecord {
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

function rowToTurn(row: TurnRow): TurnRecord {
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

function rowToRun(row: RunRow): RunRecord {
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

function rowToEvent(row: EventRow): EventRecord {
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

function rowToCallUsage(row: CallUsageRow): CallUsageRecord {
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
  return parsed.data as ProtocolCallUsageRecord;
}

function rowToSnapshot(row: SnapshotRow): ContextSnapshotRecord {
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

/** Storage port for sessions, messages, turns, runs, durable events, usage and snapshots. */
export interface SessionStore {
  createSession(input: CreateSessionInput): Promise<SessionRecord>;
  getSession(id: string): SessionRecord | undefined;
  listSessions(filter?: { workspaceId?: string; includeArchived?: boolean }): SessionRecord[];
  updateSession(id: string, patch: SessionPatch): Promise<SessionRecord | undefined>;
  updateContextState(id: string, patch: SessionContextStatePatch): Promise<SessionRecord | undefined>;
  deleteSession(id: string): Promise<boolean>;

  appendMessage(input: AppendMessageInput): Promise<MessageRecord>;
  getMessage(id: string): MessageRecord | undefined;
  listMessages(
    sessionId: string,
    options?: { epoch?: number; turnId?: string; afterSeq?: number; limit?: number },
  ): MessageRecord[];

  createTurn(input: {
    id?: string;
    sessionId: string;
    runId?: string;
    userMessageId?: string;
    clientMessageId?: string;
    status?: TurnRecord['status'];
  }): Promise<TurnRecord>;
  getTurn(id: string): TurnRecord | undefined;
  getTurnByClientMessageId(sessionId: string, clientMessageId: string): TurnRecord | undefined;
  listTurns(sessionId: string): TurnRecord[];
  updateTurn(
    id: string,
    patch: { runId?: string | null; status?: TurnRecord['status']; finishedAt?: string | null; userMessageId?: string },
  ): Promise<TurnRecord | undefined>;

  createRun(input: {
    id?: string;
    sessionId: string;
    kind: RunRecord['kind'];
    model: string;
    permissionMode: RunRecord['permissionMode'];
    status?: RunRecord['status'];
  }): Promise<RunRecord>;
  getRun(id: string): RunRecord | undefined;
  listRuns(sessionId: string): RunRecord[];
  findRunningRun(sessionId: string): RunRecord | undefined;
  updateRun(
    id: string,
    patch: {
      status?: RunRecord['status'];
      finishedAt?: string | null;
      usageSummary?: UsageSummary;
      error?: RunRecord['error'];
    },
  ): Promise<RunRecord | undefined>;

  appendEvent(sessionId: string, input: AppendEventInput): Promise<EventRecord>;
  listEvents(
    sessionId: string,
    options?: { afterSeq?: number; runId?: string; limit?: number },
  ): EventRecord[];

  recordCallUsage(input: RecordCallUsageInput): Promise<CallUsageRecord>;
  listCallUsage(sessionId: string, options?: { runId?: string }): CallUsageRecord[];
  summarizeUsage(filter: { sessionId?: string; runId?: string }): UsageSummary;
  latestCallUsage(sessionId: string): CallUsageRecord | undefined;

  createSnapshot(input: CreateContextSnapshotInput): Promise<ContextSnapshotRecord>;
  listSnapshots(sessionId: string): ContextSnapshotRecord[];
  latestSnapshot(sessionId: string, epoch?: number): ContextSnapshotRecord | undefined;
}

/** Validates and serializes a durable event payload, throwing `invalid_data` on mismatch. */
export function validateEventPayload(type: DurableEventType, data: unknown): unknown {
  const schema = DURABLE_EVENT_PAYLOAD_SCHEMAS[type];
  if (schema === undefined) {
    throw new StorageError(`未知的 durable 事件类型：${String(type)}`, 'invalid_data');
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new StorageError(`事件 ${type} 数据校验失败：${parsed.error.message}`, 'invalid_data');
  }
  return parsed.data;
}

/** SQLite-backed session store. Writes are serialized through the single writer. */
export function createSessionStore(database: StorageDatabase): SessionStore {
  const { orm, sqlite } = database;

  function selectSession(id: string): SessionRecord | undefined {
    const row = orm.select().from(sessionsTable).where(eq(sessionsTable.id, id)).get();
    return row === undefined ? undefined : rowToSession(row);
  }

  const store: SessionStore = {
    async createSession(input) {
      return database.writeTransaction(() => {
        const modelRef = input.modelRef.trim();
        if (modelRef === '') {
          throw new StorageError('会话 modelRef 不能为空', 'invalid_data');
        }
        const permissionMode = PermissionModeSchema.parse(input.permissionMode ?? 'ask');
        const status = SessionStatusSchema.parse(input.status ?? 'active');
        const now = database.now();
        const record: SessionRecord = {
          id: input.id ?? makeId('sess'),
          ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
          title: input.title?.trim() ?? '',
          modelRef,
          permissionMode,
          status,
          createdAt: now,
          updatedAt: now,
          archived: false,
          contextEpoch: input.contextEpoch ?? 0,
        };
        orm
          .insert(sessionsTable)
          .values({
            id: record.id,
            workspaceId: record.workspaceId ?? null,
            title: record.title,
            modelRef: record.modelRef,
            permissionMode: record.permissionMode,
            status: record.status,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
            archived: 0,
            staticPrefixFingerprint: null,
            contextEpoch: record.contextEpoch,
            maxContextTokens: null,
            systemPrompt: null,
            toolsCanonicalJson: null,
            lastRequestStaticPrefixFingerprint: null,
            lastRequestPrefixFingerprint: null,
            lastRequestHistoryJson: null,
            lastRequestEpoch: null,
          })
          .run();
        return record;
      });
    },

    getSession(id) {
      return selectSession(id);
    },

    listSessions(filter = {}) {
      const conditions: SQL[] = [];
      if (filter.workspaceId !== undefined) {
        conditions.push(eq(sessionsTable.workspaceId, filter.workspaceId));
      }
      if (filter.includeArchived !== true) {
        conditions.push(eq(sessionsTable.archived, 0));
      }
      const base = orm.select().from(sessionsTable);
      const rows =
        conditions.length === 0
          ? base.orderBy(desc(sessionsTable.updatedAt)).all()
          : base
              .where(conditions.length === 1 ? conditions[0] : and(...conditions))
              .orderBy(desc(sessionsTable.updatedAt))
              .all();
      return rows.map(rowToSession);
    },

    async updateSession(id, patch) {
      return database.writeTransaction(() => {
        const existing = selectSession(id);
        if (existing === undefined) {
          return undefined;
        }
        const now = database.now();
        const values: Partial<typeof sessionsTable.$inferInsert> = { updatedAt: now };
        if (patch.workspaceId !== undefined) {
          values.workspaceId = patch.workspaceId;
        }
        if (patch.title !== undefined) {
          values.title = patch.title;
        }
        if (patch.modelRef !== undefined) {
          const modelRef = patch.modelRef.trim();
          if (modelRef === '') {
            throw new StorageError('会话 modelRef 不能为空', 'invalid_data');
          }
          values.modelRef = modelRef;
        }
        if (patch.permissionMode !== undefined) {
          values.permissionMode = PermissionModeSchema.parse(patch.permissionMode);
        }
        if (patch.status !== undefined) {
          values.status = SessionStatusSchema.parse(patch.status);
        }
        if (patch.archived !== undefined) {
          values.archived = patch.archived ? 1 : 0;
        }
        if (patch.maxContextTokens !== undefined) {
          if (patch.maxContextTokens !== null) {
            if (!Number.isInteger(patch.maxContextTokens) || patch.maxContextTokens <= 0) {
              throw new StorageError('maxContextTokens 必须为正整数', 'invalid_data');
            }
          }
          values.maxContextTokens = patch.maxContextTokens;
        }
        if (patch.memoryExtractedAt !== undefined) {
          values.memoryExtractedAt = patch.memoryExtractedAt;
        }
        orm.update(sessionsTable).set(values).where(eq(sessionsTable.id, id)).run();
        return selectSession(id);
      });
    },

    async updateContextState(id, patch) {
      return database.writeTransaction(() => {
        const existing = selectSession(id);
        if (existing === undefined) {
          return undefined;
        }
        const values: Partial<typeof sessionsTable.$inferInsert> = {};
        if (patch.staticPrefixFingerprint !== undefined) {
          values.staticPrefixFingerprint = patch.staticPrefixFingerprint;
        }
        if (patch.contextEpoch !== undefined) {
          values.contextEpoch = patch.contextEpoch;
        }
        if (patch.systemPrompt !== undefined) {
          values.systemPrompt = patch.systemPrompt;
        }
        if (patch.toolsCanonicalJson !== undefined) {
          values.toolsCanonicalJson = patch.toolsCanonicalJson;
        }
        if (patch.lastRequestStaticPrefixFingerprint !== undefined) {
          values.lastRequestStaticPrefixFingerprint = patch.lastRequestStaticPrefixFingerprint;
        }
        if (patch.lastRequestPrefixFingerprint !== undefined) {
          values.lastRequestPrefixFingerprint = patch.lastRequestPrefixFingerprint;
        }
        if (patch.lastRequestHistoryJson !== undefined) {
          values.lastRequestHistoryJson = patch.lastRequestHistoryJson;
        }
        if (patch.lastRequestEpoch !== undefined) {
          values.lastRequestEpoch = patch.lastRequestEpoch;
        }
        if (Object.keys(values).length === 0) {
          return existing;
        }
        orm.update(sessionsTable).set(values).where(eq(sessionsTable.id, id)).run();
        return selectSession(id);
      });
    },

    async deleteSession(id) {
      return database.writeTransaction(() => {
        const existing = selectSession(id);
        if (existing === undefined) {
          return false;
        }
        for (const table of [
          'messages',
          'turns',
          'runs',
          'events',
          'call_usage',
          'context_snapshots',
          'approvals',
          'file_snapshots',
          'patch_journal',
          'reviews',
        ]) {
          sqlite.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(id);
        }
        sqlite.prepare('DELETE FROM sessions WHERE id = ?').run(id);
        return true;
      });
    },

    async appendMessage(input) {
      return database.writeTransaction(() => {
        const session = selectSession(input.sessionId);
        if (session === undefined) {
          throw new StorageError(`会话不存在：${input.sessionId}`, 'not_found');
        }
        const kind = MessageKindSchema.parse(input.kind);
        const internal = input.internal ?? INTERNAL_KINDS.has(kind);
        const defaultRole =
          kind === 'user' || INTERNAL_KINDS.has(kind) ? 'user' : kind === 'assistant' ? 'assistant' : 'tool';
        const role = MessageRoleSchema.parse(input.role ?? defaultRole);
        if (internal && role !== 'user') {
          throw new StorageError('内部注入消息必须使用 user 角色', 'invalid_data');
        }
        if (input.toolCalls !== undefined) {
          ToolCallSchema.array().parse(input.toolCalls);
        }
        const seqRow = sqlite
          .prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM messages WHERE session_id = ?')
          .get(input.sessionId) as { maxSeq: number };
        const record: MessageRecord = {
          id: input.id ?? makeId('msg'),
          sessionId: input.sessionId,
          seq: seqRow.maxSeq + 1,
          role,
          kind,
          content: input.content,
          ...(input.toolCalls !== undefined ? { toolCalls: input.toolCalls } : {}),
          ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
          internal,
          ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
          epoch: input.epoch ?? session.contextEpoch,
          ...(input.coversSeqStart !== undefined ? { coversSeqStart: input.coversSeqStart } : {}),
          ...(input.coversSeqEnd !== undefined ? { coversSeqEnd: input.coversSeqEnd } : {}),
          createdAt: database.now(),
        };
        orm
          .insert(messagesTable)
          .values({
            id: record.id,
            sessionId: record.sessionId,
            seq: record.seq,
            role: record.role,
            kind: record.kind,
            contentJson: JSON.stringify({ text: record.content }),
            toolCallsJson: record.toolCalls === undefined ? null : JSON.stringify(record.toolCalls),
            toolCallId: record.toolCallId ?? null,
            internal: record.internal ? 1 : 0,
            turnId: record.turnId ?? null,
            epoch: record.epoch,
            coversSeqStart: record.coversSeqStart ?? null,
            coversSeqEnd: record.coversSeqEnd ?? null,
            createdAt: record.createdAt,
          })
          .run();
        return record;
      });
    },

    getMessage(id) {
      const row = orm.select().from(messagesTable).where(eq(messagesTable.id, id)).get();
      return row === undefined ? undefined : rowToMessage(row);
    },

    listMessages(sessionId, options = {}) {
      const conditions: SQL[] = [eq(messagesTable.sessionId, sessionId)];
      if (options.epoch !== undefined) {
        conditions.push(eq(messagesTable.epoch, options.epoch));
      }
      if (options.turnId !== undefined) {
        conditions.push(eq(messagesTable.turnId, options.turnId));
      }
      const rows = orm
        .select()
        .from(messagesTable)
        .where(and(...conditions))
        .orderBy(asc(messagesTable.seq))
        .all()
        .map(rowToMessage);
      let result = rows;
      if (options.afterSeq !== undefined) {
        result = result.filter((message) => message.seq > (options.afterSeq ?? 0));
      }
      if (options.limit !== undefined) {
        result = result.slice(0, options.limit);
      }
      return result;
    },

    async createTurn(input) {
      return database.writeTransaction(() => {
        if (selectSession(input.sessionId) === undefined) {
          throw new StorageError(`会话不存在：${input.sessionId}`, 'not_found');
        }
        if (input.clientMessageId !== undefined) {
          const existing = store.getTurnByClientMessageId(input.sessionId, input.clientMessageId);
          if (existing !== undefined) {
            throw new StorageError(`clientMessageId 已存在：${input.clientMessageId}`, 'conflict');
          }
        }
        const record: TurnRecord = {
          id: input.id ?? makeId('turn'),
          sessionId: input.sessionId,
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
          ...(input.userMessageId !== undefined ? { userMessageId: input.userMessageId } : {}),
          ...(input.clientMessageId !== undefined ? { clientMessageId: input.clientMessageId } : {}),
          status: TurnStatusSchema.parse(input.status ?? 'running'),
          createdAt: database.now(),
        };
        orm
          .insert(turnsTable)
          .values({
            id: record.id,
            sessionId: record.sessionId,
            runId: record.runId ?? null,
            userMessageId: record.userMessageId ?? null,
            clientMessageId: record.clientMessageId ?? null,
            status: record.status,
            createdAt: record.createdAt,
            finishedAt: null,
          })
          .run();
        return record;
      });
    },

    getTurn(id) {
      const row = orm.select().from(turnsTable).where(eq(turnsTable.id, id)).get();
      return row === undefined ? undefined : rowToTurn(row);
    },

    getTurnByClientMessageId(sessionId, clientMessageId) {
      const row = orm
        .select()
        .from(turnsTable)
        .where(and(eq(turnsTable.sessionId, sessionId), eq(turnsTable.clientMessageId, clientMessageId)))
        .get();
      return row === undefined ? undefined : rowToTurn(row);
    },

    listTurns(sessionId) {
      return orm
        .select()
        .from(turnsTable)
        .where(eq(turnsTable.sessionId, sessionId))
        .orderBy(asc(turnsTable.createdAt), sql`rowid`)
        .all()
        .map(rowToTurn);
    },

    async updateTurn(id, patch) {
      return database.writeTransaction(() => {
        const existing = store.getTurn(id);
        if (existing === undefined) {
          return undefined;
        }
        const values: Partial<typeof turnsTable.$inferInsert> = {};
        if (patch.runId !== undefined) {
          values.runId = patch.runId;
        }
        if (patch.status !== undefined) {
          values.status = TurnStatusSchema.parse(patch.status);
        }
        if (patch.finishedAt !== undefined) {
          values.finishedAt = patch.finishedAt;
        }
        if (patch.userMessageId !== undefined) {
          values.userMessageId = patch.userMessageId;
        }
        if (Object.keys(values).length === 0) {
          return existing;
        }
        orm.update(turnsTable).set(values).where(eq(turnsTable.id, id)).run();
        return store.getTurn(id);
      });
    },

    async createRun(input) {
      return database.writeTransaction(() => {
        if (selectSession(input.sessionId) === undefined) {
          throw new StorageError(`会话不存在：${input.sessionId}`, 'not_found');
        }
        const record: RunRecord = {
          id: input.id ?? makeId('run'),
          sessionId: input.sessionId,
          kind: RunKindSchema.parse(input.kind),
          status: RunStatusSchema.parse(input.status ?? 'running'),
          model: input.model,
          startedAt: database.now(),
          permissionMode: PermissionModeSchema.parse(input.permissionMode),
        };
        orm
          .insert(runsTable)
          .values({
            id: record.id,
            sessionId: record.sessionId,
            kind: record.kind,
            status: record.status,
            model: record.model,
            startedAt: record.startedAt,
            finishedAt: null,
            usageJson: null,
            errorJson: null,
            permissionMode: record.permissionMode,
          })
          .run();
        return record;
      });
    },

    getRun(id) {
      const row = orm.select().from(runsTable).where(eq(runsTable.id, id)).get();
      return row === undefined ? undefined : rowToRun(row);
    },

    listRuns(sessionId) {
      return orm
        .select()
        .from(runsTable)
        .where(eq(runsTable.sessionId, sessionId))
        .orderBy(asc(runsTable.startedAt), sql`rowid`)
        .all()
        .map(rowToRun);
    },

    findRunningRun(sessionId) {
      const row = orm
        .select()
        .from(runsTable)
        .where(and(eq(runsTable.sessionId, sessionId), eq(runsTable.status, 'running')))
        .orderBy(asc(runsTable.startedAt))
        .get();
      return row === undefined ? undefined : rowToRun(row);
    },

    async updateRun(id, patch) {
      return database.writeTransaction(() => {
        const existing = store.getRun(id);
        if (existing === undefined) {
          return undefined;
        }
        const values: Partial<typeof runsTable.$inferInsert> = {};
        if (patch.status !== undefined) {
          values.status = RunStatusSchema.parse(patch.status);
        }
        if (patch.finishedAt !== undefined) {
          values.finishedAt = patch.finishedAt;
        }
        if (patch.usageSummary !== undefined) {
          values.usageJson = JSON.stringify(UsageSummarySchema.parse(patch.usageSummary));
        }
        if (patch.error !== undefined) {
          values.errorJson = JSON.stringify(RunErrorSchema.parse(patch.error));
        }
        if (Object.keys(values).length === 0) {
          return existing;
        }
        orm.update(runsTable).set(values).where(eq(runsTable.id, id)).run();
        return store.getRun(id);
      });
    },

    async appendEvent(sessionId, input) {
      return database.writeTransaction(() => {
        if (selectSession(sessionId) === undefined) {
          throw new StorageError(`会话不存在：${sessionId}`, 'not_found');
        }
        const type = DurableEventTypeSchema.parse(input.type);
        const data = validateEventPayload(type, input.data);
        const seqRow = sqlite
          .prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM events WHERE session_id = ?')
          .get(sessionId) as { maxSeq: number };
        const record: EventRecord = {
          id: makeId('evt'),
          seq: seqRow.maxSeq + 1,
          ts: database.now(),
          sessionId,
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
          type,
          data,
        };
        orm
          .insert(eventsTable)
          .values({
            id: record.id,
            sessionId: record.sessionId,
            runId: record.runId ?? null,
            seq: record.seq,
            type: record.type,
            dataJson: JSON.stringify(record.data ?? null),
            createdAt: record.ts,
          })
          .run();
        return record;
      });
    },

    listEvents(sessionId, options = {}) {
      const conditions: SQL[] = [eq(eventsTable.sessionId, sessionId)];
      if (options.runId !== undefined) {
        conditions.push(eq(eventsTable.runId, options.runId));
      }
      const rows = orm
        .select()
        .from(eventsTable)
        .where(and(...conditions))
        .orderBy(asc(eventsTable.seq))
        .all()
        .map(rowToEvent);
      let result = rows;
      if (options.afterSeq !== undefined) {
        result = result.filter((event) => event.seq > (options.afterSeq ?? 0));
      }
      if (options.limit !== undefined) {
        result = result.slice(0, options.limit);
      }
      return result;
    },

    async recordCallUsage(input) {
      return database.writeTransaction(() => {
        if (selectSession(input.sessionId) === undefined) {
          throw new StorageError(`会话不存在：${input.sessionId}`, 'not_found');
        }
        const usageParsed = CallUsageSchema.safeParse(input.usage);
        if (!usageParsed.success) {
          throw new StorageError(`用量数据校验失败：${usageParsed.error.message}`, 'invalid_data');
        }
        if (
          input.callIndex !== undefined &&
          (!Number.isInteger(input.callIndex) || input.callIndex < 0)
        ) {
          throw new StorageError('callIndex 必须为非负整数', 'invalid_data');
        }
        const usage = usageParsed.data;
        const callIndex =
          input.callIndex ??
          (
            sqlite
              .prepare('SELECT COALESCE(MAX(call_index) + 1, 0) AS nextIndex FROM call_usage WHERE session_id = ?')
              .get(input.sessionId) as { nextIndex: number }
          ).nextIndex;
        const record: CallUsageRecord = {
          id: makeId('cu'),
          sessionId: input.sessionId,
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
          callIndex,
          model: input.model,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          ...(usage.cachedTokens !== undefined ? { cachedTokens: usage.cachedTokens } : {}),
          ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
          ...(usage.cacheHitRate !== undefined ? { cacheHitRate: usage.cacheHitRate } : {}),
          ...(input.staticPrefixFingerprint !== undefined
            ? { staticPrefixFingerprint: input.staticPrefixFingerprint }
            : {}),
          ...(input.requestPrefixFingerprint !== undefined
            ? { requestPrefixFingerprint: input.requestPrefixFingerprint }
            : {}),
          ...(input.contextEpoch !== undefined ? { contextEpoch: input.contextEpoch } : {}),
          ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
          ...(input.finishReason !== undefined ? { finishReason: input.finishReason } : {}),
          ...(input.toolCallCount !== undefined ? { toolCallCount: input.toolCallCount } : {}),
          createdAt: database.now(),
        };
        orm
          .insert(callUsageTable)
          .values({
            id: record.id,
            sessionId: record.sessionId,
            runId: record.runId ?? null,
            callIndex: record.callIndex,
            model: record.model,
            inputTokens: record.inputTokens,
            outputTokens: record.outputTokens,
            cachedTokens: record.cachedTokens ?? null,
            reasoningTokens: record.reasoningTokens ?? null,
            cacheHitRate: record.cacheHitRate ?? null,
            staticPrefixFingerprint: record.staticPrefixFingerprint ?? null,
            requestPrefixFingerprint: record.requestPrefixFingerprint ?? null,
            contextEpoch: record.contextEpoch ?? null,
            durationMs: record.durationMs ?? null,
            finishReason: record.finishReason ?? null,
            toolCallCount: record.toolCallCount ?? null,
            createdAt: record.createdAt,
          })
          .run();
        return record;
      });
    },

    listCallUsage(sessionId, options = {}) {
      const conditions: SQL[] = [eq(callUsageTable.sessionId, sessionId)];
      if (options.runId !== undefined) {
        conditions.push(eq(callUsageTable.runId, options.runId));
      }
      return orm
        .select()
        .from(callUsageTable)
        .where(conditions.length === 1 ? conditions[0] : and(...conditions))
        .orderBy(asc(callUsageTable.callIndex), sql`rowid`)
        .all()
        .map(rowToCallUsage);
    },

    summarizeUsage(filter) {
      const conditions: SQL[] = [];
      if (filter.sessionId !== undefined) {
        conditions.push(eq(callUsageTable.sessionId, filter.sessionId));
      }
      if (filter.runId !== undefined) {
        conditions.push(eq(callUsageTable.runId, filter.runId));
      }
      const base = orm.select().from(callUsageTable);
      const rows = (
        conditions.length === 0
          ? base
          : base.where(conditions.length === 1 ? conditions[0] : and(...conditions))
      )
        .orderBy(asc(callUsageTable.createdAt))
        .all()
        .map(rowToCallUsage);

      let inputTokens = 0;
      let outputTokens = 0;
      let cachedTokens = 0;
      let hasCached = false;
      let cachedInputTokens = 0;
      let reasoningTokens = 0;
      let hasReasoning = false;
      const byModel = new Map<
        string,
        { calls: number; inputTokens: number; outputTokens: number; cachedTokens: number; cachedInput: number; hasCached: boolean }
      >();
      for (const row of rows) {
        inputTokens += row.inputTokens;
        outputTokens += row.outputTokens;
        if (row.cachedTokens !== undefined) {
          cachedTokens += row.cachedTokens;
          cachedInputTokens += row.inputTokens;
          hasCached = true;
        }
        if (row.reasoningTokens !== undefined) {
          reasoningTokens += row.reasoningTokens;
          hasReasoning = true;
        }
        const entry = byModel.get(row.model) ?? {
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          cachedInput: 0,
          hasCached: false,
        };
        entry.calls += 1;
        entry.inputTokens += row.inputTokens;
        entry.outputTokens += row.outputTokens;
        if (row.cachedTokens !== undefined) {
          entry.cachedTokens += row.cachedTokens;
          entry.cachedInput += row.inputTokens;
          entry.hasCached = true;
        }
        byModel.set(row.model, entry);
      }
      const summaryByModel: Record<string, ReturnType<typeof ModelUsageSummarySchema.parse>> = {};
      for (const [model, entry] of byModel) {
        summaryByModel[model] = ModelUsageSummarySchema.parse({
          calls: entry.calls,
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
          ...(entry.hasCached ? { cachedTokens: entry.cachedTokens } : {}),
          ...(entry.hasCached && entry.cachedInput > 0
            ? { cacheHitRate: Math.min(1, entry.cachedTokens / entry.cachedInput) }
            : {}),
        });
      }
      const summary: UsageSummary = {
        calls: rows.length,
        inputTokens,
        outputTokens,
        ...(hasCached ? { cachedTokens } : {}),
        ...(hasCached && cachedInputTokens > 0
          ? { cacheHitRate: Math.min(1, cachedTokens / cachedInputTokens) }
          : {}),
        ...(hasReasoning ? { reasoningTokens } : {}),
        ...(rows.length > 0 ? { byModel: summaryByModel } : {}),
      };
      return UsageSummarySchema.parse(summary);
    },

    latestCallUsage(sessionId) {
      const row = orm
        .select()
        .from(callUsageTable)
        .where(eq(callUsageTable.sessionId, sessionId))
        .orderBy(desc(callUsageTable.callIndex))
        .get();
      return row === undefined ? undefined : rowToCallUsage(row);
    },

    async createSnapshot(input) {
      return database.writeTransaction(() => {
        if (selectSession(input.sessionId) === undefined) {
          throw new StorageError(`会话不存在：${input.sessionId}`, 'not_found');
        }
        const record: ContextSnapshotRecord = {
          id: makeId('cs'),
          sessionId: input.sessionId,
          epoch: input.epoch,
          ...(input.summaryMessageId !== undefined ? { summaryMessageId: input.summaryMessageId } : {}),
          ...(input.retainedFromSeq !== undefined ? { retainedFromSeq: input.retainedFromSeq } : {}),
          coversSeqStart: input.coversSeqStart,
          coversSeqEnd: input.coversSeqEnd,
          tokensBefore: input.tokensBefore,
          tokensAfter: input.tokensAfter,
          summaryTokens: input.summaryTokens,
          createdAt: database.now(),
        };
        const snapshotParsed = ContextSnapshotSchema.safeParse(record);
        if (!snapshotParsed.success) {
          throw new StorageError(`上下文快照校验失败：${snapshotParsed.error.message}`, 'invalid_data');
        }
        orm
          .insert(contextSnapshotsTable)
          .values({
            id: record.id,
            sessionId: record.sessionId,
            epoch: record.epoch,
            summaryMessageId: record.summaryMessageId ?? null,
            retainedFromSeq: record.retainedFromSeq ?? null,
            coversSeqStart: record.coversSeqStart,
            coversSeqEnd: record.coversSeqEnd,
            tokensBefore: record.tokensBefore,
            tokensAfter: record.tokensAfter,
            summaryTokens: record.summaryTokens,
            createdAt: record.createdAt,
          })
          .run();
        return record;
      });
    },

    listSnapshots(sessionId) {
      return orm
        .select()
        .from(contextSnapshotsTable)
        .where(eq(contextSnapshotsTable.sessionId, sessionId))
        .orderBy(asc(contextSnapshotsTable.epoch), sql`rowid`)
        .all()
        .map(rowToSnapshot);
    },

    latestSnapshot(sessionId, epoch) {
      const conditions: SQL[] = [eq(contextSnapshotsTable.sessionId, sessionId)];
      if (epoch !== undefined) {
        conditions.push(eq(contextSnapshotsTable.epoch, epoch));
      }
      const row = orm
        .select()
        .from(contextSnapshotsTable)
        .where(and(...conditions))
        .orderBy(desc(contextSnapshotsTable.epoch), desc(contextSnapshotsTable.createdAt), desc(sql`rowid`))
        .get();
      return row === undefined ? undefined : rowToSnapshot(row);
    },
  };
  return store;
}

