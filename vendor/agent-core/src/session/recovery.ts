import type { DurableEventType, ToolCall } from '@cra2/protocol';
import { danglingToolErrorContent, findDanglingToolCalls } from '../agent/tool-backfill.js';
import { maskSecrets } from '../permissions/redact.js';
import type { ApprovalStore } from '../storage/approval-store.js';
import type { StorageDatabase } from '../storage/database.js';
import { makeId } from '../util/id.js';
import { validateEventPayload } from './store-validation.js';
import type { SessionRecoveryReport } from './types.js';

interface RunningRunRow {
  id: string;
  session_id: string;
}

interface RecoveryTurnRow {
  id: string;
  run_id: string | null;
  user_message_id: string | null;
  status: string;
}

interface RecoveryMessageRow {
  id: string;
  seq: number;
  role: string;
  tool_calls_json: string | null;
  tool_call_id: string | null;
  turn_id: string | null;
}

interface RecoveryEventRow {
  type: string;
  data_json: string;
}

const RECOVERY_INTERRUPT_REASON = '进程重启，运行已中断';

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
  // Validate payloads with the same schema the async store enforces so
  // recovery never persists malformed synthetic events.
  const validated = validateEventPayload(type, data);
  const seqRow = database.sqlite
    .prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM events WHERE session_id = ?')
    .get(sessionId) as { maxSeq: number };
  database.sqlite
    .prepare(
      'INSERT INTO events (id, session_id, run_id, seq, type, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(makeId('evt'), sessionId, runId ?? null, seqRow.maxSeq + 1, type, JSON.stringify(validated), now);
}

function insertSyntheticToolMessageSync(
  database: StorageDatabase,
  input: {
    sessionId: string;
    seq: number;
    content: string;
    toolCallId: string;
    turnId?: string;
    epoch: number;
    now: string;
  },
): string {
  const id = makeId('msg');
  database.sqlite
    .prepare(
      `INSERT INTO messages (
         id, session_id, seq, role, kind, content_json, tool_calls_json, tool_call_id,
         internal, turn_id, epoch, covers_seq_start, covers_seq_end, created_at
       ) VALUES (?, ?, ?, 'tool', 'tool', ?, NULL, ?, 0, ?, ?, NULL, NULL, ?)`,
    )
    .run(
      id,
      input.sessionId,
      input.seq,
      JSON.stringify({ text: input.content }),
      input.toolCallId,
      input.turnId ?? null,
      input.epoch,
      input.now,
    );
  return id;
}

function parseStoredToolCalls(raw: string | null): ToolCall[] | undefined {
  if (raw === null) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return undefined;
    }
    const calls: ToolCall[] = [];
    for (const entry of parsed) {
      if (
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as { id?: unknown }).id === 'string' &&
        typeof (entry as { name?: unknown }).name === 'string'
      ) {
        const candidate = entry as { id: string; name: string; args?: unknown };
        calls.push({
          id: candidate.id,
          name: candidate.name,
          args: candidate.args ?? {},
        });
      }
    }
    return calls.length > 0 ? calls : undefined;
  } catch {
    return undefined;
  }
}

