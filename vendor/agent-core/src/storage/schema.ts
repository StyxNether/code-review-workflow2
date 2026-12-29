import { index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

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
    redacted: integer('redacted').notNull().default(0),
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

/** Sessions (Design §11.1) plus context continuity state stored alongside. */
export const sessionsTable = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id'),
  title: text('title').notNull(),
  modelRef: text('model_ref').notNull(),
  permissionMode: text('permission_mode').notNull(),
  status: text('status').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  archived: integer('archived').notNull().default(0),
  staticPrefixFingerprint: text('static_prefix_fingerprint'),
  contextEpoch: integer('context_epoch').notNull().default(0),
  maxContextTokens: integer('max_context_tokens'),
  systemPrompt: text('system_prompt'),
  toolsCanonicalJson: text('tools_canonical_json'),
  lastRequestStaticPrefixFingerprint: text('last_request_static_prefix_fingerprint'),
  lastRequestPrefixFingerprint: text('last_request_prefix_fingerprint'),
  lastRequestHistoryJson: text('last_request_history_json'),
  lastRequestEpoch: integer('last_request_epoch'),
  memoryExtractedAt: text('memory_extracted_at'),
});

/** Append-only conversation and injected messages. */
export const messagesTable = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    seq: integer('seq').notNull(),
    role: text('role').notNull(),
    kind: text('kind').notNull(),
    contentJson: text('content_json').notNull(),
    toolCallsJson: text('tool_calls_json'),
    toolCallId: text('tool_call_id'),
    internal: integer('internal').notNull().default(0),
    turnId: text('turn_id'),
    epoch: integer('epoch').notNull().default(0),
    coversSeqStart: integer('covers_seq_start'),
    coversSeqEnd: integer('covers_seq_end'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('idx_messages_session_epoch').on(table.sessionId, table.epoch),
    index('idx_messages_session_turn').on(table.sessionId, table.turnId),
  ],
);

/** Turns (one user message + its run) with client-message idempotency. */
export const turnsTable = sqliteTable('turns', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  runId: text('run_id'),
  userMessageId: text('user_message_id'),
  clientMessageId: text('client_message_id'),
  status: text('status').notNull(),
  createdAt: text('created_at').notNull(),
  finishedAt: text('finished_at'),
});

/** Agent runs. */
export const runsTable = sqliteTable('runs', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  kind: text('kind').notNull(),
  status: text('status').notNull(),
  model: text('model').notNull(),
  startedAt: text('started_at').notNull(),
  finishedAt: text('finished_at'),
  usageJson: text('usage_json'),
  errorJson: text('error_json'),
  permissionMode: text('permission_mode').notNull(),
});

/** Durable events only (`UNIQUE(session_id, seq)`). */
export const eventsTable = sqliteTable('events', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  runId: text('run_id'),
  seq: integer('seq').notNull(),
  type: text('type').notNull(),
  dataJson: text('data_json').notNull(),
  createdAt: text('created_at').notNull(),
});

/** Per-call usage and cache attribution (Design §8.3). */
export const callUsageTable = sqliteTable('call_usage', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  runId: text('run_id'),
  callIndex: integer('call_index').notNull(),
  model: text('model').notNull(),
  inputTokens: integer('input_tokens').notNull(),
  outputTokens: integer('output_tokens').notNull(),
  cachedTokens: integer('cached_tokens'),
  reasoningTokens: integer('reasoning_tokens'),
  cacheHitRate: real('cache_hit_rate'),
  staticPrefixFingerprint: text('static_prefix_fingerprint'),
  requestPrefixFingerprint: text('request_prefix_fingerprint'),
  contextEpoch: integer('context_epoch'),
  durationMs: integer('duration_ms'),
  finishReason: text('finish_reason'),
  toolCallCount: integer('tool_call_count'),
  createdAt: text('created_at').notNull(),
});

/** Compaction snapshots describing each new context epoch. */
export const contextSnapshotsTable = sqliteTable('context_snapshots', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  epoch: integer('epoch').notNull(),
  summaryMessageId: text('summary_message_id'),
  retainedFromSeq: integer('retained_from_seq'),
  coversSeqStart: integer('covers_seq_start').notNull(),
  coversSeqEnd: integer('covers_seq_end').notNull(),
  tokensBefore: integer('tokens_before').notNull(),
  tokensAfter: integer('tokens_after').notNull(),
  summaryTokens: integer('summary_tokens').notNull(),
  createdAt: text('created_at').notNull(),
});

/** SQLite is the single source of truth for memories (Design §9). */
export const memoriesTable = sqliteTable(
  'memories',
  {
    id: text('id').primaryKey(),
    scope: text('scope').notNull(),
    projectId: text('project_id'),
    kind: text('kind').notNull(),
    key: text('key').notNull(),
    content: text('content').notNull(),
    evidenceJson: text('evidence_json').notNull(),
    status: text('status').notNull(),
    origin: text('origin').notNull(),
    quarantined: integer('quarantined').notNull().default(0),
    supersedesId: text('supersedes_id'),
    validFrom: text('valid_from'),
    validUntil: text('valid_until'),
    importance: real('importance').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    lastUsedAt: text('last_used_at'),
    accessCount: integer('access_count').notNull().default(0),
    deletedAt: text('deleted_at'),
  },
  (table) => [
    index('idx_memories_scope_project_key').on(table.scope, table.projectId, table.key),
    index('idx_memories_status').on(table.status),
  ],
);

/** Append-only memory audit trail. */
export const memoryEventsTable = sqliteTable('memory_events', {
  id: text('id').primaryKey(),
  memoryId: text('memory_id').notNull(),
  sessionId: text('session_id'),
  action: text('action').notNull(),
  beforeJson: text('before_json'),
  afterJson: text('after_json'),
  actor: text('actor').notNull(),
  createdAt: text('created_at').notNull(),
});

/** Persisted review results (Design §10.3 / §11.1). */
export const reviewsTable = sqliteTable(
  'reviews',
  {
    id: text('id').primaryKey(),
    runId: text('run_id').notNull(),
    sessionId: text('session_id').notNull(),
    workspaceId: text('workspace_id'),
    kind: text('kind').notNull(),
    targetJson: text('target_json').notNull(),
    resultJson: text('result_json').notNull(),
    reportPath: text('report_path'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('idx_reviews_run_id').on(table.runId),
    index('idx_reviews_session').on(table.sessionId),
  ],
);

export const storageSchema = {
  workspacesTable,
  approvalsTable,
  fileSnapshotsTable,
  patchJournalTable,
  sessionsTable,
  messagesTable,
  turnsTable,
  runsTable,
  eventsTable,
  callUsageTable,
  contextSnapshotsTable,
  memoriesTable,
  memoryEventsTable,
  reviewsTable,
};
