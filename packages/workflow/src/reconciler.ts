import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { canonicalJson } from '@cra2/protocol';
import type { SqliteConnectionOwner } from './sqlite.js';
import {
  RUN_ID_PATTERN,
  RunLogEntrySchema,
  WorkLogRecordSchema,
  isValidRunId,
  readJsonFileSafe,
  readJsonlFile,
  readRunRecordWithFallback,
  RunRecordSchema,
  workLogProjectionPath,
  writeFileAtomic,
  writeRunRecord,
  type RunLogEntry,
  type RunRecord,
  type WorkLogRecord,
} from './records.js';
import { WorkflowEventTypeSchema } from './event-types.js';
import { isRunLockOwnerDead } from './persistence.js';
import { VersionStore } from './staging.js';

export interface ReconcileReport {
  readonly scannedRuns: number;
  readonly scannedWorkLogs: number;
  readonly rebuiltRunRecords: number;
  readonly rebuiltWorkLogProjections: number;
  readonly rebuiltLogProjections: number;
  readonly droppedCorruptLines: number;
  readonly quarantinedCorruptFiles: number;
  readonly quarantinedOrphanFiles: number;
  readonly corruptIndexRows: number;
  readonly rebuiltVersionIndexRows: number;
  readonly cleanedOrphanTmpDirs: number;
  readonly cleanedOrphanStagingDirs: number;
  readonly orphanRunDirs: readonly string[];
  readonly warnings: readonly string[];
}

interface IndexedRunDbRow {
  id: string;
  record_json: string;
}

interface IndexedWorkLogDbRow {
  run_id: string;
  record_id: string;
  execution_key: string;
  attempt_key: string;
  seq: number;
  record_json: string;
}

interface RunEventDbRow {
  run_id: string;
  seq: number;
  type: string;
  data_json: string;
  created_at: string;
}

function resolveRunDir(runsRoot: string, runId: string): string | undefined {
  if (!isValidRunId(runId)) return undefined;
  const root = path.resolve(runsRoot);
  const dir = path.resolve(root, runId);
  if (path.dirname(dir) !== root) return undefined;
  return dir;
}

function quarantineFile(runsRoot: string, filePath: string): string | undefined {
  const root = path.resolve(runsRoot);
  const resolvedFile = path.resolve(filePath);
  const relative = path.relative(root, resolvedFile);
  if (
    relative.length === 0 ||
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    resolvedFile === root
  ) {
    return undefined;
  }
  let destination = path.join(root, '.reconcile-quarantine', relative);
  let counter = 1;
  while (existsSync(destination)) {
    counter += 1;
    destination = path.join(root, '.reconcile-quarantine', `${relative}.${counter}`);
  }
  mkdirSync(path.dirname(destination), { recursive: true });
  renameSync(filePath, destination);
  return destination;
}

function listProjectionFiles(worklogsDir: string): string[] {
  if (!existsSync(worklogsDir)) return [];
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(full);
    }
  };
  walk(worklogsDir);
  return files.sort();
}

