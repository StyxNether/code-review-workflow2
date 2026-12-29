import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { asc, eq, inArray } from 'drizzle-orm';
import type { StorageDatabase } from './database.js';
import { StorageError } from './errors.js';
import { patchJournalTable } from './schema.js';

export type PatchJournalStatus = 'pending' | 'committed' | 'rolled_back' | 'failed' | 'partial';
export type PatchJournalEntryStatus = 'pending' | 'committed' | 'rolled_back' | 'failed';

export interface PatchJournalEntry {
  /** Absolute target path. */
  path: string;
  kind: 'add' | 'update' | 'delete' | 'move';
  fromPath?: string;
  status: PatchJournalEntryStatus;
  beforeExists: boolean;
  beforeHash?: string;
  afterHash?: string;
  backupPath?: string;
  error?: string;
}

export interface PatchJournalRecord {
  id: string;
  sessionId: string;
  runId?: string;
  toolCallId?: string;
  status: PatchJournalStatus;
  entries: PatchJournalEntry[];
  journalPath?: string;
  createdAt: string;
  finishedAt?: string;
}

export interface CreatePatchJournalInput {
  id?: string;
  sessionId: string;
  runId?: string;
  toolCallId?: string;
  entries: PatchJournalEntry[];
  journalPath?: string;
}

export interface UpdatePatchJournalInput {
  status?: PatchJournalStatus;
  entries?: PatchJournalEntry[];
  journalPath?: string;
  finishedAt?: string;
}

/** Storage port for journaled apply_patch commits (Design §6.4). */
export interface PatchJournalStore {
  create(input: CreatePatchJournalInput): PatchJournalRecord;
  get(id: string): PatchJournalRecord | undefined;
  update(id: string, patch: UpdatePatchJournalInput): PatchJournalRecord;
  listIncomplete(): PatchJournalRecord[];
  list(): PatchJournalRecord[];
}

type JournalRow = typeof patchJournalTable.$inferSelect;

function parseEntries(raw: string, id: string): PatchJournalEntry[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error('entries_json 不是数组');
    }
    return parsed as PatchJournalEntry[];
  } catch (error) {
    throw new StorageError(
      `patch journal ${id} 的 entries_json 无法解析：${error instanceof Error ? error.message : String(error)}`,
      'invalid_data',
      { cause: error },
    );
  }
}

function rowToRecord(row: JournalRow): PatchJournalRecord {
  return {
    id: row.id,
    sessionId: row.sessionId,
    ...(row.runId !== null ? { runId: row.runId } : {}),
    ...(row.toolCallId !== null ? { toolCallId: row.toolCallId } : {}),
    status: row.status as PatchJournalStatus,
    entries: parseEntries(row.entriesJson, row.id),
    ...(row.journalPath !== null ? { journalPath: row.journalPath } : {}),
    createdAt: row.createdAt,
    ...(row.finishedAt !== null ? { finishedAt: row.finishedAt } : {}),
  };
}

/** Writes the human-readable recovery log under `<dataDir>/artifacts/patch-journals/`. */
export function writePatchJournalArtifact(dataDir: string, record: PatchJournalRecord): string {
  const dir = path.join(dataDir, 'artifacts', 'patch-journals');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dir, `${record.id}.json`);
  writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return filePath;
}

/** SQLite-backed patch journal store. */
export function createPatchJournalStore(database: StorageDatabase): PatchJournalStore {
  const { orm } = database;

  function selectById(id: string): PatchJournalRecord | undefined {
    const row = orm.select().from(patchJournalTable).where(eq(patchJournalTable.id, id)).get();
    return row === undefined ? undefined : rowToRecord(row);
  }

  const store: PatchJournalStore = {
    create(input) {
      const id = input.id ?? randomUUID();
      const record: PatchJournalRecord = {
        id,
        sessionId: input.sessionId,
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
        status: 'pending',
        entries: input.entries,
        ...(input.journalPath !== undefined ? { journalPath: input.journalPath } : {}),
        createdAt: database.now(),
      };
      orm
        .insert(patchJournalTable)
        .values({
          id: record.id,
          sessionId: record.sessionId,
          runId: record.runId ?? null,
          toolCallId: record.toolCallId ?? null,
          status: record.status,
          entriesJson: JSON.stringify(record.entries),
          journalPath: record.journalPath ?? null,
          createdAt: record.createdAt,
          finishedAt: null,
        })
        .run();
      return record;
    },
    get(id) {
      return selectById(id);
    },
    update(id, patch) {
      const current = selectById(id);
      if (current === undefined) {
        throw new StorageError(`patch journal 不存在：${id}`, 'not_found');
      }
      const next: PatchJournalRecord = {
        ...current,
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.entries !== undefined ? { entries: patch.entries } : {}),
        ...(patch.journalPath !== undefined ? { journalPath: patch.journalPath } : {}),
        ...(patch.finishedAt !== undefined ? { finishedAt: patch.finishedAt } : {}),
      };
      orm
        .update(patchJournalTable)
        .set({
          status: next.status,
          entriesJson: JSON.stringify(next.entries),
          journalPath: next.journalPath ?? null,
          finishedAt: next.finishedAt ?? null,
        })
        .where(eq(patchJournalTable.id, id))
        .run();
      return next;
    },
    listIncomplete() {
      return orm
        .select()
        .from(patchJournalTable)
        .where(inArray(patchJournalTable.status, ['pending', 'partial', 'failed']))
        .orderBy(asc(patchJournalTable.createdAt))
        .all()
        .map(rowToRecord);
    },
    list() {
      return orm
        .select()
        .from(patchJournalTable)
        .orderBy(asc(patchJournalTable.createdAt))
        .all()
        .map(rowToRecord);
    },
  };
  return store;
}
