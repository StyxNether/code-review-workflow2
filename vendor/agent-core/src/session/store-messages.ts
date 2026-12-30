import {
  DurableEventTypeSchema,
  MessageKindSchema,
  MessageRoleSchema,
  ToolCallSchema,
} from '@cra2/protocol';
import { and, asc, eq, type SQL } from 'drizzle-orm';
import { makeId } from '../util/id.js';
import { StorageError } from '../storage/errors.js';
import { eventsTable, messagesTable } from '../storage/schema.js';
import { rowToEvent, rowToMessage } from './store-rows.js';
import type { SessionStoreContext } from './store-context.js';
import type { SessionStore } from './store.js';
import { validateEventPayload } from './store-validation.js';
import type { EventRecord, MessageRecord } from './types.js';

const INTERNAL_KINDS = new Set([
  'internal_status',
  'internal_memory',
  'internal_environment',
  'internal_summary',
]);

export type SessionStoreMessagesSlice = Pick<
  SessionStore,
  'appendMessage' | 'getMessage' | 'listMessages' | 'appendEvent' | 'listEvents'
>;

export function createSessionStoreMessages(ctx: SessionStoreContext): SessionStoreMessagesSlice {
  const { database, orm, sqlite } = ctx;

  return {
    async appendMessage(input) {
      return database.writeTransaction(() => {
        const session = ctx.selectSession(input.sessionId);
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

    async appendEvent(sessionId, input) {
      return database.writeTransaction(() => {
        ctx.requireSessionExists(sessionId);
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
  };
}
