import {
  CallUsageSchema,
  ContextSnapshotSchema,
  UsageSummarySchema,
} from '@cra2/protocol';
import { and, asc, desc, eq, sql, type SQL } from 'drizzle-orm';
import { summarizeUsageEntries } from '../util/usage-summary.js';
import { makeId } from '../util/id.js';
import { StorageError } from '../storage/errors.js';
import { callUsageTable, contextSnapshotsTable } from '../storage/schema.js';
import { rowToCallUsage, rowToSnapshot } from './store-rows.js';
import type { SessionStoreContext } from './store-context.js';
import type { SessionStore } from './store.js';
import type { CallUsageRecord, ContextSnapshotRecord } from './types.js';

export type SessionStoreUsageSnapshotsSlice = Pick<
  SessionStore,
  | 'recordCallUsage'
  | 'listCallUsage'
  | 'summarizeUsage'
  | 'latestCallUsage'
  | 'createSnapshot'
  | 'listSnapshots'
  | 'latestSnapshot'
>;

export function createSessionStoreUsageSnapshots(
  ctx: SessionStoreContext,
): SessionStoreUsageSnapshotsSlice {
  const { database, orm, sqlite } = ctx;

  return {
    async recordCallUsage(input) {
      return database.writeTransaction(() => {
        ctx.requireSessionExists(input.sessionId);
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
      return UsageSummarySchema.parse(summarizeUsageEntries(rows));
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
        ctx.requireSessionExists(input.sessionId);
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
}
