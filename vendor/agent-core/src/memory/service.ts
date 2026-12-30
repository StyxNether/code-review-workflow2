import path from 'node:path';
import type {
  MemoryEntry,
  MemoryEvent,
  MemoryEventAction,
  MemoryInjection,
  MemoryScope,
  MemorySearchMode,
  MemoryStatus,
} from '@cra2/protocol';
import { renderMemoryContext } from '../context/render.js';
import { estimateTokens } from '../context/tokens.js';
import type { StorageDatabase } from '../storage/database.js';
import { makeId } from '../util/id.js';
import { MemoryError } from './errors.js';
import { writeMemoryMirror } from './mirror.js';
import { buildFtsQuery, entryToInjection, rankMemoryEntries, tokenizeQuery } from './search.js';
import { createMemoryStore } from './store.js';
import type {
  MemoryEventSink,
  MemoryFilter,
  MemoryMutationResult,
  MemoryPort,
  MemorySearchCandidate,
  MemorySearchOptions,
  MemorySearchResult,
  MemoryStore,
  MirrorState,
  PinnedSelectionResult,
  RememberOptions,
  RememberResult,
  UpdateMemoryPatch,
} from './types.js';
import {
  containsSecret,
  maskPii,
  normalizeMemoryKey,
  validateMemoryCandidate,
} from './validate.js';

const ALL_STATUSES: readonly MemoryStatus[] = ['active', 'superseded', 'expired', 'archived'];

export interface MemoryServiceOptions {
  database: StorageDatabase;
  store?: MemoryStore;
  /** Absolute app home hosting the read-only Markdown mirror (`memory/...`). */
  appHome: string;
  clock?: () => Date;
  /** Default project id for scope=project candidates/queries. */
  projectId?: string;
  /** Default session id for `memory.updated` durable events. */
  sessionId?: string;
  eventSink?: MemoryEventSink;
  mirrorEnabled?: boolean;
  maxPinnedTokens?: number;
  maxRecallTokens?: number;
}

