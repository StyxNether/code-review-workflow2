import path from 'node:path';
import {
  PermissionModeSchema,
  RunErrorSchema,
  RunKindSchema,
  RunStatusSchema,
  SessionStatusSchema,
  TurnStatusSchema,
  UsageSummarySchema,
} from '@cra2/protocol';
import { and, asc, desc, eq, sql, type SQL } from 'drizzle-orm';
import { makeId } from '../util/id.js';
import { StorageError } from '../storage/errors.js';
import {
  cleanupSessionArtifacts,
  collectSessionArtifactCandidates,
  type SessionArtifactCandidates,
} from '../storage/session-artifacts.js';
import { runsTable, sessionsTable, turnsTable } from '../storage/schema.js';
import { rowToRun, rowToSession, rowToTurn } from './store-rows.js';
import type { SessionStoreContext } from './store-context.js';
import type { SessionStore, SessionStoreOptions } from './store.js';
import type { RunRecord, SessionRecord, TurnRecord } from './types.js';

export type SessionStoreSessionsSlice = Pick<
  SessionStore,
  | 'createSession'
  | 'getSession'
  | 'listSessions'
  | 'updateSession'
  | 'updateContextState'
  | 'deleteSession'
  | 'createTurn'
  | 'getTurn'
  | 'getTurnByClientMessageId'
  | 'listTurns'
  | 'updateTurn'
  | 'createRun'
  | 'getRun'
  | 'listRuns'
  | 'findRunningRun'
  | 'updateRun'
>;

export function createSessionStoreSessions(
  ctx: SessionStoreContext,
  options: SessionStoreOptions,
): SessionStoreSessionsSlice {
  const { database, orm, sqlite, selectSession } = ctx;

  return {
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
      const artifacts = await database.writeTransaction((): SessionArtifactCandidates | undefined => {
        const existing = selectSession(id);
        if (existing === undefined) {
          return undefined;
        }
        // Collect artifact references inside the transaction before their rows
        // disappear; files are only removed after the DB commit succeeds.
        const candidates = collectSessionArtifactCandidates(database, id);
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
        return candidates;
      });
      if (artifacts === undefined) {
        return false;
      }
      // Best-effort cleanup after commit: a failed DB delete never touches
      // files, and a stale file must not roll back the committed deletion.
      // Diagnostic sink failures are isolated for the same reason.
      const reportCleanupError = (artifactPath: string, error: unknown): void => {
        try {
          options.onArtifactCleanupError?.({ sessionId: id, path: artifactPath, error });
        } catch {
          // A broken diagnostic sink must not make the committed deletion reject.
        }
      };
      try {
        const cleanup = cleanupSessionArtifacts(database.dataDir, id, artifacts);
        for (const failure of cleanup.errors) {
          reportCleanupError(failure.path, failure.error);
        }
      } catch (error) {
        reportCleanupError(path.join(database.dataDir, 'artifacts'), error);
      }
      return true;
    },

    async createTurn(input) {
      return database.writeTransaction(() => {
        ctx.requireSessionExists(input.sessionId);
        if (input.clientMessageId !== undefined) {
          const existing = ctx
            .getStore()
            .getTurnByClientMessageId(input.sessionId, input.clientMessageId);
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
        const existing = ctx.getStore().getTurn(id);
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
        return ctx.getStore().getTurn(id);
      });
    },

    async createRun(input) {
      return database.writeTransaction(() => {
        ctx.requireSessionExists(input.sessionId);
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
        const existing = ctx.getStore().getRun(id);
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
        return ctx.getStore().getRun(id);
      });
    },
  };
}
