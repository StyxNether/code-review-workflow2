import {
  ReviewKindSchema,
  ReviewRecordSchema,
  ReviewResultSchema,
  ReviewTargetSchema,
  type ReviewKind,
  type ReviewRecord,
  type ReviewResult,
  type ReviewTarget,
} from '@cra2/protocol';
import { and, asc, desc, eq, sql, type SQL } from 'drizzle-orm';
import type { StorageDatabase } from '../storage/database.js';
import { StorageError } from '../storage/errors.js';
import { reviewsTable } from '../storage/schema.js';
import { makeId } from '../util/id.js';

export interface CreateReviewInput {
  id?: string;
  runId: string;
  sessionId: string;
  workspaceId?: string;
  kind: ReviewKind;
  target: ReviewTarget;
  result: ReviewResult;
  reportPath?: string;
}

export interface ReviewFilter {
  sessionId?: string;
  runId?: string;
  kind?: ReviewKind;
}

/** Storage port for persisted review results (Design §10.3 / §11.1). */
export interface ReviewStore {
  create(input: CreateReviewInput): Promise<ReviewRecord>;
  get(id: string): ReviewRecord | undefined;
  getByRunId(runId: string): ReviewRecord | undefined;
  list(filter?: ReviewFilter): ReviewRecord[];
}

type ReviewRow = typeof reviewsTable.$inferSelect;

function parseJson(raw: string, field: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new StorageError(
      `审查记录字段 ${field} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
      'invalid_data',
      { cause: error },
    );
  }
}

function rowToRecord(row: ReviewRow): ReviewRecord {
  const candidate: Record<string, unknown> = {
    id: row.id,
    runId: row.runId,
    sessionId: row.sessionId,
    kind: row.kind,
    target: parseJson(row.targetJson, 'target_json'),
    result: parseJson(row.resultJson, 'result_json'),
    createdAt: row.createdAt,
  };
  if (row.workspaceId !== null) candidate.workspaceId = row.workspaceId;
  if (row.reportPath !== null) candidate.reportPath = row.reportPath;
  const parsed = ReviewRecordSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new StorageError(`审查记录 ${row.id} 校验失败：${parsed.error.message}`, 'invalid_data');
  }
  return parsed.data;
}

/** SQLite-backed review store; writes are serialized through the single writer. */
export function createReviewStore(database: StorageDatabase): ReviewStore {
  const { orm } = database;

  const store: ReviewStore = {
    async create(input) {
      return database.writeTransaction(() => {
        const runId = input.runId.trim();
        const sessionId = input.sessionId.trim();
        if (runId === '' || sessionId === '') {
          throw new StorageError('审查记录需要非空的 runId 与 sessionId', 'invalid_data');
        }
        const kind = ReviewKindSchema.parse(input.kind);
        const target = ReviewTargetSchema.parse(input.target);
        const result = ReviewResultSchema.parse(input.result);
        const record: ReviewRecord = {
          id: input.id ?? makeId('rev'),
          runId,
          sessionId,
          ...(input.workspaceId !== undefined && input.workspaceId.trim() !== ''
            ? { workspaceId: input.workspaceId }
            : {}),
          kind,
          target,
          result,
          ...(input.reportPath !== undefined && input.reportPath.trim() !== ''
            ? { reportPath: input.reportPath }
            : {}),
          createdAt: database.now(),
        };
        orm
          .insert(reviewsTable)
          .values({
            id: record.id,
            runId: record.runId,
            sessionId: record.sessionId,
            workspaceId: record.workspaceId ?? null,
            kind: record.kind,
            targetJson: JSON.stringify(record.target),
            resultJson: JSON.stringify(record.result),
            reportPath: record.reportPath ?? null,
            createdAt: record.createdAt,
          })
          .run();
        return record;
      });
    },

    get(id) {
      const row = orm.select().from(reviewsTable).where(eq(reviewsTable.id, id)).get();
      return row === undefined ? undefined : rowToRecord(row);
    },

    getByRunId(runId) {
      const row = orm
        .select()
        .from(reviewsTable)
        .where(eq(reviewsTable.runId, runId))
        .orderBy(desc(reviewsTable.createdAt), desc(sql`rowid`))
        .get();
      return row === undefined ? undefined : rowToRecord(row);
    },

    list(filter = {}) {
      const conditions: SQL[] = [];
      if (filter.sessionId !== undefined) conditions.push(eq(reviewsTable.sessionId, filter.sessionId));
      if (filter.runId !== undefined) conditions.push(eq(reviewsTable.runId, filter.runId));
      if (filter.kind !== undefined) conditions.push(eq(reviewsTable.kind, filter.kind));
      const base = orm.select().from(reviewsTable);
      const rows = (
        conditions.length === 0
          ? base
          : base.where(conditions.length === 1 ? conditions[0] : and(...conditions))
      )
        .orderBy(asc(reviewsTable.createdAt), sql`rowid`)
        .all();
      return rows.map(rowToRecord);
    },
  };
  return store;
}
