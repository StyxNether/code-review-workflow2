import type { JsonPatchOperation } from './json-patch.js';
import type { WorkflowSpec } from './spec-schema.js';

/** Revision lifecycle state stored in `spec_revisions`. */
export type SpecRevisionStatus = 'proposed' | 'approved' | 'rejected';

export interface SpecRevision {
  readonly id: string;
  readonly workflowId: string;
  readonly parentRevisionId?: string;
  readonly spec: WorkflowSpec;
  readonly specHash: string;
  readonly patch?: readonly JsonPatchOperation[];
  readonly diff?: string;
  readonly actor: string;
  readonly rationale: string;
  readonly status: SpecRevisionStatus;
  readonly createdAt: string;
  readonly decidedAt?: string;
  readonly decidedBy?: string;
  readonly reason?: string;
}

/** Raw `spec_revisions` row shape as persisted by SQLite. */
export interface SpecRevisionDbRow {
  id: string;
  workflow_id: string;
  parent_revision_id: string | null;
  spec_json: string;
  spec_hash: string;
  patch_json: string | null;
  diff: string | null;
  actor: string;
  rationale: string;
  status: SpecRevisionStatus;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
  reason: string | null;
}

/** Maps a persisted revision row into the public revision shape. */
export function rowToRevision(row: SpecRevisionDbRow): SpecRevision {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    ...(row.parent_revision_id !== null ? { parentRevisionId: row.parent_revision_id } : {}),
    spec: JSON.parse(row.spec_json) as WorkflowSpec,
    specHash: row.spec_hash,
    ...(row.patch_json !== null
      ? { patch: JSON.parse(row.patch_json) as JsonPatchOperation[] }
      : {}),
    ...(row.diff !== null ? { diff: row.diff } : {}),
    actor: row.actor,
    rationale: row.rationale,
    status: row.status,
    createdAt: row.created_at,
    ...(row.decided_at !== null ? { decidedAt: row.decided_at } : {}),
    ...(row.decided_by !== null ? { decidedBy: row.decided_by } : {}),
    ...(row.reason !== null ? { reason: row.reason } : {}),
  };
}

/** Restores a stored normalized diff into JSON Patch operations; malformed text degrades to an empty list. */
export function parseDiffOperations(diff: string): JsonPatchOperation[] {
  if (diff.length === 0) return [];
  try {
    return JSON.parse(diff) as JsonPatchOperation[];
  } catch {
    return [];
  }
}

/** Serializes normalized diff operations in the persisted pretty-printed form. */
export function serializeDiffOperations(operations: readonly JsonPatchOperation[]): string {
  return JSON.stringify(operations, null, 2);
}
