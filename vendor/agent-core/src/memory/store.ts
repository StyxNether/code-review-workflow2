import { MemoryEntrySchema, MemoryEventSchema } from '@cra2/protocol';
import type { MemoryEntry } from '@cra2/protocol';
import type { StorageDatabase } from '../storage/database.js';
import { StorageError } from '../storage/errors.js';
import type { MemoryFilter, MemorySearchCandidate, MemoryStore } from './types.js';

/** Raw SQLite row shape (snake_case columns) for `memories`. */
interface MemoryRow {
  id: string;
  scope: string;
  project_id: string | null;
  kind: string;
  key: string;
  content: string;
  evidence_json: string;
  status: string;
  origin: string;
  quarantined: number;
  supersedes_id: string | null;
  valid_from: string | null;
  valid_until: string | null;
  importance: number;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  access_count: number;
  deleted_at: string | null;
}

interface MemoryEventRow {
  id: string;
  memory_id: string;
  session_id: string | null;
  action: string;
  before_json: string | null;
  after_json: string | null;
  actor: string;
  created_at: string;
}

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

function rowToEntry(row: MemoryRow): MemoryEntry {
  const candidate: Record<string, unknown> = {
    id: row.id,
    scope: row.scope,
    kind: row.kind,
    key: row.key,
    content: row.content,
    evidence: parseJson(row.evidence_json, 'evidence_json'),
    status: row.status,
    origin: row.origin,
    quarantined: row.quarantined !== 0,
    importance: row.importance,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    accessCount: row.access_count,
  };
  if (row.project_id !== null) candidate.projectId = row.project_id;
  if (row.supersedes_id !== null) candidate.supersedes = row.supersedes_id;
  if (row.valid_from !== null) candidate.validFrom = row.valid_from;
  if (row.valid_until !== null) candidate.validUntil = row.valid_until;
  if (row.last_used_at !== null) candidate.lastUsedAt = row.last_used_at;
  if (row.deleted_at !== null) candidate.deletedAt = row.deleted_at;
  const parsed = MemoryEntrySchema.safeParse(candidate);
  if (!parsed.success) {
    throw new StorageError(`记忆 ${row.id} 校验失败：${parsed.error.message}`, 'invalid_data');
  }
  return parsed.data;
}

const LIKE_ESCAPE = '~';

/** Escapes LIKE wildcards using `~` as the escape character (avoids backslashes). */
export function escapeLikeTerm(term: string): string {
  return term.replace(/~/g, '~~').replace(/%/g, '~%').replace(/_/g, '~_');
}

function isSearchable(entry: MemoryEntry): boolean {
  return entry.status === 'active' && !entry.quarantined && entry.deletedAt === undefined;
}

function buildFilterClauses(filter: MemoryFilter): { clauses: string[]; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.scope !== undefined && filter.scope !== 'all') {
    clauses.push('scope = ?');
    params.push(filter.scope);
  }
  if (filter.scope === 'project' && filter.projectId === undefined) {
    // Never fall back to all projects when a project filter was requested.
    clauses.push('0');
  } else if (filter.projectId !== undefined) {
    if (filter.scope === undefined || filter.scope === 'all') {
      clauses.push("(scope = 'user' OR project_id = ?)");
      params.push(filter.projectId);
    } else if (filter.scope === 'project') {
      clauses.push('project_id = ?');
      params.push(filter.projectId);
    }
  }
  const statuses = filter.statuses ?? ['active'];
  if (statuses.length > 0) {
    clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
    params.push(...statuses);
  }
  if (filter.includeQuarantined !== true) {
    clauses.push('quarantined = 0');
  }
  if (filter.includeDeleted !== true) {
    clauses.push('deleted_at IS NULL');
  }
  if (filter.validAt !== undefined) {
    clauses.push('(valid_until IS NULL OR valid_until > ?)');
    params.push(filter.validAt);
  }
  return { clauses, params };
}

function entryParams(entry: MemoryEntry): unknown[] {
  return [
    entry.id,
    entry.scope,
    entry.projectId ?? null,
    entry.kind,
    entry.key,
    entry.content,
    JSON.stringify(entry.evidence),
    entry.status,
    entry.origin,
    entry.quarantined ? 1 : 0,
    entry.supersedes ?? null,
    entry.validFrom ?? null,
    entry.validUntil ?? null,
    entry.importance,
    entry.createdAt,
    entry.updatedAt,
    entry.lastUsedAt ?? null,
    entry.accessCount,
    entry.deletedAt ?? null,
  ];
}

