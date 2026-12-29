import { createApprovalStore, type ApprovalStore } from './approval-store.js';
import { openStorageDatabase, type StorageDatabase, type StorageDatabaseOptions } from './database.js';
import {
  createPatchJournalStore,
  type PatchJournalStore,
} from './patch-journal.js';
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
export * from './snapshot-store.js';
export * from './workspace-store.js';

export interface StorageOptions extends StorageDatabaseOptions {
  /** Run startup recovery of incomplete patch journals (default true). */
  recoverOnOpen?: boolean;
}

export interface Storage {
  database: StorageDatabase;
  workspaces: WorkspaceStore;
  approvals: ApprovalStore;
  snapshots: SnapshotStore;
  patchJournals: PatchJournalStore;
  recovery: PatchRecoveryReport;
  close(): void;
}

/**
 * Opens the SQLite storage layer, applies migrations, wires the M2 stores and
 * recovers incomplete patch journals before the service becomes available.
 */
export function createStorage(options: StorageOptions): Storage {
  const database = openStorageDatabase(options);
  const workspaces = createWorkspaceStore(database);
  const approvals = createApprovalStore(database);
  const snapshots = createSnapshotStore(database);
  const patchJournals = createPatchJournalStore(database);
  const recovery =
    options.recoverOnOpen === false
      ? { recovered: [] }
      : recoverIncompletePatchJournals(database, patchJournals);
  return {
    database,
    workspaces,
    approvals,
    snapshots,
    patchJournals,
    recovery,
    close() {
      database.close();
    },
  };
}