export interface MemoryService extends MemoryPort {
  commitSessionSummary(
    candidates: readonly unknown[],
    options?: { projectId?: string; sessionId?: string; actor?: string },
  ): Promise<RememberResult[]>;
  updateMemory(
    id: string,
    patch: UpdateMemoryPatch,
    options?: { actor?: string; sessionId?: string },
  ): Promise<MemoryMutationResult>;
  confirmMemory(
    id: string,
    options?: { actor?: string; sessionId?: string },
  ): Promise<MemoryMutationResult>;
  archiveMemory(
    id: string,
    options?: { actor?: string; sessionId?: string },
  ): Promise<MemoryMutationResult>;
  softDeleteMemory(
    id: string,
    options?: { actor?: string; sessionId?: string },
  ): Promise<MemoryMutationResult>;
  getMemory(id: string): MemoryEntry | undefined;
  listMemories(filter?: {
    scope?: MemoryScope | 'all';
    projectId?: string;
    statuses?: readonly MemoryStatus[];
    includeQuarantined?: boolean;
    includeDeleted?: boolean;
  }): MemoryEntry[];
  recall(query: string, options?: MemorySearchOptions): Promise<MemorySearchResult>;
  selectPinned(options?: { projectId?: string; now?: Date; maxTokens?: number }): PinnedSelectionResult;
  markUsed(ids: readonly string[]): Promise<void>;
  expireDue(now?: Date): Promise<{ expired: number; mirrorStale: boolean }>;
  listEvents(filter?: { memoryId?: string }): MemoryEvent[];
  rebuildMirror(): { regenerated: number; stale: boolean; error?: string };
  getMirrorState(): MirrorState;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * SQLite-backed memory service (Design §9): candidate validation, alignment,
 * quarantine gating, FTS5 trigram + LIKE search, pinned/recall injection and
 * atomic Markdown mirror regeneration.
 */
export function createMemoryService(options: MemoryServiceOptions): MemoryService {
  if (!path.isAbsolute(options.appHome)) {
    throw new MemoryError('appHome 必须是非空绝对路径');
  }
  const { database } = options;
  const store = options.store ?? createMemoryStore(database);
  const clock = options.clock ?? database.clock;
  const defaultProjectId = options.projectId;
  const defaultSessionId = options.sessionId;
  const maxPinnedTokens = options.maxPinnedTokens ?? 1500;
  const maxRecallTokens = options.maxRecallTokens ?? 2000;
  // Track mirror staleness per scope/project target: a failure in one target
  // must not be cleared by a successful regeneration of an unrelated target.
  const staleTargets = new Map<string, string>();
  let lastGeneratedAt: string | undefined;

  function mirrorTargetKey(scope: MemoryScope, projectId?: string): string {
    return `${scope}:${projectId ?? ''}`;
  }

  function regenerateMirrorSafe(scope: MemoryScope, projectId?: string): boolean {
    if (options.mirrorEnabled === false) {
      return false;
    }
    const key = mirrorTargetKey(scope, projectId);
    try {
      const filter: MemoryFilter = {
        scope,
        statuses: ALL_STATUSES,
        includeQuarantined: true,
        includeDeleted: false,
        ...(scope === 'project' && projectId !== undefined ? { projectId } : {}),
      };
      const entries = store.listEntries(filter);
      writeMemoryMirror({
        appHome: options.appHome,
        scope,
        ...(projectId !== undefined ? { projectId } : {}),
        entries,
      });
      staleTargets.delete(key);
      lastGeneratedAt = clock().toISOString();
      return false;
    } catch (error) {
      staleTargets.set(key, errorMessage(error));
      return true;
    }
  }

  async function publishEvent(
    action: string,
    entry: MemoryEntry,
    sessionId?: string,
  ): Promise<void> {
    const targetSession = sessionId ?? defaultSessionId;
    if (options.eventSink === undefined || targetSession === undefined) {
      return;
    }
    await options.eventSink.appendEvent(targetSession, {
      type: 'memory.updated',
      data: {
        action,
        memoryId: entry.id,
        scope: entry.scope,
        key: entry.key,
        quarantined: entry.quarantined,
      },
    });
  }

  const service: MemoryService = {
    async remember(raw, rememberOptions: RememberOptions) {
      const now = clock();
      const validated = validateMemoryCandidate(raw, {
        projectId: rememberOptions.projectId ?? defaultProjectId,
        now,
      });
      const source = rememberOptions.source;
      const sourceAuto =
        (rememberOptions.origin === 'user' && (source === undefined || source === 'user')) ||
        (rememberOptions.origin === 'assistant' && source === 'session_summary');
      const autoCommit = rememberOptions.autoCommit ?? sourceAuto;
      const quarantined = rememberOptions.origin === 'tool' ? true : !autoCommit;
      const actor = rememberOptions.actor ?? rememberOptions.origin;
      const eventSessionId = rememberOptions.sessionId;

      const committed = await database.writeTransaction(() => {
        const nowIso = now.toISOString();
        const eventBase = eventSessionId !== undefined ? { sessionId: eventSessionId } : {};

        // Quarantined candidates never dedupe into (or mutate) active memory:
        // they must stay visible as isolated provenance awaiting confirmation.
        const existingContent = quarantined
          ? undefined
          : store.findActiveByContent(validated.scope, validated.projectId, validated.content);
        const existingContentValid =
          existingContent !== undefined &&
          (existingContent.validUntil === undefined || existingContent.validUntil > nowIso);
        if (existingContent !== undefined && existingContentValid) {
          const touched: MemoryEntry = {
            ...existingContent,
            importance: Math.max(existingContent.importance, validated.importance),
            lastUsedAt: nowIso,
          };
          store.updateEntry(touched);
          store.insertEvent({
            id: makeId('mev'),
            memoryId: touched.id,
            ...eventBase,
            action: 'deduped',
            before: existingContent,
            after: touched,
            actor,
            createdAt: nowIso,
          });
          return { entry: touched, action: 'deduped' as const };
        }

        const existingKey = store.findActiveByKey(
          validated.scope,
          validated.projectId,
          validated.key,
        );
        let action: RememberResult['action'];
        let superseded: MemoryEntry | undefined;
        if (quarantined) {
          action = 'quarantined';
        } else if (existingKey !== undefined) {
          action = 'superseded';
          superseded = { ...existingKey, status: 'superseded', updatedAt: nowIso };
        } else {
          action = 'created';
        }

        const entry: MemoryEntry = {
          id: makeId('mem'),
          scope: validated.scope,
          ...(validated.projectId !== undefined ? { projectId: validated.projectId } : {}),
          kind: validated.kind,
          key: validated.key,
          content: validated.content,
          evidence: validated.evidence,
          status: 'active',
          origin: rememberOptions.origin,
          quarantined,
          ...(superseded !== undefined ? { supersedes: superseded.id } : {}),
          validFrom: validated.validFrom,
          ...(validated.validUntil !== undefined ? { validUntil: validated.validUntil } : {}),
          importance: validated.importance,
          createdAt: nowIso,
          updatedAt: nowIso,
          accessCount: 0,
        };

        if (superseded !== undefined && existingKey !== undefined) {
          store.updateEntry(superseded);
          store.syncFtsRow(superseded);
          store.insertEvent({
            id: makeId('mev'),
            memoryId: superseded.id,
            ...eventBase,
            action: 'superseded',
            before: existingKey,
            after: superseded,
            actor,
            createdAt: nowIso,
          });
        }
        store.insertEntry(entry);
        store.syncFtsRow(entry);
        store.insertEvent({
          id: makeId('mev'),
          memoryId: entry.id,
          ...eventBase,
          action: 'created',
          after: entry,
          actor,
          createdAt: nowIso,
        });
        return { entry, action };
      });

      const mirrorStale = regenerateMirrorSafe(validated.scope, validated.projectId);
      await publishEvent(committed.action, committed.entry, eventSessionId);
      return { entry: committed.entry, action: committed.action, mirrorStale };
    },

    async commitSessionSummary(candidates, summaryOptions = {}) {
      const results: RememberResult[] = [];
      for (const candidate of candidates) {
        results.push(
          await service.remember(candidate, {
            origin: 'assistant',
            source: 'session_summary',
            ...(summaryOptions.projectId !== undefined
              ? { projectId: summaryOptions.projectId }
              : {}),
            ...(summaryOptions.sessionId !== undefined
              ? { sessionId: summaryOptions.sessionId }
              : {}),
            ...(summaryOptions.actor !== undefined ? { actor: summaryOptions.actor } : {}),
          }),
        );
      }
      return results;
    },

    async updateMemory(id, patch, updateOptions = {}) {
      const actor = updateOptions.actor ?? 'user';
      const nowIso = clock().toISOString();
      const eventBase = updateOptions.sessionId !== undefined ? { sessionId: updateOptions.sessionId } : {};
      const result = await database.writeTransaction(() => {
        const before = store.getEntry(id);
        if (before === undefined) {
          throw new MemoryError(`记忆不存在：${id}`, 'not_found');
        }
        const next: MemoryEntry = { ...before };
        let action: MemoryEventAction = 'updated';
        let conflictBefore: MemoryEntry | undefined;
        let superseded: MemoryEntry | undefined;
        let duplicateBefore: MemoryEntry | undefined;
        let duplicateAfter: MemoryEntry | undefined;

        if (patch.content !== undefined) {
          const trimmed = patch.content.trim();
          if (trimmed === '') {
            throw new MemoryError('记忆内容不能为空');
          }
          if (containsSecret(trimmed)) {
            throw new MemoryError(
              '记忆存储被拒绝：检测到疑似密钥、令牌或口令等凭证，禁止写入记忆',
              'secret_rejected',
            );
          }
          const masked = maskPii(trimmed);
          if (masked.length > 1000) {
            throw new MemoryError('记忆内容超过 1000 字符上限');
          }
          next.content = masked;
        }
        if (patch.importance !== undefined) {
          if (!Number.isFinite(patch.importance) || patch.importance < 0 || patch.importance > 1) {
            throw new MemoryError('importance 必须在 0 到 1 之间');
          }
          next.importance = patch.importance;
        }
        if (patch.key !== undefined) {
          next.key = normalizeMemoryKey(maskPii(patch.key));
        }
        if (patch.validUntil !== undefined) {
          if (patch.validUntil === null) {
            delete next.validUntil;
          } else {
            const parsed = Date.parse(patch.validUntil);
            if (!Number.isFinite(parsed)) {
              throw new MemoryError('validUntil 必须是合法的 ISO 时间');
            }
            next.validUntil = new Date(parsed).toISOString();
          }
        }
        if (patch.status !== undefined) {
          next.status = patch.status;
          if (patch.status === 'archived') {
            action = 'archived';
          }
        }
        if (patch.quarantined !== undefined) {
          if (patch.quarantined === false && before.quarantined) {
            next.quarantined = false;
            if (
              next.status === 'archived' ||
              next.status === 'expired' ||
              next.status === 'superseded'
            ) {
              next.status = 'active';
            }
            action = 'confirmed';
            const conflict = store.findActiveByKey(next.scope, next.projectId, next.key);
            if (conflict !== undefined && conflict.id !== next.id) {
              conflictBefore = conflict;
              superseded = { ...conflict, status: 'superseded', updatedAt: nowIso };
              next.supersedes = conflict.id;
            } else {
              // Confirming a candidate whose content already exists under another
              // key must not create a duplicate active entry (Design §9.3 dedupe).
              const duplicate = store.findActiveByContent(
                next.scope,
                next.projectId,
                next.content,
              );
              if (duplicate !== undefined && duplicate.id !== next.id) {
                duplicateBefore = duplicate;
                duplicateAfter = {
                  ...duplicate,
                  importance: Math.max(duplicate.importance, next.importance),
                  lastUsedAt: nowIso,
                };
                next.status = 'superseded';
                next.supersedes = duplicate.id;
              }
            }
          } else {
            next.quarantined = patch.quarantined;
          }
        }
        next.updatedAt = nowIso;
        store.updateEntry(next);
        store.syncFtsRow(next);
        if (duplicateBefore !== undefined && duplicateAfter !== undefined) {
          store.updateEntry(duplicateAfter);
          store.syncFtsRow(duplicateAfter);
          store.insertEvent({
            id: makeId('mev'),
            memoryId: duplicateAfter.id,
            ...eventBase,
            action: 'deduped',
            before: duplicateBefore,
            after: duplicateAfter,
            actor,
            createdAt: nowIso,
          });
        }
        if (superseded !== undefined && conflictBefore !== undefined) {
          store.updateEntry(superseded);
          store.syncFtsRow(superseded);
          store.insertEvent({
            id: makeId('mev'),
            memoryId: superseded.id,
            ...eventBase,
            action: 'superseded',
            before: conflictBefore,
            after: superseded,
            actor,
            createdAt: nowIso,
          });
        }
        store.insertEvent({
          id: makeId('mev'),
          memoryId: next.id,
          ...eventBase,
          action,
          before,
          after: next,
          actor,
          createdAt: nowIso,
        });
        return { entry: duplicateAfter ?? next, action };
      });
      const mirrorStale = regenerateMirrorSafe(result.entry.scope, result.entry.projectId);
      await publishEvent(result.action, result.entry, updateOptions.sessionId);
      return { entry: result.entry, mirrorStale };
    },

    async confirmMemory(id, confirmOptions = {}) {
      return service.updateMemory(id, { quarantined: false }, confirmOptions);
    },

    async archiveMemory(id, archiveOptions = {}) {
      return service.updateMemory(id, { status: 'archived' }, archiveOptions);
    },

    async softDeleteMemory(id, deleteOptions = {}) {
      const actor = deleteOptions.actor ?? 'user';
      const nowIso = clock().toISOString();
      const eventBase = deleteOptions.sessionId !== undefined ? { sessionId: deleteOptions.sessionId } : {};
      const deleted = await database.writeTransaction(() => {
        const before = store.getEntry(id);
        if (before === undefined) {
          throw new MemoryError(`记忆不存在：${id}`, 'not_found');
        }
        const next: MemoryEntry = {
          ...before,
          deletedAt: before.deletedAt ?? nowIso,
          updatedAt: nowIso,
        };
        store.updateEntry(next);
        store.removeFtsRow(id);
        store.insertEvent({
          id: makeId('mev'),
          memoryId: id,
          ...eventBase,
          action: 'deleted',
          before,
          after: next,
          actor,
          createdAt: nowIso,
        });
        return next;
      });
      const mirrorStale = regenerateMirrorSafe(deleted.scope, deleted.projectId);
      await publishEvent('deleted', deleted, deleteOptions.sessionId);
      return { entry: deleted, mirrorStale };
    },

    getMemory(id) {
      return store.getEntry(id);
    },

    listMemories(filter = {}) {
      const scope = filter.scope ?? 'all';
      const effectiveProjectId =
        filter.projectId ?? (scope === 'user' ? undefined : defaultProjectId);
      // Scope=project without a project context must never widen to all projects.
      if (scope === 'project' && effectiveProjectId === undefined) {
        return [];
      }
      const effectiveScope =
        scope === 'all' && effectiveProjectId === undefined ? 'user' : scope;
      return store.listEntries({
        scope: effectiveScope,
        ...(effectiveProjectId !== undefined ? { projectId: effectiveProjectId } : {}),
        statuses: filter.statuses ?? ALL_STATUSES,
        includeQuarantined: filter.includeQuarantined ?? true,
        includeDeleted: filter.includeDeleted ?? false,
      });
    },

    searchMemories(query, searchOptions = {}) {
      const now = searchOptions.now ?? clock();
      const nowIso = now.toISOString();
      const scope = searchOptions.scope ?? 'all';
      const projectId = scope === 'user' ? undefined : (searchOptions.projectId ?? defaultProjectId);
      if (scope === 'project' && projectId === undefined) {
        return {
          entries: [],
          injections: [],
          mode: 'like',
          truncated: false,
          omitted: 0,
          tokensUsed: 0,
          content: '',
        } satisfies MemorySearchResult;
      }
      // Without a project context an "all" query only searches user memories so
      // entries from unrelated projects are never leaked.
      const effectiveScope = scope === 'all' && projectId === undefined ? 'user' : scope;
      const filter: MemoryFilter = {
        scope: effectiveScope,
        ...(projectId !== undefined ? { projectId } : {}),
        statuses: ['active'],
        includeQuarantined: false,
        includeDeleted: false,
        validAt: nowIso,
      };
      const limit = Math.max(1, Math.min(8, searchOptions.limit ?? 8));
      const fetchLimit = Math.max(limit * 5, 50);
      const maxTokens = searchOptions.maxTokens ?? maxRecallTokens;
      let mode: MemorySearchMode = 'fts';
      let candidates: MemorySearchCandidate[] = [];

      const ftsQuery = buildFtsQuery(query);
      if (ftsQuery !== null) {
        try {
          candidates = store.searchFts(ftsQuery, filter, fetchLimit);
        } catch {
          mode = 'like';
          candidates = likeSearch(query, filter, fetchLimit);
        }
      } else {
        mode = 'like';
        candidates = likeSearch(query, filter, fetchLimit);
      }

      const ranked = rankMemoryEntries(candidates, now);
      const injections: MemoryInjection[] = [];
      const selected: MemoryEntry[] = [];
      for (let index = 0; index < ranked.length && selected.length < limit; index += 1) {
        const entry = ranked[index];
        if (entry === undefined) {
          break;
        }
        const injection = entryToInjection(entry);
        const trial = [...injections, injection];
        const remaining = ranked.length - (selected.length + 1);
        const content = renderMemoryContext(trial, { omitted: remaining });
        if (estimateTokens(content) <= maxTokens) {
          injections.push(injection);
          selected.push(entry);
        } else {
          break;
        }
      }
      const omitted = ranked.length - selected.length;
      const content =
        selected.length > 0 ? renderMemoryContext(injections, { omitted }) : '';
      const truncated = omitted > 0;
      const tokensUsed = content === '' ? 0 : estimateTokens(content);
      return {
        entries: selected,
        injections,
        mode,
        truncated,
        omitted,
        tokensUsed,
        content,
      };

      function likeSearch(searchQuery: string, searchFilter: MemoryFilter, fetch: number): MemorySearchCandidate[] {
        const terms = tokenizeQuery(searchQuery);
        if (terms.length === 0) {
          return [];
        }
        return store.searchLike(terms, searchFilter, fetch).map((entry) => ({ entry }));
      }
    },

    async recall(query, recallOptions = {}) {
      const result = service.searchMemories(query, recallOptions);
      if (result.entries.length > 0) {
        await service.markUsed(result.entries.map((entry) => entry.id));
      }
      return result;
    },

    selectPinned(pinnedOptions = {}) {
      const now = pinnedOptions.now ?? clock();
      const nowIso = now.toISOString();
      const projectId = pinnedOptions.projectId ?? defaultProjectId;
      const entries = store.listEntries({
        scope: projectId === undefined ? 'user' : 'all',
        ...(projectId !== undefined ? { projectId } : {}),
        statuses: ['active'],
        includeQuarantined: false,
        includeDeleted: false,
        validAt: nowIso,
      });
      const sorted = [...entries].sort(
        (a, b) =>
          b.importance - a.importance ||
          b.updatedAt.localeCompare(a.updatedAt) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
      const budget = pinnedOptions.maxTokens ?? maxPinnedTokens;
      const injections: MemoryInjection[] = [];
      const selected: MemoryEntry[] = [];
      for (let index = 0; index < sorted.length; index += 1) {
        const entry = sorted[index];
        if (entry === undefined) {
          break;
        }
        const remainingAfter = sorted.length - (selected.length + 1);
        const full = entryToInjection(entry);
        const trial = [...injections, full];
        const fullContent = renderMemoryContext(trial, { pinned: true, omitted: remainingAfter });
        if (estimateTokens(fullContent) <= budget) {
          injections.push(full);
          selected.push(entry);
          continue;
        }
        const truncated = truncateInjectionToFit(
          entry,
          injections,
          sorted.length - selected.length,
          budget,
        );
        if (truncated !== undefined) {
          injections.push(truncated);
          selected.push(entry);
        }
        break;
      }
      const omitted = sorted.length - selected.length;
      const content = renderMemoryContext(injections, { pinned: true, omitted });
      return {
        entries: selected,
        injections,
        omitted,
        tokensUsed: estimateTokens(content),
        content,
      };
    },

    async markUsed(ids) {
      if (ids.length === 0) {
        return;
      }
      await database.writeTransaction(() => {
        const nowIso = clock().toISOString();
        for (const id of ids) {
          const entry = store.getEntry(id);
          if (entry === undefined || entry.deletedAt !== undefined) {
            continue;
          }
          const updated: MemoryEntry = {
            ...entry,
            lastUsedAt: nowIso,
            accessCount: entry.accessCount + 1,
          };
          store.updateEntry(updated);
          store.insertEvent({
            id: makeId('mev'),
            memoryId: updated.id,
            action: 'used',
            before: entry,
            after: updated,
            actor: 'recall',
            createdAt: nowIso,
          });
        }
      });
    },

    async expireDue(now) {
      const nowDate = now ?? clock();
      const nowIso = nowDate.toISOString();
      const expired = await database.writeTransaction(() => {
        const active = store.listEntries({
          statuses: ['active'],
          includeQuarantined: true,
          includeDeleted: false,
        });
        const changed: MemoryEntry[] = [];
        for (const entry of active) {
          if (
            entry.validUntil !== undefined &&
            Date.parse(entry.validUntil) <= nowDate.getTime()
          ) {
            const next: MemoryEntry = { ...entry, status: 'expired', updatedAt: nowIso };
            store.updateEntry(next);
            store.syncFtsRow(next);
            store.insertEvent({
              id: makeId('mev'),
              memoryId: next.id,
              action: 'expired',
              before: entry,
              after: next,
              actor: 'system',
              createdAt: nowIso,
            });
            changed.push(next);
          }
        }
        return changed;
      });
      let mirrorStale = false;
      const scopes = new Map<string, { scope: MemoryScope; projectId?: string }>();
      for (const entry of expired) {
        const key = `${entry.scope}:${entry.projectId ?? ''}`;
        scopes.set(key, {
          scope: entry.scope,
          ...(entry.projectId !== undefined ? { projectId: entry.projectId } : {}),
        });
      }
      for (const target of scopes.values()) {
        if (regenerateMirrorSafe(target.scope, target.projectId)) {
          mirrorStale = true;
        }
      }
      for (const entry of expired) {
        await publishEvent('expired', entry);
      }
      return { expired: expired.length, mirrorStale };
    },

    listEvents(filter = {}) {
      return store.listEvents({
        ...(filter.memoryId !== undefined ? { memoryId: filter.memoryId } : {}),
      });
    },

    rebuildMirror() {
      const targets = new Map<string, { scope: MemoryScope; projectId?: string }>();
      targets.set(mirrorTargetKey('user'), { scope: 'user' });
      const allEntries = store.listEntries({
        statuses: ALL_STATUSES,
        includeQuarantined: true,
        includeDeleted: true,
      });
      for (const entry of allEntries) {
        if (entry.scope === 'project' && entry.projectId !== undefined) {
          targets.set(mirrorTargetKey('project', entry.projectId), {
            scope: 'project',
            projectId: entry.projectId,
          });
        }
      }
      let regenerated = 0;
      let failed = 0;
      let lastError: string | undefined;
      for (const [key, target] of targets) {
        try {
          const entries = store.listEntries({
            scope: target.scope,
            ...(target.projectId !== undefined ? { projectId: target.projectId } : {}),
            statuses: ALL_STATUSES,
            includeQuarantined: true,
            includeDeleted: false,
          });
          writeMemoryMirror({
            appHome: options.appHome,
            scope: target.scope,
            ...(target.projectId !== undefined ? { projectId: target.projectId } : {}),
            entries,
          });
          staleTargets.delete(key);
          regenerated += 1;
        } catch (error) {
          const message = errorMessage(error);
          staleTargets.set(key, message);
          failed += 1;
          lastError = message;
        }
      }
      lastGeneratedAt = clock().toISOString();
      return {
        regenerated,
        stale: failed > 0,
        ...(lastError !== undefined ? { error: lastError } : {}),
      };
    },

    getMirrorState() {
      const errors = [...staleTargets.values()];
      return {
        stale: staleTargets.size > 0,
        ...(errors.length > 0 ? { lastError: errors[errors.length - 1] } : {}),
        ...(lastGeneratedAt !== undefined ? { lastGeneratedAt } : {}),
        ...(staleTargets.size > 0 ? { staleTargets: [...staleTargets.keys()] } : {}),
      };
    },
  };

  return service;
}

function truncateInjectionToFit(
  entry: MemoryEntry,
  existing: readonly MemoryInjection[],
  omitted: number,
  budget: number,
): MemoryInjection | undefined {
  const full = entryToInjection(entry);
  const chars = [...entry.content];
  const fits = (length: number): MemoryInjection | undefined => {
    const candidate: MemoryInjection = {
      ...full,
      content: chars.slice(0, length).join(''),
      truncated: true,
    };
    const text = renderMemoryContext([...existing, candidate], { pinned: true, omitted });
    return estimateTokens(text) <= budget ? candidate : undefined;
  };
  if (fits(0) === undefined) {
    return undefined;
  }
  let low = 0;
  let high = chars.length;
  let best: MemoryInjection | undefined;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = fits(mid);
    if (candidate !== undefined) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (best === undefined || best.content.length === 0) {
    return undefined;
  }
  return best;
}