function listRunDirs(runsRoot: string): string[] {
  if (!existsSync(runsRoot)) return [];
  return readdirSync(runsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && RUN_ID_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function projectionMatchesExpected(
  existing: ReturnType<typeof readJsonlFile>,
  expectedCanonical: readonly string[],
): boolean {
  if (!existing.exists || existing.corruptLines.length > 0) return false;
  if (existing.entries.length !== expectedCanonical.length) return false;
  for (let index = 0; index < expectedCanonical.length; index += 1) {
    const entry = existing.entries[index];
    try {
      const parsed = WorkLogRecordSchema.parse(entry);
      if (canonicalJson(parsed) !== expectedCanonical[index]) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function readRunEventEntries(
  owner: SqliteConnectionOwner,
  runId: string,
): { entries: RunLogEntry[]; corruptRows: number } {
  const rows = owner
    .prepare(
      `SELECT run_id, seq, type, data_json, created_at FROM run_events
       WHERE run_id = ? ORDER BY seq ASC`,
    )
    .all(runId) as RunEventDbRow[];
  const entries: RunLogEntry[] = [];
  let corruptRows = 0;
  for (const row of rows) {
    try {
      const type = WorkflowEventTypeSchema.parse(row.type);
      const data = row.data_json.length > 0 ? (JSON.parse(row.data_json) as unknown) : null;
      entries.push({ seq: row.seq, ts: row.created_at, type, data });
    } catch {
      corruptRows += 1;
    }
  }
  return { entries, corruptRows };
}

/**
 * Startup reconciler (M1 foundation): SQLite is the commit authority and disk
 * projections (`run.json`, `log.jsonl`, `worklogs/<execution>/<attempt>.jsonl`)
 * are repaired from it. Missing/corrupt/mismatched projections are rebuilt;
 * corrupt or orphan files are moved into `.reconcile-quarantine/` (never
 * deleted); projection data is never used to overwrite SQLite rows.
 */
export function reconcileRunsOnStartup(
  owner: SqliteConnectionOwner,
  runsRoot: string,
): ReconcileReport {
  const warnings: string[] = [];
  let rebuiltRunRecords = 0;
  let rebuiltWorkLogProjections = 0;
  let rebuiltLogProjections = 0;
  let droppedCorruptLines = 0;
  let quarantinedCorruptFiles = 0;
  let quarantinedOrphanFiles = 0;
  let corruptIndexRows = 0;

  // 1. Runs: rebuild run.json from SQLite authority.
  const runRows = owner
    .prepare('SELECT id, record_json FROM runs ORDER BY id ASC')
    .all() as IndexedRunDbRow[];
  const indexedRunIds = new Set<string>();
  for (const row of runRows) {
    indexedRunIds.add(row.id);
    if (!isValidRunId(row.id)) {
      corruptIndexRows += 1;
      warnings.push(`SQLite runs.id 非法（${JSON.stringify(row.id)}），跳过重建`);
      continue;
    }
    let record: RunRecord;
    try {
      record = RunRecordSchema.parse(JSON.parse(row.record_json)) as RunRecord;
      if (record.id !== row.id) throw new Error(`record.id ${record.id} 与行 id 不一致`);
    } catch (error) {
      corruptIndexRows += 1;
      warnings.push(
        `SQLite runs.${row.id} 记录损坏，无法重建投影：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      continue;
    }
    const runDir = resolveRunDir(runsRoot, record.id)!;
    const diskPath = path.join(runDir, 'run.json');
    const disk = readJsonFileSafe<unknown>(diskPath);
    let needsRewrite = !disk.ok;
    if (disk.ok) {
      const parsedDisk = RunRecordSchema.safeParse(disk.data);
      if (!parsedDisk.success) {
        needsRewrite = true;
      } else {
        try {
          needsRewrite = canonicalJson(parsedDisk.data) !== canonicalJson(record);
        } catch {
          needsRewrite = true;
        }
      }
    }
    if (needsRewrite) {
      writeRunRecord(runDir, record);
      rebuiltRunRecords += 1;
    }
  }

  // 2. WorkLog projections: rebuild per (executionKey, attemptKey) from SQLite.
  const workLogRows = owner
    .prepare(
      `SELECT run_id, record_id, execution_key, attempt_key, seq, record_json
       FROM work_logs ORDER BY run_id ASC, seq ASC, id ASC`,
    )
    .all() as IndexedWorkLogDbRow[];
  const byRun = new Map<
    string,
    Map<string, { executionKey: string; attemptKey: string; records: WorkLogRecord[] }>
  >();
  for (const row of workLogRows) {
    if (!isValidRunId(row.run_id)) {
      corruptIndexRows += 1;
      warnings.push(`SQLite work_logs.run_id 非法（${JSON.stringify(row.run_id)}），跳过投影`);
      continue;
    }
    let record: WorkLogRecord;
    try {
      record = WorkLogRecordSchema.parse(JSON.parse(row.record_json)) as WorkLogRecord;
      if (
        record.runId !== row.run_id ||
        record.executionKey !== row.execution_key ||
        record.attemptKey !== row.attempt_key
      ) {
        throw new Error('索引列与 record_json 身份字段不一致');
      }
    } catch (error) {
      corruptIndexRows += 1;
      warnings.push(
        `SQLite work_logs.${row.record_id} 记录损坏，跳过投影：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      continue;
    }
    const perRun = byRun.get(row.run_id) ?? new Map();
    const key = `${row.execution_key}\u0000${row.attempt_key}`;
    const bucket = perRun.get(key) ?? {
      executionKey: row.execution_key,
      attemptKey: row.attempt_key,
      records: [],
    };
    bucket.records.push(record);
    perRun.set(key, bucket);
    byRun.set(row.run_id, perRun);
  }

  const expectedFiles = new Set<string>();
  for (const [runId, perRun] of byRun) {
    const runDir = resolveRunDir(runsRoot, runId);
    if (runDir === undefined) {
      warnings.push(`runId 非法，跳过 worklog 投影：${JSON.stringify(runId)}`);
      continue;
    }
    for (const bucket of perRun.values()) {
      let projectionPath: string;
      try {
        projectionPath = workLogProjectionPath(runDir, bucket.executionKey, bucket.attemptKey);
      } catch (error) {
        warnings.push(
          `run ${runId} 的 worklog key 非法（${bucket.executionKey}/${bucket.attemptKey}）：${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        continue;
      }
      expectedFiles.add(path.resolve(projectionPath));
      const existing = readJsonlFile(projectionPath);
      const expectedCanonical = bucket.records.map((record) => canonicalJson(record));
      if (projectionMatchesExpected(existing, expectedCanonical)) continue;

      droppedCorruptLines += existing.corruptLines.length;
      if (existing.exists) {
        if (quarantineFile(runsRoot, projectionPath) !== undefined) {
          quarantinedCorruptFiles += 1;
        }
      }
      const content = `${expectedCanonical.join('\n')}\n`;
      writeFileAtomic(projectionPath, content);
      rebuiltWorkLogProjections += 1;
    }
  }

  // 3. Orphan projection files on disk are quarantined (never deleted).
  const scannedRunDirs = listRunDirs(runsRoot);
  for (const runId of scannedRunDirs) {
    const worklogsDir = path.join(runsRoot, runId, 'worklogs');
    for (const file of listProjectionFiles(worklogsDir)) {
      if (!expectedFiles.has(path.resolve(file))) {
        if (quarantineFile(runsRoot, file) !== undefined) {
          quarantinedOrphanFiles += 1;
        }
      }
    }
  }

  // 4. log.jsonl projections are rebuilt from SQLite run_events when present.
  const eventRunRows = owner
    .prepare('SELECT DISTINCT run_id FROM run_events ORDER BY run_id ASC')
    .all() as Array<{ run_id: string }>;
  for (const { run_id: runId } of eventRunRows) {
    if (!isValidRunId(runId)) {
      corruptIndexRows += 1;
      warnings.push(`SQLite run_events.run_id 非法（${JSON.stringify(runId)}），跳过日志投影`);
      continue;
    }
    const runDir = resolveRunDir(runsRoot, runId)!;
    const { entries, corruptRows } = readRunEventEntries(owner, runId);
    if (corruptRows > 0) {
      corruptIndexRows += corruptRows;
      warnings.push(`run ${runId} 的 run_events 有 ${corruptRows} 行损坏，已跳过`);
    }
    const logPath = path.join(runDir, 'log.jsonl');
    const existing = readJsonlFile(logPath);
    const expectedCanonical = entries.map((entry) => canonicalJson(entry));
    let matches = existing.exists && existing.corruptLines.length === 0;
    if (matches && existing.entries.length !== expectedCanonical.length) matches = false;
    if (matches) {
      for (let index = 0; index < expectedCanonical.length; index += 1) {
        const entry = existing.entries[index];
        try {
          const parsed = RunLogEntrySchema.parse(entry);
          const normalized: RunLogEntry = {
            seq: parsed.seq,
            ts: parsed.ts,
            type: parsed.type,
            ...(parsed.data !== undefined ? { data: parsed.data } : {}),
          };
          if (canonicalJson(normalized) !== expectedCanonical[index]) {
            matches = false;
            break;
          }
        } catch {
          matches = false;
          break;
        }
      }
    }
    if (matches) continue;
    droppedCorruptLines += existing.corruptLines.length;
    if (existing.exists) {
      if (quarantineFile(runsRoot, logPath) !== undefined) {
        quarantinedCorruptFiles += 1;
      }
    }
    writeFileAtomic(logPath, `${expectedCanonical.join('\n')}\n`);
    rebuiltLogProjections += 1;
  }

  // 5. Version index rebuild + orphan staging/tmp cleanup per indexed run.
  let rebuiltVersionIndexRows = 0;
  let cleanedOrphanTmpDirs = 0;
  let cleanedOrphanStagingDirs = 0;
  for (const runId of indexedRunIds) {
    const runDir = resolveRunDir(runsRoot, runId);
    if (runDir === undefined) continue;
    try {
      const lockRow = owner
        .prepare('SELECT heartbeat_at, owner_pid, owner_host FROM run_locks WHERE run_id = ?')
        .get(runId) as
        | { heartbeat_at: string; owner_pid: number | null; owner_host: string | null }
        | undefined;
      const lockAge = lockRow !== undefined ? Date.now() - Date.parse(lockRow.heartbeat_at) : Number.POSITIVE_INFINITY;
      const lockFresh = lockRow !== undefined && Number.isFinite(lockAge) && lockAge <= 30 * 60 * 1000;
      if (
        lockRow !== undefined &&
        lockFresh &&
        !isRunLockOwnerDead(lockRow.owner_pid, lockRow.owner_host)
      ) {
        continue;
      }
      const store = new VersionStore({ runDir, runId, owner });
      rebuiltVersionIndexRows += store.syncVersionIndexFromDisk();
      const activeRows = owner
        .prepare("SELECT attempt_key FROM node_attempts WHERE run_id = ? AND status = 'started'")
        .all(runId) as Array<{ attempt_key: string }>;
      const activeAttempts = new Set(activeRows.map((row) => row.attempt_key));
      const cleaned = store.cleanupOrphans(activeAttempts);
      cleanedOrphanTmpDirs += cleaned.removedTmpDirs.length;
      cleanedOrphanStagingDirs += cleaned.removedStagingDirs.length;
    } catch (error) {
      warnings.push(
        `run ${runId} 版本/staging 对账失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // 6. Report run directories not present in SQLite (never touched otherwise).
  const orphanRunDirs = scannedRunDirs.filter((runId) => !indexedRunIds.has(runId));
  for (const runId of orphanRunDirs) {
    const fallback = readRunRecordWithFallback(path.join(runsRoot, runId));
    if (!fallback.ok) {
      warnings.push(`run 目录 ${runId} 不在 SQLite 索引中且 run.json 缺失/损坏（已降级读取）`);
    }
  }

  return {
    scannedRuns: runRows.length,
    scannedWorkLogs: workLogRows.length,
    rebuiltRunRecords,
    rebuiltWorkLogProjections,
    rebuiltLogProjections,
    droppedCorruptLines,
    quarantinedCorruptFiles,
    quarantinedOrphanFiles,
    corruptIndexRows,
    rebuiltVersionIndexRows,
    cleanedOrphanTmpDirs,
    cleanedOrphanStagingDirs,
    orphanRunDirs,
    warnings,
  };
}

/** Convenience check: returns true when the runs root exists and is a directory. */
export function runsRootExists(runsRoot: string): boolean {
  try {
    return existsSync(runsRoot) && statSync(runsRoot).isDirectory();
  } catch {
    return false;
  }
}
