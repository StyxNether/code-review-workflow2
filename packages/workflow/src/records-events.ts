import path from 'node:path';
import { z } from 'zod';
import { IsoDateTimeSchema } from '@cra2/protocol';
import { assertJsonSerializable } from './state.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import {
  EphemeralWorkflowEventTypeSchema,
  WorkflowEventTypeSchema,
  type EphemeralWorkflowEventType,
  type WorkflowEventType,
} from './event-types.js';
import { assertRunId, assertSessionId } from './records-ids.js';
import { appendJsonLine, readJsonlFile } from './records-io.js';

// ---------------------------------------------------------------------------
// Run log (log.jsonl) writer
// ---------------------------------------------------------------------------

export interface RunLogEntry {
  readonly seq: number;
  readonly ts: string;
  readonly type: string;
  readonly data?: unknown;
}

export const RunLogEntrySchema = z.strictObject({
  seq: z.number().int().nonnegative(),
  ts: IsoDateTimeSchema,
  type: z.string().min(1),
  data: z.unknown().optional(),
});

/** Appends a validated event line to `log.jsonl`. */
export function appendRunLogEntry(runDir: string, entry: RunLogEntry): void {
  const parsed = RunLogEntrySchema.parse(entry);
  appendJsonLine(path.join(runDir, 'log.jsonl'), parsed);
}

/** Sequential log writer for one run; tracks monotonic seq. */
export class RunLogWriter {
  private nextSeq: number;
  constructor(private readonly runDir: string) {
    const existing = readJsonlFile(path.join(runDir, 'log.jsonl'));
    let maxSeq = -1;
    for (const entry of existing.entries) {
      if (
        entry !== null &&
        typeof entry === 'object' &&
        typeof (entry as { seq?: unknown }).seq === 'number'
      ) {
        maxSeq = Math.max(maxSeq, (entry as { seq: number }).seq);
      }
    }
    this.nextSeq = maxSeq + 1;
  }

  /** Appends an event with the next seq and returns the written entry. */
  append(type: string, data?: unknown, ts: string = new Date().toISOString()): RunLogEntry {
    const entry: RunLogEntry = { seq: this.nextSeq, ts, type, ...(data !== undefined ? { data } : {}) };
    appendRunLogEntry(this.runDir, entry);
    this.nextSeq += 1;
    return entry;
  }

  get lastSeq(): number {
    return this.nextSeq - 1;
  }
}

// ---------------------------------------------------------------------------
// SQLite-authoritative run events (Design §10.2 / §12)
// ---------------------------------------------------------------------------

export interface RunEventRow {
  readonly runId: string;
  readonly seq: number;
  readonly type: WorkflowEventType;
  readonly data: unknown;
  readonly createdAt: string;
}

/**
 * Appends a run event through the SQLite authority (allocating per-run `seq`
 * inside a write transaction) and then projects the entry to `log.jsonl`.
 */
