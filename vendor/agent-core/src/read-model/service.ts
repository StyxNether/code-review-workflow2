import type { Approval, ReviewRecord, SessionChange, UsageSummary } from '@cra2/protocol';
import type { ReviewFilter } from '../review/store.js';
import type {
  CallUsageRecord,
  ContextSnapshotRecord,
  EventRecord,
  MessageRecord,
  RunRecord,
  SessionRecord,
  TurnRecord,
} from '../session/types.js';
import type { ApprovalListFilter } from '../storage/approval-store.js';
import type { Storage } from '../storage/index.js';
import type { WorkspaceRecord } from '../storage/workspace-store.js';
import type { Workspace } from '../workspace/workspace.js';
import { computeSessionChanges } from './changes.js';

export interface CoreReadModelOptions {
  storage: Storage;
  /**
   * Workspace factory used to classify and mask credential paths in session
   * change previews. Required so omitting it can never leak credential diffs.
   */
  workspaceFactory: (root: string) => Workspace;
}

/** Aggregated session detail records (mapped to DTOs by the HTTP layer). */
export interface SessionDetailData {
  session: SessionRecord;
  workspace?: WorkspaceRecord;
  messages: MessageRecord[];
  turns: TurnRecord[];
  runs: RunRecord[];
  usage: UsageSummary;
  callUsage: CallUsageRecord[];
  snapshots: ContextSnapshotRecord[];
  pendingApprovals: Approval[];
  reviews: ReviewRecord[];
  changes: SessionChange[];
}

export interface UsageSessionSummary {
  sessionId: string;
  title: string;
  summary: UsageSummary;
}

export interface UsageOverview {
  summary: UsageSummary;
  sessions: UsageSessionSummary[];
  sessionId?: string;
  calls?: CallUsageRecord[];
}

export interface EventListFilter {
  afterSeq?: number;
  runId?: string;
  limit?: number;
}

/**
 * Read-model facade over core storage stores so server routes and other
 * callers never read storage ports directly (Design §3.1/§12.1).
 */
export interface CoreReadModel {
  getSessionDetail(sessionId: string): SessionDetailData | undefined;
  getMessage(id: string): MessageRecord | undefined;
  getTurnByClientMessageId(sessionId: string, clientMessageId: string): TurnRecord | undefined;
  /** Lightweight run list for callers that must not build the full session detail. */
  listRuns(sessionId: string): RunRecord[];
  findRunningRun(sessionId: string): RunRecord | undefined;
  listEvents(sessionId: string, filter?: EventListFilter): EventRecord[];
  latestEventSeq(sessionId: string): number;
  listApprovals(filter?: ApprovalListFilter): Approval[];
  getApproval(id: string): Approval | undefined;
  listReviews(filter?: ReviewFilter): ReviewRecord[];
  getReview(id: string): ReviewRecord | undefined;
  getReviewByRunId(runId: string): ReviewRecord | undefined;
  /** Global usage or one session's usage; undefined when the requested session is missing. */
  getUsageOverview(sessionId?: string): UsageOverview | undefined;
  listSessionChanges(sessionId: string): SessionChange[];
}

export function createCoreReadModel(options: CoreReadModelOptions): CoreReadModel {
  const { storage } = options;
  const changesFor = (sessionId: string): SessionChange[] =>
    computeSessionChanges({ storage, sessionId, workspaceFactory: options.workspaceFactory });

  const model: CoreReadModel = {
    getSessionDetail(sessionId) {
      const session = storage.sessions.getSession(sessionId);
      if (session === undefined) {
        return undefined;
      }
      const workspaceRecord =
        session.workspaceId !== undefined ? storage.workspaces.get(session.workspaceId) : undefined;
      return {
        session,
        ...(workspaceRecord !== undefined ? { workspace: workspaceRecord } : {}),
        messages: storage.sessions.listMessages(session.id),
        turns: storage.sessions.listTurns(session.id),
        runs: storage.sessions.listRuns(session.id),
        usage: storage.sessions.summarizeUsage({ sessionId: session.id }),
        callUsage: storage.sessions.listCallUsage(session.id),
        snapshots: storage.sessions.listSnapshots(session.id),
        pendingApprovals: storage.approvals.list({ status: 'pending', sessionId: session.id }),
        reviews: storage.reviews.list({ sessionId: session.id }),
        changes: changesFor(session.id),
      };
    },

    getMessage(id) {
      return storage.sessions.getMessage(id);
    },

    getTurnByClientMessageId(sessionId, clientMessageId) {
      return storage.sessions.getTurnByClientMessageId(sessionId, clientMessageId);
    },

    listRuns(sessionId) {
      return storage.sessions.listRuns(sessionId);
    },

    findRunningRun(sessionId) {
      return storage.sessions.findRunningRun(sessionId);
    },

    listEvents(sessionId, filter = {}) {
      return storage.sessions.listEvents(sessionId, filter);
    },

    latestEventSeq(sessionId) {
      return storage.sessions.listEvents(sessionId).at(-1)?.seq ?? 0;
    },

    listApprovals(filter = {}) {
      return storage.approvals.list(filter);
    },

    getApproval(id) {
      return storage.approvals.get(id);
    },

    listReviews(filter = {}) {
      return storage.reviews.list(filter);
    },

    getReview(id) {
      return storage.reviews.get(id);
    },

    getReviewByRunId(runId) {
      return storage.reviews.getByRunId(runId);
    },

    getUsageOverview(sessionId) {
      const allSessions = storage.sessions.listSessions({ includeArchived: true });
      const sessions: UsageSessionSummary[] = allSessions
        .map((session) => ({
          sessionId: session.id,
          title: session.title,
          summary: storage.sessions.summarizeUsage({ sessionId: session.id }),
        }))
        .filter((entry) => entry.summary.calls > 0);
      if (sessionId !== undefined) {
        if (storage.sessions.getSession(sessionId) === undefined) {
          return undefined;
        }
        return {
          summary: storage.sessions.summarizeUsage({ sessionId }),
          sessions,
          sessionId,
          calls: storage.sessions.listCallUsage(sessionId),
        };
      }
      return {
        summary: storage.sessions.summarizeUsage({}),
        sessions,
      };
    },

    listSessionChanges(sessionId) {
      return changesFor(sessionId);
    },
  };

  return model;
}
