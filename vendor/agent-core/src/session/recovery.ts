import type { DurableEventType } from '@cra2/protocol';
import type { ApprovalStore } from '../storage/approval-store.js';
import type { StorageDatabase } from '../storage/database.js';
import { makeId } from '../util/id.js';
import type { SessionRecoveryReport } from './types.js';

interface RunningRunRow {
  id: string;
  session_id: string;
}

function insertEventSync(
  database: StorageDatabase,
  sessionId: string,
  runId: string | undefined,
  type: DurableEventType,
  data: unknown,
  now: string,
): void {
  if (
    database.sqlite.prepare('SELECT 1 AS found FROM sessions WHERE id = ?').get(sessionId) === undefined
  ) {
    return;
  }
  const seqRow = database.sqlite
    .prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM events WHERE session_id = ?')
    .get(sessionId) as { maxSeq: number };
  database.sqlite
    .prepare(
      'INSERT INTO events (id, session_id, run_id, seq, type, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(makeId('evt'), sessionId, runId ?? null, seqRow.maxSeq + 1, type, JSON.stringify(data), now);
}

/**
 * Startup recovery (Design §11.2 / §7.4): incomplete runs become `interrupted`
 * (never auto-retried), their running turns become `failed`, and pending
 * approvals are expired or cancelled — never auto-approved. Synchronous so it
 * can run inside `createStorage` before the service is exposed.
 */
export function recoverSessionState(
  database: StorageDatabase,
  approvals: ApprovalStore,
  clock: () => Date = database.clock,
): SessionRecoveryReport {
  return database.transaction(() => {
    const nowDate = clock();
    const now = nowDate.toISOString();
    const runningRuns = database.sqlite
      .prepare("SELECT id, session_id FROM runs WHERE status = 'running' ORDER BY started_at ASC")
      .all() as RunningRunRow[];
    const interruptedRuns: SessionRecoveryReport['interruptedRuns'] = [];

    for (const run of runningRuns) {
      database.sqlite
        .prepare("UPDATE runs SET status = 'interrupted', finished_at = ? WHERE id = ? AND status = 'running'")
        .run(now, run.id);
      database.sqlite
        .prepare(
          "UPDATE turns SET status = 'failed', finished_at = ? WHERE session_id = ? AND run_id = ? AND status = 'running'",
        )
        .run(now, run.session_id, run.id);
      insertEventSync(
        database,
        run.session_id,
        run.id,
        'run.failed',
        {
          runId: run.id,
          error: { code: 'interrupted', message: '进程重启，运行已中断（不会自动重发请求）' },
        },
        now,
      );
      interruptedRuns.push({ runId: run.id, sessionId: run.session_id });
    }

    const expired = approvals.expirePending(nowDate);
    const cancelled = approvals.cancelPending({}, now);

    for (const approval of [...expired, ...cancelled]) {
      insertEventSync(
        database,
        approval.sessionId,
        approval.runId,
        'approval.resolved',
        {
          approvalId: approval.id,
          toolCallId: approval.toolCallId,
          status: approval.status,
          ...(approval.decision !== undefined ? { decision: approval.decision } : {}),
        },
        now,
      );
    }

    return {
      interruptedRuns,
      cancelledApprovals: cancelled.length,
      expiredApprovals: expired.length,
    };
  });
}