function parseStoredEventData(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Appends synthetic tool replies (and paired tool/message events) for
 * assistant tool_calls left unanswered by an interrupted run. Mirrors the
 * runtime backfill but skips undone turns so history stays valid for the next
 * request without resurrecting undone work.
 */
function backfillDanglingToolCallsSync(
  database: StorageDatabase,
  sessionId: string,
  fallbackRunId: string,
  now: string,
): number {
  const sessionRow = database.sqlite
    .prepare('SELECT context_epoch FROM sessions WHERE id = ?')
    .get(sessionId) as { context_epoch: number } | undefined;
  if (sessionRow === undefined) {
    return 0;
  }
  const turns = database.sqlite
    .prepare('SELECT id, run_id, user_message_id, status FROM turns WHERE session_id = ?')
    .all(sessionId) as RecoveryTurnRow[];
  const undoneTurnIds = new Set(turns.filter((turn) => turn.status === 'undone').map((turn) => turn.id));
  const undoneMessageIds = new Set(
    turns
      .filter((turn) => turn.status === 'undone')
      .map((turn) => turn.user_message_id)
      .filter((id): id is string => id !== null),
  );
  const runIdByTurnId = new Map<string, string>();
  for (const turn of turns) {
    if (turn.run_id !== null) {
      runIdByTurnId.set(turn.id, turn.run_id);
    }
  }
  const rows = database.sqlite
    .prepare(
      `SELECT id, seq, role, tool_calls_json, tool_call_id, turn_id
       FROM messages WHERE session_id = ? ORDER BY seq ASC`,
    )
    .all(sessionId) as RecoveryMessageRow[];
  const liveMessages = rows
    .filter(
      (row) =>
        !(row.turn_id !== null && undoneTurnIds.has(row.turn_id)) &&
        !undoneMessageIds.has(row.id),
    )
    .map((row) => ({
      role: row.role as 'system' | 'user' | 'assistant' | 'tool',
      toolCalls: parseStoredToolCalls(row.tool_calls_json),
      toolCallId: row.tool_call_id ?? undefined,
      turnId: row.turn_id ?? undefined,
    }));
  const dangling = findDanglingToolCalls(liveMessages);
  if (dangling.length === 0) {
    return 0;
  }
  const existingEvents = database.sqlite
    .prepare('SELECT type, data_json FROM events WHERE session_id = ?')
    .all(sessionId) as RecoveryEventRow[];
  const eventHasToolCall = (type: 'tool.started' | 'tool.completed', toolCallId: string): boolean =>
    existingEvents.some((event) => {
      if (event.type !== type) {
        return false;
      }
      const data = parseStoredEventData(event.data_json);
      return (
        typeof data === 'object' &&
        data !== null &&
        (data as { toolCallId?: unknown }).toolCallId === toolCallId
      );
    });

  let nextSeq =
    (database.sqlite
      .prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM messages WHERE session_id = ?')
      .get(sessionId) as { maxSeq: number }).maxSeq + 1;
  const epoch = sessionRow.context_epoch;
  let backfilled = 0;
  for (const call of dangling) {
    const runId =
      (call.turnId !== undefined ? runIdByTurnId.get(call.turnId) : undefined) ?? fallbackRunId;
    const content = maskSecrets(danglingToolErrorContent(RECOVERY_INTERRUPT_REASON, call.toolName));
    const hasStarted = eventHasToolCall('tool.started', call.toolCallId);
    const hasCompleted = eventHasToolCall('tool.completed', call.toolCallId);
    if (!hasStarted) {
      insertEventSync(
        database,
        sessionId,
        runId,
        'tool.started',
        {
          toolCallId: call.toolCallId,
          tool: call.toolName,
          argsSummary: '（运行中断，未执行）',
        },
        now,
      );
    }
    if (!hasCompleted) {
      insertEventSync(
        database,
        sessionId,
        runId,
        'tool.completed',
        {
          toolCallId: call.toolCallId,
          ok: false,
          durationMs: 0,
          preview: content.slice(0, 600),
          error: content.slice(0, 600),
        },
        now,
      );
    }
    const messageId = insertSyntheticToolMessageSync(database, {
      sessionId,
      seq: nextSeq,
      content,
      toolCallId: call.toolCallId,
      ...(call.turnId !== undefined ? { turnId: call.turnId } : {}),
      epoch,
      now,
    });
    nextSeq += 1;
    insertEventSync(
      database,
      sessionId,
      runId,
      'message.completed',
      {
        messageId,
        role: 'tool',
        ...(call.turnId !== undefined ? { turnId: call.turnId } : {}),
        content,
      },
      now,
    );
    backfilled += 1;
  }
  return backfilled;
}

/**
 * Startup recovery (Design §11.2 / §7.4): incomplete runs become `interrupted`
 * (never auto-retried), their running turns become `failed`, dangling assistant
 * tool_calls get synthetic tool replies, stalled `running` sessions are reset,
 * and pending approvals are expired or cancelled — never auto-approved.
 * Synchronous so it can run inside `createStorage` before the service is
 * exposed.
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
      backfillDanglingToolCallsSync(database, run.session_id, run.id, now);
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

    // No run is active in the fresh process; any session still marked running
    // is stale (including crashes between run completion and status update).
    database.sqlite
      .prepare("UPDATE sessions SET status = 'idle', updated_at = ? WHERE status = 'running'")
      .run(now);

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
