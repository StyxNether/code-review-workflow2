import {
  ApprovalSchema,
  type Approval,
  type ApprovalDecision,
  type ApprovalStatus,
} from '@cra2/protocol';
import { and, asc, eq } from 'drizzle-orm';
import type { StorageDatabase } from './database.js';
import { StorageError } from './errors.js';
import { approvalsTable } from './schema.js';

export interface ApprovalListFilter {
  status?: ApprovalStatus;
  sessionId?: string;
  runId?: string;
}

/** Storage port for persisted approval resources (Design §7.4). */
export interface ApprovalStore {
  create(approval: Approval): Approval;
  get(id: string): Approval | undefined;
  list(filter?: ApprovalListFilter): Approval[];
  /**
   * Atomically resolves a pending approval. Returns undefined when the row is
   * missing or already resolved (callers surface a conflict).
   */
  decide(id: string, decision: ApprovalDecision, resolvedAt: string): Approval | undefined;
  /** Marks pending approvals as cancelled (run/session cancellation). */
  cancelPending(filter: { sessionId?: string; runId?: string }, resolvedAt: string): Approval[];
  /** Marks pending approvals whose deadline has passed as expired. */
  expirePending(now: Date): Approval[];
}

type ApprovalRow = typeof approvalsTable.$inferSelect;

function parseJson(raw: string | null, field: string): unknown {
  if (raw === null) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new StorageError(
      `审批记录字段 ${field} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
      'invalid_data',
      { cause: error },
    );
  }
}

function rowToApproval(row: ApprovalRow): Approval {
  const candidate: Record<string, unknown> = {
    id: row.id,
    sessionId: row.sessionId,
    runId: row.runId,
    toolCallId: row.toolCallId,
    tool: row.tool,
    args: parseJson(row.argsJson, 'args_json'),
    risk: parseJson(row.riskJson, 'risk_json'),
    status: row.status,
    createdAt: row.createdAt,
    timeoutMs: row.timeoutMs,
  };
  if (row.purpose !== null) {
    candidate.purpose = row.purpose;
  }
  if (row.command !== null) {
    candidate.command = row.command;
  }
  if (row.previewJson !== null) {
    candidate.preview = parseJson(row.previewJson, 'preview_json');
  }
  if (row.decisionJson !== null) {
    candidate.decision = parseJson(row.decisionJson, 'decision_json');
  }
  if (row.resolvedAt !== null) {
    candidate.resolvedAt = row.resolvedAt;
  }
  const parsed = ApprovalSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new StorageError(`审批记录 ${row.id} 校验失败：${parsed.error.message}`, 'invalid_data');
  }
  return parsed.data;
}

function approvalToRow(approval: Approval): ApprovalRow {
  return {
    id: approval.id,
    sessionId: approval.sessionId,
    runId: approval.runId,
    toolCallId: approval.toolCallId,
    tool: approval.tool,
    argsJson: JSON.stringify(approval.args ?? null),
    purpose: approval.purpose ?? null,
    command: approval.command ?? null,
    previewJson: approval.preview === undefined ? null : JSON.stringify(approval.preview),
    riskJson: JSON.stringify(approval.risk),
    status: approval.status,
    decisionJson: approval.decision === undefined ? null : JSON.stringify(approval.decision),
    createdAt: approval.createdAt,
    resolvedAt: approval.resolvedAt ?? null,
    timeoutMs: approval.timeoutMs,
  };
}

/** SQLite-backed approval store. All state transitions are conditional updates. */
export function createApprovalStore(database: StorageDatabase): ApprovalStore {
  const { orm, sqlite } = database;

  function selectById(id: string): Approval | undefined {
    const row = orm.select().from(approvalsTable).where(eq(approvalsTable.id, id)).get();
    return row === undefined ? undefined : rowToApproval(row);
  }

  function resolveWithStatus(
    id: string,
    status: ApprovalStatus,
    decision: ApprovalDecision,
    resolvedAt: string,
  ): Approval | undefined {
    const result = sqlite
      .prepare(
        `UPDATE approvals
         SET status = ?, decision_json = ?, resolved_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(status, JSON.stringify(decision), resolvedAt, id);
    if (result.changes === 0) {
      return undefined;
    }
    return selectById(id);
  }

  const store: ApprovalStore = {
    create(approval) {
      const parsed = ApprovalSchema.parse(approval);
      orm.insert(approvalsTable).values(approvalToRow(parsed)).run();
      return parsed;
    },
    get(id) {
      return selectById(id);
    },
    list(filter = {}) {
      const conditions = [];
      if (filter.status !== undefined) {
        conditions.push(eq(approvalsTable.status, filter.status));
      }
      if (filter.sessionId !== undefined) {
        conditions.push(eq(approvalsTable.sessionId, filter.sessionId));
      }
      if (filter.runId !== undefined) {
        conditions.push(eq(approvalsTable.runId, filter.runId));
      }
      const base = orm.select().from(approvalsTable);
      const rows =
        conditions.length === 0
          ? base.orderBy(asc(approvalsTable.createdAt)).all()
          : base
              .where(conditions.length === 1 ? conditions[0] : and(...conditions))
              .orderBy(asc(approvalsTable.createdAt))
              .all();
      return rows.map(rowToApproval);
    },
    decide(id, decision, resolvedAt) {
      const current = selectById(id);
      if (current === undefined || current.status !== 'pending') {
        return undefined;
      }
      const nextStatus: ApprovalStatus = decision.allow ? 'approved' : 'denied';
      return resolveWithStatus(id, nextStatus, decision, resolvedAt);
    },
    cancelPending(filter, resolvedAt) {
      const conditions = [eq(approvalsTable.status, 'pending')];
      if (filter.sessionId !== undefined) {
        conditions.push(eq(approvalsTable.sessionId, filter.sessionId));
      }
      if (filter.runId !== undefined) {
        conditions.push(eq(approvalsTable.runId, filter.runId));
      }
      const pending = orm
        .select()
        .from(approvalsTable)
        .where(and(...conditions))
        .orderBy(asc(approvalsTable.createdAt))
        .all()
        .map(rowToApproval);
      const cancelled: Approval[] = [];
      for (const approval of pending) {
        const decision: ApprovalDecision = {
          allow: false,
          scope: 'once',
          decidedBy: 'cancel',
          reason: '运行已取消',
        };
        const updated = resolveWithStatus(approval.id, 'cancelled', decision, resolvedAt);
        if (updated !== undefined) {
          cancelled.push(updated);
        }
      }
      return cancelled;
    },
    expirePending(now) {
      const pending = orm
        .select()
        .from(approvalsTable)
        .where(eq(approvalsTable.status, 'pending'))
        .orderBy(asc(approvalsTable.createdAt))
        .all()
        .map(rowToApproval);
      const expired: Approval[] = [];
      for (const approval of pending) {
        const deadline = Date.parse(approval.createdAt) + approval.timeoutMs;
        if (Number.isFinite(deadline) && deadline <= now.getTime()) {
          const decision: ApprovalDecision = {
            allow: false,
            scope: 'once',
            decidedBy: 'timeout',
            reason: '审批超时',
          };
          const updated = resolveWithStatus(approval.id, 'expired', decision, now.toISOString());
          if (updated !== undefined) {
            expired.push(updated);
          }
        }
      }
      return expired;
    },
  };
  return store;
}

/** Marks pending approvals as expired without scanning (SQL helper for tests). */
export function countPendingApprovals(database: StorageDatabase): number {
  const row = database.sqlite
    .prepare("SELECT COUNT(*) AS count FROM approvals WHERE status = 'pending'")
    .get() as { count: number };
  return row.count;
}