/** SQLite-backed memory store. All writes join the caller's write transaction. */
export function createMemoryStore(database: StorageDatabase): MemoryStore {
  const { sqlite } = database;

  function selectById(id: string): MemoryEntry | undefined {
    const row = sqlite.prepare('SELECT * FROM memories WHERE id = ?').get(id) as MemoryRow | undefined;
    return row === undefined ? undefined : rowToEntry(row);
  }

  function selectOne(sql: string, params: unknown[]): MemoryEntry | undefined {
    const row = sqlite.prepare(sql).get(...params) as MemoryRow | undefined;
    return row === undefined ? undefined : rowToEntry(row);
  }

  function selectMany(sql: string, params: unknown[]): MemoryEntry[] {
    return (sqlite.prepare(sql).all(...params) as MemoryRow[]).map(rowToEntry);
  }

  const store: MemoryStore = {
    insertEntry(entry) {
      const parsed = MemoryEntrySchema.parse(entry);
      sqlite
        .prepare(
          'INSERT INTO memories (id, scope, project_id, kind, "key", content, evidence_json, status, origin, quarantined, supersedes_id, valid_from, valid_until, importance, created_at, updated_at, last_used_at, access_count, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(...entryParams(parsed));
    },

    updateEntry(entry) {
      const parsed = MemoryEntrySchema.parse(entry);
      sqlite
        .prepare(
          'UPDATE memories SET scope = ?, project_id = ?, kind = ?, "key" = ?, content = ?, evidence_json = ?, status = ?, origin = ?, quarantined = ?, supersedes_id = ?, valid_from = ?, valid_until = ?, importance = ?, created_at = ?, updated_at = ?, last_used_at = ?, access_count = ?, deleted_at = ? WHERE id = ?',
        )
        .run(...entryParams(parsed).slice(1), parsed.id);
    },

    getEntry(id) {
      return selectById(id);
    },

    listEntries(filter = {}) {
      const { clauses, params } = buildFilterClauses(filter);
      const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : '';
      return selectMany(
        `SELECT * FROM memories${where} ORDER BY updated_at DESC, id ASC`,
        params,
      );
    },

    findActiveByKey(scope, projectId, key) {
      return selectOne(
        'SELECT * FROM memories WHERE scope = ? AND project_id IS ? AND "key" = ? AND status = ? AND quarantined = 0 AND deleted_at IS NULL ORDER BY updated_at DESC, id ASC LIMIT 1',
        [scope, projectId ?? null, key, 'active'],
      );
    },

    findActiveByContent(scope, projectId, content) {
      return selectOne(
        'SELECT * FROM memories WHERE scope = ? AND project_id IS ? AND content = ? AND status = ? AND quarantined = 0 AND deleted_at IS NULL ORDER BY updated_at DESC, id ASC LIMIT 1',
        [scope, projectId ?? null, content, 'active'],
      );
    },

    searchFts(ftsQuery, filter, limit) {
      const { clauses, params } = buildFilterClauses(filter);
      const where = ['memories_fts MATCH ?', ...clauses].join(' AND ');
      const rows = sqlite
        .prepare(
          'SELECT m.*, bm25(memories_fts) AS rank FROM memories m JOIN memories_fts ON memories_fts.rowid = m.rowid WHERE ' +
            where +
            ' ORDER BY rank ASC LIMIT ?',
        )
        .all(ftsQuery, ...params, limit) as (MemoryRow & { rank: number })[];
      return rows.map((row) => {
        const { rank, ...memoryRow } = row;
        return { entry: rowToEntry(memoryRow as MemoryRow), bm25: rank } satisfies MemorySearchCandidate;
      });
    },

    searchLike(terms, filter, limit) {
      if (terms.length === 0) {
        return [];
      }
      const { clauses, params } = buildFilterClauses(filter);
      for (const term of terms) {
        const pattern = '%' + escapeLikeTerm(term) + '%';
        clauses.push(`(content LIKE ? ESCAPE '${LIKE_ESCAPE}' OR "key" LIKE ? ESCAPE '${LIKE_ESCAPE}')`);
        params.push(pattern, pattern);
      }
      const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : '';
      return selectMany(
        `SELECT * FROM memories${where} ORDER BY updated_at DESC, id ASC LIMIT ?`,
        [...params, limit],
      );
    },

    syncFtsRow(entry) {
      store.removeFtsRow(entry.id);
      if (!isSearchable(entry)) {
        return;
      }
      const row = sqlite.prepare('SELECT rowid AS rowId FROM memories WHERE id = ?').get(entry.id) as
        | { rowId: number }
        | undefined;
      if (row === undefined) {
        return;
      }
      sqlite
        .prepare('INSERT INTO memories_fts (rowid, "key", content) VALUES (?, ?, ?)')
        .run(row.rowId, entry.key, entry.content);
    },

    removeFtsRow(memoryId) {
      const row = sqlite.prepare('SELECT rowid AS rowId FROM memories WHERE id = ?').get(memoryId) as
        | { rowId: number }
        | undefined;
      if (row !== undefined) {
        sqlite.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(row.rowId);
      }
    },

    insertEvent(event) {
      const parsed = MemoryEventSchema.parse(event);
      sqlite
        .prepare(
          'INSERT INTO memory_events (id, memory_id, session_id, action, before_json, after_json, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          parsed.id,
          parsed.memoryId,
          parsed.sessionId ?? null,
          parsed.action,
          parsed.before === undefined ? null : JSON.stringify(parsed.before),
          parsed.after === undefined ? null : JSON.stringify(parsed.after),
          parsed.actor,
          parsed.createdAt,
        );
    },

    listEvents(filter = {}) {
      const base = 'SELECT * FROM memory_events';
      const where = filter.memoryId === undefined ? '' : ' WHERE memory_id = ?';
      const params: unknown[] = filter.memoryId === undefined ? [] : [filter.memoryId];
      const limit = filter.limit !== undefined ? ' LIMIT ' + Math.max(1, Math.floor(filter.limit)) : '';
      const rows = sqlite
        .prepare(base + where + ' ORDER BY created_at ASC, rowid ASC' + limit)
        .all(...params) as MemoryEventRow[];
      return rows.map((row) => {
        const candidate: Record<string, unknown> = {
          id: row.id,
          memoryId: row.memory_id,
          action: row.action,
          actor: row.actor,
          createdAt: row.created_at,
        };
        if (row.session_id !== null) candidate.sessionId = row.session_id;
        if (row.before_json !== null) candidate.before = parseJson(row.before_json, 'before_json');
        if (row.after_json !== null) candidate.after = parseJson(row.after_json, 'after_json');
        const parsed = MemoryEventSchema.safeParse(candidate);
        if (!parsed.success) {
          throw new StorageError(`记忆事件 ${row.id} 校验失败：${parsed.error.message}`, 'invalid_data');
        }
        return parsed.data;
      });
    },
  };
  return store;
}
