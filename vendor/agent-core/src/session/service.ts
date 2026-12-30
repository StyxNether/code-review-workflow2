import type { PermissionMode } from '@cra2/protocol';
import type { ContextManager } from '../context/manager.js';
import type { SessionMemoryExtractorPort } from '../memory/session-extract.js';
import { createReviewStore, type ReviewStore } from '../review/store.js';
import type { StorageDatabase } from '../storage/database.js';
import type { SnapshotStore } from '../storage/snapshot-store.js';
import { SessionError } from './errors.js';
import { buildSessionExportData, renderSessionMarkdown } from './export.js';
import type { SessionStore } from './store.js';
import type {
  CreateSessionInput,
  EventRecord,
  ModelSwitchResult,
  PermissionModeSwitchResult,
  SessionExportData,
  SessionRecord,
  UndoResult,
} from './types.js';

export interface SessionServiceOptions {
  database: StorageDatabase;
  sessions: SessionStore;
  snapshots: SnapshotStore;
  context: ContextManager;
  /** Optional review store used to include findings in exports. */
  reviews?: ReviewStore;
  clock?: () => Date;
  /** Optional archive-time memory extractor (Design §9.3); failures never fail archive. */
  memoryExtractor?: SessionMemoryExtractorPort;
  /** Observable sink when a custom extractor throws unexpectedly. */
  onMemoryExtractionError?: (info: { sessionId: string; error: unknown }) => void;
}

export interface SessionService {
  createSession(input: CreateSessionInput): Promise<SessionRecord>;
  getSession(id: string): SessionRecord | undefined;
  listSessions(filter?: { workspaceId?: string; includeArchived?: boolean }): SessionRecord[];
  renameSession(id: string, title: string): Promise<SessionRecord | undefined>;
  setArchived(id: string, archived: boolean): Promise<SessionRecord | undefined>;
  deleteSession(id: string): Promise<boolean>;
  switchModel(
    sessionId: string,
    options: { modelRef: string; maxContextTokens?: number },
  ): Promise<ModelSwitchResult>;
  /**
   * Persists a permission mode change and its durable `permission.mode_changed`
   * audit event in one write transaction (Design §7.1).
   */
  switchPermissionMode(
    sessionId: string,
    permissionMode: PermissionMode,
    options?: { changedBy?: string },
  ): Promise<PermissionModeSwitchResult | undefined>;
  undoLastTurn(
    sessionId: string,
    options?: { restoreFiles?: boolean },
  ): Promise<UndoResult | undefined>;
  exportSessionData(sessionId: string): SessionExportData;
  exportSession(sessionId: string, format: 'json' | 'md'): string;
}

