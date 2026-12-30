import { createMemoryStore } from '../memory/store.js';
import { createReviewStore, type ReviewStore } from '../review/store.js';
import type { MemoryStore } from '../memory/types.js';
import { recoverSessionState } from '../session/recovery.js';
import { createSessionStore, type SessionStore, type SessionStoreOptions } from '../session/store.js';
import type { SessionRecoveryReport } from '../session/types.js';
import { createApprovalStore, type ApprovalStore } from './approval-store.js';
import { openStorageDatabase, type StorageDatabase, type StorageDatabaseOptions } from './database.js';
import { createPatchJournalStore, type PatchJournalStore } from './patch-journal.js';
import { recoverIncompletePatchJournals, type PatchRecoveryReport } from './patch-recovery.js';
import { createSnapshotStore, type SnapshotStore } from './snapshot-store.js';
import { createWorkspaceStore, type WorkspaceStore } from './workspace-store.js';

export * from './approval-store.js';
export * from './database.js';
export * from './errors.js';
export * from './migrations.js';
export * from './patch-journal.js';
export * from './patch-recovery.js';
export * from './schema.js';
export * from './session-artifacts.js';
export * from './snapshot-store.js';
export * from './workspace-store.js';

export interface StorageOptions extends StorageDatabaseOptions {
  /** Run startup recovery of incomplete patch journals/sessions (default true). */
  recoverOnOpen?: boolean;
  /** Observability sink for best-effort session artifact cleanup failures. */
  onArtifactCleanupError?: SessionStoreOptions['onArtifactCleanupError'];
}

export interface Storage {
  database: StorageDatabase;
  workspaces: WorkspaceStore;
  approvals: ApprovalStore;
  snapshots: SnapshotStore;
  patchJournals: PatchJournalStore;
  sessions: SessionStore;
  memories: MemoryStore;
  reviews: ReviewStore;
  recovery: PatchRecoveryReport;
  sessionRecovery: SessionRecoveryReport;
  close(): void;
}

/**
 * Opens the SQLite storage layer, applies migrations, wires the stores and
 * recovers incomplete patch journals and interrupted session runs before the
 * service becomes available.
 */
export function createStorage(options: StorageOptions): Storage {
  const database = openStorageDatabase(options);
  const workspaces = createWorkspaceStore(database);
  const approvals = createApprovalStore(database);
  const snapshots = createSnapshotStore(database);
  const patchJournals = createPatchJournalStore(database);
  const sessions = createSessionStore(database, {
    ...(options.onArtifactCleanupError !== undefined
      ? { onArtifactCleanupError: options.onArtifactCleanupError }
      : {}),
  });
  const memories = createMemoryStore(database);
  const reviews = createReviewStore(database);
  const recovery =
    options.recoverOnOpen === false
      ? { recovered: [] }
      : recoverIncompletePatchJournals(database, patchJournals);
  const sessionRecovery: SessionRecoveryReport =
    options.recoverOnOpen === false
      ? { interruptedRuns: [], cancelledApprovals: 0, expiredApprovals: 0 }
      : recoverSessionState(database, approvals, database.clock);
  return {
    database,
    workspaces,
    approvals,
    snapshots,
    patchJournals,
    sessions,
    memories,
    reviews,
    recovery,
    sessionRecovery,
    close() {
      database.close();
    },
  };
}
