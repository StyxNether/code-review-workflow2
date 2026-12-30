import type { UsageSummary } from '@cra2/protocol';
import type { StorageDatabase } from '../storage/database.js';
import { StorageError } from '../storage/errors.js';
import { createSessionStoreContext } from './store-context.js';
import { createSessionStoreMessages } from './store-messages.js';
import { createSessionStoreSessions } from './store-sessions.js';
import { createSessionStoreUsageSnapshots } from './store-usage-snapshots.js';
import type {
  AppendEventInput,
  AppendMessageInput,
  CallUsageRecord,
  ContextSnapshotRecord,
  CreateContextSnapshotInput,
  CreateSessionInput,
  EventRecord,
  MessageRecord,
  RecordCallUsageInput,
  RunRecord,
  SessionContextStatePatch,
  SessionPatch,
  SessionRecord,
  TurnRecord,
} from './types.js';

export { validateEventPayload } from './store-validation.js';

/** Storage port for sessions, messages, turns, runs, durable events, usage and snapshots. */
export interface SessionStore {
  createSession(input: CreateSessionInput): Promise<SessionRecord>;
  getSession(id: string): SessionRecord | undefined;
  listSessions(filter?: { workspaceId?: string; includeArchived?: boolean }): SessionRecord[];
  updateSession(id: string, patch: SessionPatch): Promise<SessionRecord | undefined>;
  updateContextState(id: string, patch: SessionContextStatePatch): Promise<SessionRecord | undefined>;
  deleteSession(id: string): Promise<boolean>;

  appendMessage(input: AppendMessageInput): Promise<MessageRecord>;
  getMessage(id: string): MessageRecord | undefined;
  listMessages(
    sessionId: string,
    options?: { epoch?: number; turnId?: string; afterSeq?: number; limit?: number },
  ): MessageRecord[];

  createTurn(input: {
    id?: string;
    sessionId: string;
    runId?: string;
    userMessageId?: string;
    clientMessageId?: string;
    status?: TurnRecord['status'];
  }): Promise<TurnRecord>;
  getTurn(id: string): TurnRecord | undefined;
  getTurnByClientMessageId(sessionId: string, clientMessageId: string): TurnRecord | undefined;
  listTurns(sessionId: string): TurnRecord[];
  updateTurn(
    id: string,
    patch: { runId?: string | null; status?: TurnRecord['status']; finishedAt?: string | null; userMessageId?: string },
  ): Promise<TurnRecord | undefined>;

  createRun(input: {
    id?: string;
    sessionId: string;
    kind: RunRecord['kind'];
    model: string;
    permissionMode: RunRecord['permissionMode'];
    status?: RunRecord['status'];
  }): Promise<RunRecord>;
  getRun(id: string): RunRecord | undefined;
  listRuns(sessionId: string): RunRecord[];
  findRunningRun(sessionId: string): RunRecord | undefined;
  updateRun(
    id: string,
    patch: {
      status?: RunRecord['status'];
      finishedAt?: string | null;
      usageSummary?: UsageSummary;
      error?: RunRecord['error'];
    },
  ): Promise<RunRecord | undefined>;

  appendEvent(sessionId: string, input: AppendEventInput): Promise<EventRecord>;
  listEvents(
    sessionId: string,
    options?: { afterSeq?: number; runId?: string; limit?: number },
  ): EventRecord[];

  recordCallUsage(input: RecordCallUsageInput): Promise<CallUsageRecord>;
  listCallUsage(sessionId: string, options?: { runId?: string }): CallUsageRecord[];
  summarizeUsage(filter: { sessionId?: string; runId?: string }): UsageSummary;
  latestCallUsage(sessionId: string): CallUsageRecord | undefined;

  createSnapshot(input: CreateContextSnapshotInput): Promise<ContextSnapshotRecord>;
  listSnapshots(sessionId: string): ContextSnapshotRecord[];
  latestSnapshot(sessionId: string, epoch?: number): ContextSnapshotRecord | undefined;
}

export interface SessionStoreOptions {
  /** Observability sink for best-effort artifact cleanup failures after deletion. */
  onArtifactCleanupError?: (info: { sessionId: string; path: string; error: unknown }) => void;
}

/** SQLite-backed session store. Writes are serialized through the single writer. */
export function createSessionStore(
  database: StorageDatabase,
  options: SessionStoreOptions = {},
): SessionStore {
  const holder: { current?: SessionStore } = {};
  const ctx = createSessionStoreContext(database, () => {
    if (holder.current === undefined) {
      throw new StorageError('会话存储尚未初始化', 'unrecoverable');
    }
    return holder.current;
  });
  const store: SessionStore = {
    ...createSessionStoreSessions(ctx, options),
    ...createSessionStoreMessages(ctx),
    ...createSessionStoreUsageSnapshots(ctx),
  };
  holder.current = store;
  return store;
}
