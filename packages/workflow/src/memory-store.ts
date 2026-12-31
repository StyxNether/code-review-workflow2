import {
  RoleMemoryEntrySchema,
  type RoleMemoryEntry,
  type RoleMemoryEvidence,
  type RoleMemoryScope,
} from './memory-schema.js';
import { scopeIdOf } from './memory-fold.js';

/**
 * SQLite row shapes and pure row ↔ entry mapping helpers for the rebuildable
 * role-memory projection tables.
 */

export interface EntryDbRow {
  entry_id: string;
  role: string;
  scope: string;
  scope_id: string;
  kind: string;
  memory_key: string;
  content: string;
  evidence_json: string;
  status: string;
  supersedes: string | null;
  valid_from: string | null;
  valid_until: string | null;
  importance: number;
  authored_by: string;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  access_count: number;
  batch_id: string | null;
  source_event_id: string | null;
}

export interface EventDbRow {
  role: string;
  event_id: string;
  idempotency_key: string;
  event_type: string;
  scope: string;
  scope_id: string;
  entry_id: string | null;
  target_id: string | null;
  actor: string;
  batch_id: string | null;
  ts: string;
  line_no: number;
  event_json: string;
}

export interface CompactionDbRow {
  batch_id: string;
  role: string;
  scope: string;
  scope_id: string;
  reason: string | null;
  summary_json: string;
  created_at: string;
  rolled_back_at: string | null;
}

export interface ProjectionDbRow {
  role: string;
  byte_offset: number;
  line_count: number;
  checksum: string;
  event_count: number;
  entry_count: number;
  updated_at: string;
}

export function rowToEntry(row: EntryDbRow): RoleMemoryEntry {
  const scope = row.scope as RoleMemoryScope;
  const evidence = JSON.parse(row.evidence_json) as RoleMemoryEvidence[];
  return RoleMemoryEntrySchema.parse({
    id: row.entry_id,
    role: row.role,
    scope,
    ...(scope === 'session' ? { sessionId: row.scope_id } : { projectId: row.scope_id }),
    kind: row.kind,
    key: row.memory_key,
    content: row.content,
    evidence,
    status: row.status,
    ...(row.supersedes !== null ? { supersedes: row.supersedes } : {}),
    ...(row.valid_from !== null ? { validFrom: row.valid_from } : {}),
    ...(row.valid_until !== null ? { validUntil: row.valid_until } : {}),
    importance: row.importance,
    authoredBy: row.authored_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last_used_at !== null ? { lastUsedAt: row.last_used_at } : {}),
    accessCount: row.access_count,
    ...(row.batch_id !== null ? { batchId: row.batch_id } : {}),
  });
}

export function entryToDb(entry: RoleMemoryEntry, sourceEventId?: string | null): EntryDbRow {
  return {
    entry_id: entry.id,
    role: entry.role,
    scope: entry.scope,
    scope_id: scopeIdOf(entry),
    kind: entry.kind,
    memory_key: entry.key,
    content: entry.content,
    evidence_json: JSON.stringify(entry.evidence),
    status: entry.status,
    supersedes: entry.supersedes ?? null,
    valid_from: entry.validFrom ?? null,
    valid_until: entry.validUntil ?? null,
    importance: entry.importance,
    authored_by: entry.authoredBy,
    created_at: entry.createdAt,
    updated_at: entry.updatedAt,
    last_used_at: entry.lastUsedAt ?? null,
    access_count: entry.accessCount,
    batch_id: entry.batchId ?? null,
    source_event_id: sourceEventId ?? null,
  };
}