export function appendRunEvent(
  owner: SqliteConnectionOwner,
  input: {
    readonly runDir: string;
    readonly runId: string;
    readonly sessionId?: string;
    readonly type: WorkflowEventType;
    readonly data?: unknown;
    readonly ts?: string;
  },
): RunLogEntry {
  const runId = assertRunId(input.runId);
  if (input.sessionId !== undefined) assertSessionId(input.sessionId);
  const type = WorkflowEventTypeSchema.parse(input.type);
  const data = input.data ?? null;
  assertJsonSerializable(data, 'event.data');
  const ts = input.ts ?? new Date().toISOString();
  const dataJson = JSON.stringify(data);
  const seq = owner.transaction(() => {
    const next = owner
      .prepare('SELECT COALESCE(MAX(seq), -1) + 1 AS next FROM run_events WHERE run_id = ?')
      .get(runId) as { next: number };
    owner
      .prepare(
        `INSERT INTO run_events (run_id, seq, type, data_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(runId, next.next, type, dataJson, ts);
    return next.next;
  });
  const entry: RunLogEntry = { seq, ts, type, data };
  appendRunLogEntry(input.runDir, entry);
  notifyRunEventListeners({
    runId,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    seq,
    type,
    data,
    ts,
  });
  return entry;
}

/** Persisted run event delivered to in-process listeners (server SSE bridge). */
export interface PersistedRunEvent {
  readonly runId: string;
  readonly sessionId?: string;
  readonly seq: number;
  readonly type: WorkflowEventType;
  readonly data: unknown;
  readonly ts: string;
}

export type RunEventListener = (event: PersistedRunEvent) => void;

const runEventListeners = new Set<RunEventListener>();

/**
 * Subscribes to persisted run events after the SQLite authority and `log.jsonl`
 * projection have both been written. Returns an unsubscribe function.
 */
export function subscribeRunEvents(listener: RunEventListener): () => void {
  runEventListeners.add(listener);
  return () => {
    runEventListeners.delete(listener);
  };
}

function notifyRunEventListeners(event: PersistedRunEvent): void {
  for (const listener of [...runEventListeners]) {
    try {
      listener(event);
    } catch {
      // A broken subscriber must never disrupt event persistence.
    }
  }
}

/** Live-only run event delivered to in-process listeners (never persisted). */
export interface EphemeralRunEvent {
  readonly runId: string;
  readonly sessionId?: string;
  readonly type: EphemeralWorkflowEventType;
  readonly data: unknown;
  readonly ts: string;
}

export type EphemeralRunEventListener = (event: EphemeralRunEvent) => void;

const ephemeralRunEventListeners = new Set<EphemeralRunEventListener>();

/**
 * Subscribes to live-only run events (model/test deltas, tool progress).
 * These bypass SQLite/log.jsonl and are never replayed on reconnect.
 */
export function subscribeEphemeralRunEvents(listener: EphemeralRunEventListener): () => void {
  ephemeralRunEventListeners.add(listener);
  return () => {
    ephemeralRunEventListeners.delete(listener);
  };
}

/** Builds a validated live-only event and notifies in-process listeners. */
export function emitEphemeralRunEvent(input: {
  readonly runId: string;
  readonly sessionId?: string;
  readonly type: EphemeralWorkflowEventType;
  readonly data?: unknown;
  readonly ts?: string;
}): EphemeralRunEvent {
  const type = EphemeralWorkflowEventTypeSchema.parse(input.type);
  const event: EphemeralRunEvent = {
    runId: input.runId,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    type,
    data: input.data ?? null,
    ts: input.ts ?? new Date().toISOString(),
  };
  for (const listener of [...ephemeralRunEventListeners]) {
    try {
      listener(event);
    } catch {
      // Best-effort live delivery: a broken subscriber must not disrupt a run.
    }
  }
  return event;
}

/** Lists persisted run events for a run ordered by seq (optionally after a cursor). */
export function listRunEventsForRun(
  owner: SqliteConnectionOwner,
  runId: string,
  options: { readonly afterSeq?: number; readonly limit?: number } = {},
): RunEventRow[] {
  const afterSeq = options.afterSeq ?? -1;
  const limitClause =
    options.limit !== undefined ? ` LIMIT ${Math.max(0, Math.floor(options.limit))}` : '';
  const rows = owner
    .prepare(
      `SELECT run_id, seq, type, data_json, created_at FROM run_events
       WHERE run_id = ? AND seq > ? ORDER BY seq ASC${limitClause}`,
    )
    .all(runId, afterSeq) as Array<{
    run_id: string;
    seq: number;
    type: string;
    data_json: string;
    created_at: string;
  }>;
  return rows.map((row) => ({
    runId: row.run_id,
    seq: row.seq,
    type: WorkflowEventTypeSchema.parse(row.type),
    data: row.data_json.length > 0 ? (JSON.parse(row.data_json) as unknown) : null,
    createdAt: row.created_at,
  }));
}
