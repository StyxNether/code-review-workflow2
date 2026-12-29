import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Workspace registry rows (Design §11.1). */
export const workspacesTable = sqliteTable('workspaces', {
  id: text('id').primaryKey(),
  path: text('path').notNull(),
  pathReal: text('path_real').notNull(),
  name: text('name').notNull(),
  createdAt: text('created_at').notNull(),
});

/** Persisted approval resources (Design §7.4 / §11.1). */
export const approvalsTable = sqliteTable(
  'approvals',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    runId: text('run_id').notNull(),
    toolCallId: text('tool_call_id').notNull(),
    tool: text('tool').notNull(),
    argsJson: text('args_json').notNull(),
    purpose: text('purpose'),
    command: text('command'),
    previewJson: text('preview_json'),
    riskJson: text('risk_json').notNull(),
    status: text('status').notNull(),
    decisionJson: text('decision_json'),
    createdAt: text('created_at').notNull(),
    resolvedAt: text('resolved_at'),
    timeoutMs: integer('timeout_ms').notNull(),
  },
  (table) => [
    index('idx_approvals_status').on(table.status),
    index('idx_approvals_session').on(table.sessionId),
  ],
);

/** Pre-write file snapshots for turn-level rollback (Design §6.4 / §11.1). */
export const fileSnapshotsTable = sqliteTable(
  'file_snapshots',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    runId: text('run_id'),
    turnId: text('turn_id'),
    path: text('path').notNull(),
    beforeExists: integer('before_exists').notNull(),
    beforeHash: text('before_hash'),
    afterHash: text('after_hash'),
    backupPath: text('backup_path'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('idx_file_snapshots_session_turn').on(table.sessionId, table.turnId),
    index('idx_file_snapshots_session').on(table.sessionId),
  ],
);

/** Journaled apply_patch commit log for crash recovery (Design §6.4 / §11.1). */
export const patchJournalTable = sqliteTable(
  'patch_journal',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    runId: text('run_id'),
    toolCallId: text('tool_call_id'),
    status: text('status').notNull(),
    entriesJson: text('entries_json').notNull(),
    journalPath: text('journal_path'),
    createdAt: text('created_at').notNull(),
    finishedAt: text('finished_at'),
  },
  (table) => [index('idx_patch_journal_status').on(table.status)],
);

export const storageSchema = {
  workspacesTable,
  approvalsTable,
  fileSnapshotsTable,
  patchJournalTable,
};