/** High-level session operations shared by M4/M5 (Design §11.2). */
export function createSessionService(options: SessionServiceOptions): SessionService {
  const { database, sessions, snapshots, context, reviews } = options;
  const clock = options.clock ?? database.clock;
  const reviewStore = reviews ?? createReviewStore(database);

  function requireSession(sessionId: string): SessionRecord {
    const session = sessions.getSession(sessionId);
    if (session === undefined) {
      throw new SessionError(`会话不存在：${sessionId}`, 'not_found');
    }
    return session;
  }

  const service: SessionService = {
    createSession(input) {
      return sessions.createSession(input);
    },

    getSession(id) {
      return sessions.getSession(id);
    },

    listSessions(filter = {}) {
      return sessions.listSessions(filter);
    },

    async renameSession(id, title) {
      return database.writeTransaction(async () => {
        const updated = await sessions.updateSession(id, { title });
        if (updated === undefined) {
          return undefined;
        }
        await sessions.appendEvent(id, { type: 'session.updated', data: { title } });
        return updated;
      });
    },

    async setArchived(id, archived) {
      const outcome = await database.writeTransaction(async () => {
        const before = sessions.getSession(id);
        const updated = await sessions.updateSession(id, { archived });
        if (updated === undefined) {
          return undefined;
        }
        await sessions.appendEvent(id, { type: 'session.updated', data: { archived } });
        const shouldExtract =
          archived && before?.archived !== true && updated.memoryExtractedAt === undefined;
        return { updated, shouldExtract };
      });
      if (outcome === undefined) {
        return undefined;
      }
      if (outcome.shouldExtract && options.memoryExtractor !== undefined) {
        try {
          await options.memoryExtractor.extractFromSession(outcome.updated);
        } catch (error) {
          // Extraction is auxiliary; archive state is already committed.
          options.onMemoryExtractionError?.({ sessionId: id, error });
        }
      }
      return sessions.getSession(id) ?? outcome.updated;
    },

    deleteSession(id) {
      return sessions.deleteSession(id);
    },

    async switchModel(sessionId, switchOptions) {
      const modelRef = switchOptions.modelRef.trim();
      if (modelRef === '') {
        throw new SessionError('modelRef 不能为空', 'invalid_state');
      }
      const newBudget = switchOptions.maxContextTokens;
      if (newBudget !== undefined && (!Number.isInteger(newBudget) || newBudget <= 0)) {
        throw new SessionError('maxContextTokens 必须为正整数', 'invalid_state');
      }
      const result = await database.writeTransaction(async () => {
        const session = requireSession(sessionId);
        // Budgets are resolved dynamically (explicit per-session override,
        // else the model's context_window / env fallback), so compare the
        // effective budget before and after the switch for truthful events.
        const currentEffective =
          session.maxContextTokens ?? context.budgetForModelRef(session.modelRef);
        const nextEffective =
          newBudget ?? session.maxContextTokens ?? context.budgetForModelRef(modelRef);
        const reEvaluatedBudget = nextEffective !== currentEffective;
        const modelChanged = session.modelRef !== modelRef;
        let updated = session;
        if (modelChanged || newBudget !== undefined) {
          updated =
            (await sessions.updateSession(sessionId, {
              ...(modelChanged ? { modelRef } : {}),
              ...(newBudget !== undefined ? { maxContextTokens: newBudget } : {}),
            })) ?? session;
        }
        let event: EventRecord | undefined;
        if (modelChanged) {
          event = await sessions.appendEvent(sessionId, {
            type: 'session.model_changed',
            data: { from: session.modelRef, to: modelRef, reEvaluatedBudget },
          });
        }
        return { session: updated, from: session.modelRef, reEvaluatedBudget, event };
      });
      // ContextManager resolves the budget dynamically; re-check compaction
      // against the post-switch budget with the latest recorded usage.
      const needsCompaction = context.needsCompaction(sessionId);
      return {
        session: result.session,
        from: result.from,
        to: modelRef,
        reEvaluatedBudget: result.reEvaluatedBudget,
        needsCompaction,
        ...(result.event !== undefined ? { event: result.event } : {}),
      };
    },

    async switchPermissionMode(sessionId, permissionMode, switchOptions = {}) {
      const changedBy = switchOptions.changedBy ?? 'user';
      return database.writeTransaction(async () => {
        const session = sessions.getSession(sessionId);
        if (session === undefined) {
          return undefined;
        }
        const from = session.permissionMode;
        if (from === permissionMode) {
          return { session, from, to: permissionMode };
        }
        const updated = (await sessions.updateSession(sessionId, { permissionMode })) ?? session;
        await sessions.appendEvent(sessionId, {
          type: 'permission.mode_changed',
          data: { from, to: permissionMode, changedBy },
        });
        return { session: updated, from, to: permissionMode };
      });
    },

    async undoLastTurn(sessionId, undoOptions = {}) {
      requireSession(sessionId);
      const turns = sessions.listTurns(sessionId);
      const target = [...turns].reverse().find((turn) => turn.status !== 'undone');
      if (target === undefined) {
        return undefined;
      }
      // File restores are best-effort per file and happen outside the SQLite
      // write transaction so a missing backup does not roll back DB state.
      const restoredFileChanges: UndoResult['restoredFileChanges'] = [];
      if (undoOptions.restoreFiles === true) {
        const records = snapshots.listByTurn(sessionId, target.id);
        for (const record of [...records].reverse()) {
          try {
            const restored = snapshots.restoreSnapshot(record.id);
            restoredFileChanges.push({ path: restored.path, action: restored.action });
          } catch (error) {
            restoredFileChanges.push({
              path: record.path,
              action: 'failed',
              reason: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
      return database.writeTransaction(async () => {
        requireSession(sessionId);
        const liveTurn = sessions.getTurn(target.id);
        if (liveTurn === undefined || liveTurn.status === 'undone') {
          return undefined;
        }
        const now = clock().toISOString();
        const updatedTurn = (await sessions.updateTurn(target.id, {
          status: 'undone',
          finishedAt: now,
        })) ?? { ...target, status: 'undone' as const, finishedAt: now };
        await sessions.appendEvent(sessionId, {
          type: 'turn.undone',
          data: {
            turnId: target.id,
            ...(restoredFileChanges.length > 0
              ? {
                  restoredFileChanges: restoredFileChanges.map((item) => ({
                    path: item.path,
                    action: item.action,
                    ...(item.reason !== undefined ? { reason: item.reason } : {}),
                  })),
                }
              : {}),
          },
        });
        const prefix = await context.recordUndoPrefixChange(sessionId);
        return {
          turn: updatedTurn,
          restoredFileChanges,
          prefixChanged: prefix.prefixChanged,
          epoch: prefix.epoch,
        };
      });
    },

    exportSessionData(sessionId) {
      if (sessions.getSession(sessionId) === undefined) {
        throw new SessionError(`会话不存在：${sessionId}`, 'not_found');
      }
      return buildSessionExportData(sessions, sessionId, clock, reviewStore);
    },

    exportSession(sessionId, format) {
      const data = service.exportSessionData(sessionId);
      if (format === 'json') {
        return JSON.stringify(data, null, 2);
      }
      return renderSessionMarkdown(data);
    },
  };

  return service;
}
