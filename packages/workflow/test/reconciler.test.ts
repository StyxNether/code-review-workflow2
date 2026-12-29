import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendJsonLine,
  closeAllSqliteOwners,
  createRunRecord,
  createWorkLogRecord,
  getSqliteOwner,
  indexRunRecord,
  indexWorkLog,
  migrateSqliteSchema,
  readIndexedRunRecord,
  readJsonFileSafe,
  readRunRecordWithFallback,
  reconcileRunsOnStartup,
  workLogProjectionPath,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crw2-reconcile-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...walkFiles(full));
    else result.push(full);
  }
  return result.sort();
}

describe('startup reconciler (SQLite authority → disk projections)', () => {
  it('rebuilds a corrupt run.json from SQLite and is idempotent on rerun', () => {
    const root = makeTempDir();
    const runsRoot = path.join(root, 'runs');
    const owner = getSqliteOwner(path.join(root, 'db.sqlite'));
    migrateSqliteSchema(owner);
    const record = createRunRecord({
      id: 'r-20260101-aaaa',
      kind: 'run',
      specId: 'review-fix-loop',
      specHash: 'sha256:abc',
      status: 'completed',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    indexRunRecord(owner, record);
    const runDir = path.join(runsRoot, record.id);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(path.join(runDir, 'run.json'), '{broken');

    const report = reconcileRunsOnStartup(owner, runsRoot);
    expect(report.scannedRuns).toBe(1);
    expect(report.rebuiltRunRecords).toBe(1);
    expect(report.corruptIndexRows).toBe(0);
    const disk = readJsonFileSafe(path.join(runDir, 'run.json'));
    expect(disk.ok).toBe(true);
    expect(disk.data).toEqual(record);
    expect(readIndexedRunRecord(owner, record.id)).toEqual(record);

    const second = reconcileRunsOnStartup(owner, runsRoot);
    expect(second.rebuiltRunRecords).toBe(0);
    expect(second.rebuiltWorkLogProjections).toBe(0);
    expect(second.quarantinedOrphanFiles).toBe(0);
    expect(second.quarantinedCorruptFiles).toBe(0);
  });

  it('rebuilds corrupt worklog projections, discards corrupt lines and quarantines orphans', () => {
    const root = makeTempDir();
    const runsRoot = path.join(root, 'runs');
    const owner = getSqliteOwner(path.join(root, 'db.sqlite'));
    migrateSqliteSchema(owner);
    const runId = 'r-20260101-bbbb';
    indexRunRecord(
      owner,
      createRunRecord({
        id: runId,
        kind: 'run',
        specId: 'single-review',
        specHash: 'sha256:def',
      }),
    );
    const record = createWorkLogRecord({
      recordId: 'wl_reconcile_1',
      ts: '2026-01-01T00:00:01.000Z',
      runId,
      nodeId: 'review',
      nodeType: 'agent',
      contextKey: `${runId}:review`,
      executionKey: 'review@1',
      attemptKey: 'review@1@1',
      attempt: 1,
      specHash: 'sha256:def',
      rolePromptHash: 'rph',
      rolePrefixFingerprint: 'rpf',
      outcome: 'completed',
    });
    indexWorkLog(owner, record);

    const runDir = path.join(runsRoot, runId);
    const projectionPath = workLogProjectionPath(runDir, 'review@1', 'review@1@1');
    mkdirSync(path.dirname(projectionPath), { recursive: true });
    writeFileSync(projectionPath, '{"logVersion":1,"broken":\nnot-json-line\n');
    const orphanDir = path.join(runDir, 'worklogs', 'review@9');
    mkdirSync(orphanDir, { recursive: true });
    const orphanPath = path.join(orphanDir, 'review@9@1.jsonl');
    writeFileSync(orphanPath, '{"orphan":true}\n');

    const report = reconcileRunsOnStartup(owner, runsRoot);
    expect(report.scannedWorkLogs).toBe(1);
    expect(report.rebuiltWorkLogProjections).toBe(1);
    expect(report.droppedCorruptLines).toBeGreaterThanOrEqual(1);
    expect(report.quarantinedCorruptFiles).toBe(1);
    expect(report.quarantinedOrphanFiles).toBe(1);

    const rebuiltLines = readFileSync(projectionPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { recordId: string });
    expect(rebuiltLines.map((line) => line.recordId)).toEqual(['wl_reconcile_1']);
    expect(existsSync(orphanPath)).toBe(false);
    const quarantineFiles = walkFiles(path.join(runsRoot, '.reconcile-quarantine'));
    expect(quarantineFiles.length).toBeGreaterThanOrEqual(2);
    expect(quarantineFiles.some((file) => file.includes('review@9@1.jsonl'))).toBe(true);

    const second = reconcileRunsOnStartup(owner, runsRoot);
    expect(second.rebuiltWorkLogProjections).toBe(0);
    expect(second.quarantinedOrphanFiles).toBe(0);
    expect(second.quarantinedCorruptFiles).toBe(0);
  });

  it('reports orphan run directories without modifying them', () => {
    const root = makeTempDir();
    const runsRoot = path.join(root, 'runs');
    const owner = getSqliteOwner(path.join(root, 'db.sqlite'));
    migrateSqliteSchema(owner);
    const orphanId = 'r-20260102-cccc';
    const orphanDir = path.join(runsRoot, orphanId);
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(path.join(orphanDir, 'run.json'), '{corrupt');
    appendJsonLine(path.join(orphanDir, 'log.jsonl'), {
      seq: 0,
      ts: '2026-01-02T00:00:00.000Z',
      type: 'run.started',
      data: { id: orphanId, specId: 'x', specHash: 'h' },
    });

    const report = reconcileRunsOnStartup(owner, runsRoot);
    expect(report.orphanRunDirs).toEqual([orphanId]);
    expect(report.warnings.join('\n')).toContain(orphanId);
    // untouched on disk
    expect(readFileSync(path.join(orphanDir, 'run.json'), 'utf8')).toBe('{corrupt');
    const fallback = readRunRecordWithFallback(orphanDir);
    expect(fallback.degraded).toBe(true);
    expect(fallback.source).toBe('log.jsonl');
  });

  it('reports corrupt SQLite index rows and skips their projections', () => {
    const root = makeTempDir();
    const runsRoot = path.join(root, 'runs');
    const owner = getSqliteOwner(path.join(root, 'db.sqlite'));
    migrateSqliteSchema(owner);
    const runId = 'r-20260103-dddd';
    owner
      .prepare(
        `INSERT INTO work_logs (run_id, record_id, execution_key, attempt_key, seq, outcome, record_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        'wl_corrupt',
        'review@1',
        'review@1@1',
        0,
        'completed',
        '{not-valid-worklog',
        '2026-01-03T00:00:00.000Z',
      );

    const report = reconcileRunsOnStartup(owner, runsRoot);
    expect(report.corruptIndexRows).toBe(1);
    expect(report.warnings.join('\n')).toContain('work_logs.wl_corrupt');
    expect(report.rebuiltWorkLogProjections).toBe(0);
  });
});
