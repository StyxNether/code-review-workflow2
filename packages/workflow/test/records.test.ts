import {
  appendFileSync,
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
  AtomicWriteError,
  RecordIdError,
  RunLogWriter,
  RunRecordSchema,
  WorkLogRecordSchema,
  appendJsonLine,
  appendRunLogEntry,
  appendWorkLogProjection,
  assertRunId,
  assertSessionId,
  closeAllSqliteOwners,
  createRunRecord,
  createWorkLogRecord,
  generateRunId,
  generateSessionId,
  indexRunRecord,
  indexWorkLog,
  isValidRunId,
  isValidSessionId,
  listIndexedWorkLogs,
  parseWorkLogRecord,
  readIndexedRunRecord,
  readJsonFileSafe,
  readJsonlFile,
  readRunRecordWithFallback,
  readStateSnapshotSafe,
  readWorkLogProjection,
  redactSecrets,
  redactSecretsWithStyle,
  sanitizeArgsSummary,
  redactSecretsInText,
  sanitizeLogText,
  sanitizePathText,
  workLogProjectionPath,
  writeFileAtomic,
  writeJsonAtomic,
  writeRunRecord,
  writeStateSnapshot,
  getSqliteOwner,
  migrateSqliteSchema,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crw2-records-'));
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

function runRecord(overrides: Partial<Parameters<typeof createRunRecord>[0]> = {}) {
  return createRunRecord({
    id: 'r-20260101-abcd',
    kind: 'run',
    specId: 'review-fix-loop',
    specHash: 'sha256:abc',
    startedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });
}

function workLogRecord(overrides: Partial<Parameters<typeof createWorkLogRecord>[0]> = {}) {
  return createWorkLogRecord({
    recordId: 'wl_test_1',
    ts: '2026-01-01T00:00:01.000Z',
    runId: 'r-20260101-abcd',
    nodeId: 'review',
    nodeType: 'agent',
    contextKey: 'r-20260101-abcd:review',
    executionKey: 'review@1',
    attemptKey: 'review@1@1',
    attempt: 1,
    specHash: 'sha256:abc',
    rolePromptHash: 'rph',
    rolePrefixFingerprint: 'rpf',
    outcome: 'completed',
    ...overrides,
  });
}

describe('runId / sessionId whitelist', () => {
  it('accepts generated ids and rejects path traversal / malformed ids', () => {
    const runId = generateRunId(new Date('2026-03-04T12:00:00Z'), 'A1b2');
    expect(runId).toBe('r-20260304-a1b2');
    expect(isValidRunId(runId)).toBe(true);
    expect(assertRunId(runId)).toBe(runId);

    const sessionId = generateSessionId(new Date('2026-03-04T12:00:00Z'), '0f3e');
    expect(sessionId).toBe('s-20260304-0f3e');
    expect(isValidSessionId(sessionId)).toBe(true);
    expect(assertSessionId(sessionId)).toBe(sessionId);

    for (const bad of [
      '../etc',
      'r-20260101-abcd/../x',
      'r-20260101-ABCD',
      'r-20260101-zzzz',
      'r-2026-abcd',
      'x-20260101-abcd',
      '',
      null,
      undefined,
    ]) {
      expect(isValidRunId(bad), String(bad)).toBe(false);
      expect(() => assertRunId(bad)).toThrow(RecordIdError);
    }
    expect(() => assertSessionId('r-20260101-abcd')).toThrow(RecordIdError);
  });
});

describe('atomic writes and JSON helpers', () => {
  it('writes JSON atomically via temp + rename without leaving temp files', () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'nested', 'run.json');
    writeJsonAtomic(file, { b: 2, a: 1 });
    expect(readJsonFileSafe(file)).toEqual({ ok: true, missing: false, corrupt: false, data: { b: 2, a: 1 } });
    const entries = readdirSync(path.dirname(file));
    expect(entries).toEqual(['run.json']);
    expect(readFileSync(file, 'utf8').endsWith('\n')).toBe(true);
  });

  it('retries rename on EPERM/EBUSY with exponential backoff', () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'retry.json');
    const delays: number[] = [];
    let attempts = 0;
    writeFileAtomic(file, '{"ok":true}', {
      renameSync: (from, to) => {
        attempts += 1;
        if (attempts < 3) {
          throw Object.assign(new Error('simulated EPERM'), { code: attempts === 1 ? 'EPERM' : 'EBUSY' });
        }
        // real rename via fs
        writeFileSync(to, readFileSync(from));
        rmSync(from);
      },
      sleepSync: (ms) => delays.push(ms),
    });
    expect(attempts).toBe(3);
    expect(delays).toEqual([20, 40]);
    expect(readJsonFileSafe(file).data).toEqual({ ok: true });
    expect(readdirSync(dir)).toEqual(['retry.json']);
  });

  it('cleans up temp files and throws AtomicWriteError when rename retries exhaust', () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'blocked.json');
    expect(() =>
      writeFileAtomic(file, 'data', {
        renameSync: () => {
          throw Object.assign(new Error('always busy'), { code: 'EBUSY' });
        },
        sleepSync: () => {},
        maxAttempts: 3,
      }),
    ).toThrow(AtomicWriteError);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('distinguishes missing, corrupt and valid JSON', () => {
    const dir = makeTempDir();
    expect(readJsonFileSafe(path.join(dir, 'missing.json'))).toMatchObject({
      ok: false,
      missing: true,
      corrupt: false,
    });
    writeFileSync(path.join(dir, 'bad.json'), '{not json');
    expect(readJsonFileSafe(path.join(dir, 'bad.json'))).toMatchObject({
      ok: false,
      missing: false,
      corrupt: true,
    });
    writeFileSync(path.join(dir, 'ok.json'), '{"x":1}');
    expect(readJsonFileSafe(path.join(dir, 'ok.json')).data).toEqual({ x: 1 });
  });
});

describe('run records, logs and degraded loading', () => {
  it('creates and validates whitelisted run records', () => {
    const record = runRecord({ sessionId: 's-20260101-ffff', parentRunId: 'r-20251231-0001' });
    expect(record.recordVersion).toBe(1);
    expect(record.status).toBe('queued');
    expect(RunRecordSchema.parse(record)).toEqual(record);
    expect(() => runRecord({ id: '../evil', kind: 'run', specId: 'x', specHash: 'h' })).toThrow();
    expect(() =>
      RunRecordSchema.parse({ ...record, extra: true }),
    ).toThrow();
    // Legacy session-round parentRunId is normalized to previousRunId so it
    // cannot re-enter the run tree on resume/continue.
    const legacySessionRound = createRunRecord({
      id: 'r-20260101-1234',
      kind: 'session_round',
      sessionId: 's-20260101-ffff',
      parentRunId: 'r-20251231-0001',
      specId: 'x',
      specHash: 'h',
    });
    expect(legacySessionRound.previousRunId).toBe('r-20251231-0001');
    expect(legacySessionRound.parentRunId).toBeUndefined();
    const legacyDisk = RunRecordSchema.parse({
      ...runRecord(),
      kind: 'session_round',
      sessionId: 's-20260101-ffff',
      parentRunId: 'r-20251231-0001',
    });
    expect(legacyDisk.previousRunId).toBe('r-20251231-0001');
    expect(legacyDisk.parentRunId).toBeUndefined();
  });

  it('writes run.json and degrades from log.jsonl when it is corrupt or missing', () => {
    const dir = makeTempDir();
    const record = runRecord();
    writeRunRecord(dir, record);
    const loaded = readRunRecordWithFallback(dir);
    expect(loaded.ok).toBe(true);
    expect(loaded.source).toBe('run.json');
    expect(loaded.record).toEqual(record);

    const writer = new RunLogWriter(dir);
    writer.append('run.started', {
      id: record.id,
      specId: record.specId,
      specHash: record.specHash,
    });
    writer.append('run.completed', {});
    writeFileSync(path.join(dir, 'run.json'), '{broken json');
    const degraded = readRunRecordWithFallback(dir);
    expect(degraded.ok).toBe(false);
    expect(degraded.degraded).toBe(true);
    expect(degraded.corrupt).toBe(true);
    expect(degraded.missing).toBe(false);
    expect(degraded.source).toBe('log.jsonl');
    expect(degraded.recovered).toMatchObject({
      id: record.id,
      specId: record.specId,
      specHash: record.specHash,
      status: 'completed',
      lastSeq: 1,
      entryCount: 2,
    });
    expect(degraded.warnings.join('\n')).toContain('run.json 损坏');

    rmSync(path.join(dir, 'run.json'));
    const missing = readRunRecordWithFallback(dir);
    expect(missing.degraded).toBe(true);
    expect(missing.missing).toBe(true);
    expect(missing.source).toBe('log.jsonl');
  });

  it('returns a safe empty degraded result when both run.json and log.jsonl are absent', () => {
    const dir = makeTempDir();
    const result = readRunRecordWithFallback(dir);
    expect(result.ok).toBe(false);
    expect(result.degraded).toBe(true);
    expect(result.source).toBe('none');
    expect(result.missing).toBe(true);
  });

  it('tracks monotonic log seq and tolerates corrupt JSONL lines', () => {
    const dir = makeTempDir();
    const writer = new RunLogWriter(dir);
    expect(writer.append('run.started', { n: 1 }).seq).toBe(0);
    expect(writer.append('node.started', { n: 2 }).seq).toBe(1);
    const secondWriter = new RunLogWriter(dir);
    const entry = secondWriter.append('run.completed', {});
    expect(entry.seq).toBe(2);
    appendJsonLine(path.join(dir, 'log.jsonl'), { seq: 'not-a-number' });
    appendFileSyncCorrupt(path.join(dir, 'log.jsonl'), '{broken\n');
    const read = readJsonlFile(path.join(dir, 'log.jsonl'));
    expect(read.entries).toHaveLength(4); // seq not-a-number parses as JSON, broken line skipped
    expect(read.corruptLines).toHaveLength(1);
    expect(read.totalLines).toBe(5);
    appendRunLogEntry(dir, { seq: 3, ts: '2026-01-01T00:00:00.000Z', type: 'run.failed', data: {} });
    expect(readJsonlFile(path.join(dir, 'log.jsonl')).entries).toHaveLength(5);
  });

  it('writes and safely reads state snapshots', () => {
    const dir = makeTempDir();
    const snapshot = writeStateSnapshot(dir, { status: 'running', fixRounds: 1 }, { specHash: 'sha256:x' });
    expect(snapshot.snapshotVersion).toBe(1);
    expect(readStateSnapshotSafe(dir).data?.state).toEqual({ status: 'running', fixRounds: 1 });
    writeFileSync(path.join(dir, 'state.json'), 'null');
    const bad = readStateSnapshotSafe(dir);
    expect(bad.ok).toBe(false);
    expect(bad.corrupt).toBe(true);
  });
});

function appendFileSyncCorrupt(file: string, text: string): void {
  appendFileSync(file, text, 'utf8');
}

describe('WorkLogRecord envelope and projections', () => {
  it('builds a versioned strict record with defaults and rejects bad shapes', () => {
    const record = workLogRecord();
    expect(record.logVersion).toBe(1);
    expect(record.inputRefs).toEqual([]);
    expect(record.memory).toEqual({ recalledIds: [], committedIds: [] });
    expect(parseWorkLogRecord(record)).toEqual(record);
    expect(() => WorkLogRecordSchema.parse({ ...record, logVersion: 2 })).toThrow();
    expect(() => WorkLogRecordSchema.parse({ ...record, extra: 1 })).toThrow();
    expect(() => WorkLogRecordSchema.parse({ ...record, runId: '../bad' })).toThrow();
    expect(() => WorkLogRecordSchema.parse({ ...record, outcome: 'unknown' })).toThrow();
  });

  it('redacts Bearer/URL/private-key/ghp/AKIA/PII patterns consistently across log and memory styles', () => {
    const secrets: Array<{ text: string; absent: string }> = [
      { text: 'Authorization: Bearer abcdef1234567890', absent: 'abcdef1234567890' },
      { text: 'https://user:pass123@example.com/repo.git', absent: 'pass123' },
      { text: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789', absent: 'ghp_abcdefgh' },
      { text: 'AKIAABCDEFGHIJKLMNOP', absent: 'AKIAABCDEFGHIJKLMNOP' },
      {
        text: '-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----',
        absent: 'MIIBVQIBADANBgkqhkiG9w0BAQEFAASC',
      },
      { text: '联系 user@example.com 或 13800138000 处理', absent: 'user@example.com' },
    ];
    for (const item of secrets) {
      const logged = redactSecrets(item.text);
      const stored = redactSecretsInText(item.text).text;
      expect(logged).not.toContain(item.absent);
      expect(stored).not.toContain(item.absent);
      expect(logged).toContain('[REDACTED]');
      expect(stored).toContain('[REDACTED]');
    }
    expect(redactSecrets('sk-abc token=xyz')).toBe('sk-*** token=***');
    expect(redactSecretsInText('sk-abcdef1234567890')).toEqual({
      text: '[REDACTED]',
      redacted: true,
    });
  });

  it('does not mask ordinary words containing sk- and keeps sk- token prefixes', () => {
    const ordinary = 'task-based risk-free disk-usage task-list';
    expect(redactSecretsWithStyle(ordinary, 'memory')).toEqual({
      text: ordinary,
      redacted: false,
    });
    expect(redactSecretsWithStyle(ordinary, 'log')).toEqual({
      text: ordinary,
      redacted: false,
    });
    expect(redactSecrets(ordinary)).toBe(ordinary);
    expect(redactSecretsInText(ordinary)).toEqual({ text: ordinary, redacted: false });

    // Boundary-delimited keys are still masked while keeping surrounding text.
    expect(redactSecretsWithStyle('use sk-abcdef1234 now', 'memory')).toEqual({
      text: 'use [REDACTED] now',
      redacted: true,
    });
    expect(redactSecrets('use sk-abcdef1234 now')).toBe('use sk-*** now');
    expect(redactSecrets('token=sk-abcdef1234')).toBe('token=sk-***');
    // Memory style keeps its legacy 6-char minimum; short standalone strings are not keys.
    expect(redactSecretsInText('sk-abc')).toEqual({ text: 'sk-abc', redacted: false });
  });

  it('sanitizes raw, slash, JSON-escaped and case-variant home/appHome paths identically', () => {
    const home = 'C:\\Users\\Example';
    const appHome = 'C:\\Users\\Example\\crw2-data';
    const text = `"${JSON.stringify(home).slice(1, -1)}\\proj"`;
    const out = sanitizePathText(text, { home, appHome });
    expect(out).not.toContain('Example');
    expect(out).toContain('<home>');
    for (const variant of [
      `${home}\\proj`,
      `${home.replace(/\\/g, '/')}/proj`,
      JSON.stringify({ p: `${home}\\proj` }),
      `${appHome}/settings.json`,
    ]) {
      const sanitized = sanitizePathText(variant, { home, appHome });
      expect(sanitized).not.toContain('Example');
      expect(sanitized).toContain(`<${variant.includes('crw2-data') ? 'data' : 'home'}>`);
    }
    if (process.platform === 'win32') {
      expect(sanitizePathText('c:\\users\\example\\proj', { home, appHome })).toBe(
        '<home>\\proj',
      );
    }
  });

  it('redacts secrets, home paths, truncates argsSummary and sanitizes error text', () => {
    expect(redactSecrets('key=sk-secret123456 and sk-abc')).toBe('key=sk-*** and sk-***');
    expect(redactSecrets('api_key=abc123 token: xyz password = "pw"')).toBe(
      'api_key=*** token: *** password = "***"',
    );
    // Empty key/values must not consume content on the following line.
    expect(redactSecrets('token=\nnext line secret=value')).toBe('token=\nnext line secret=***');
    // JSON-quoted keys and values (including values containing spaces).
    expect(redactSecrets('{"password":"hunter2","api_key":"abc"}')).toBe(
      '{"password":"***","api_key":"***"}',
    );
    expect(redactSecrets(`password='a b c' token="d e"`)).toBe(
      `password='***' token="***"`,
    );
    // Legacy memory keywords must stay masked in both log and memory styles.
    expect(redactSecrets('passwd: hunter2')).toBe('passwd: ***');
    expect(redactSecrets('access_token=abcdef123456')).toBe('access_token=***');
    expect(redactSecretsInText('passwd: hunter2')).toEqual({ text: '[REDACTED]', redacted: true });
    expect(redactSecretsInText('access_token=abcdef123456')).toEqual({
      text: '[REDACTED]',
      redacted: true,
    });
    const home = os.homedir();
    expect(sanitizeLogText(`path ${home}/file`)).toContain('<home>/file');
    const long = sanitizeArgsSummary({ token: 'sk-supersecret', blob: 'x'.repeat(600) });
    expect(long.length).toBeLessThanOrEqual(500);
    expect(long).toContain('sk-***');
    expect(long).not.toContain('sk-secret');

    const record = createWorkLogRecord({
      recordId: 'wl_redact',
      runId: 'r-20260101-abcd',
      nodeId: 'review',
      nodeType: 'agent',
      contextKey: 'r-20260101-abcd:review',
      executionKey: 'review@1',
      attemptKey: 'review@1@1',
      attempt: 1,
      specHash: 'sha256:abc',
      rolePromptHash: 'rph',
      rolePrefixFingerprint: 'rpf',
      outcome: 'failed',
      error: { code: 'auth', message: 'bad key sk-1234567890' },
      toolEvents: [
        {
          callId: 'c1',
          name: 'run_command',
          argsSummary: JSON.stringify({ key: 'sk-toolsecret', n: 1 }),
          status: 'error',
          durationMs: 12,
        },
      ],
      decisions: [{ kind: 'policy', detail: `checked ${home}/x sk-dec` }],
    });
    expect(record.error?.message).toBe('bad key sk-***');
    expect(record.toolEvents[0]?.argsSummary).toContain('sk-***');
    expect(record.decisions[0]?.detail).toContain('<home>/x');
    expect(record.decisions[0]?.detail).toContain('sk-***');
  });

  it('validates projection path segments and appends/reads JSONL projections', () => {
    const dir = makeTempDir();
    expect(workLogProjectionPath(dir, 'review@1', 'review@1@1')).toBe(
      path.join(dir, 'worklogs', 'review@1', 'review@1@1.jsonl'),
    );
    expect(() => workLogProjectionPath(dir, '../evil', '../evil@1')).toThrow(RecordIdError);
    expect(() => workLogProjectionPath(dir, 'review@1', 'other@1@1')).toThrow(RecordIdError);
    const record = workLogRecord();
    appendWorkLogProjection(dir, record);
    const read = readWorkLogProjection(dir, 'review@1', 'review@1@1');
    expect(read.exists).toBe(true);
    expect(read.entries).toHaveLength(1);
    expect(WorkLogRecordSchema.parse(read.entries[0])).toEqual(record);
  });

  it('indexes work logs idempotently in SQLite and lists them in deterministic order', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'records.sqlite');
    const owner = getSqliteOwner(dbPath);
    migrateSqliteSchema(owner);
    const first = workLogRecord({ recordId: 'wl_1' });
    const second = workLogRecord({
      recordId: 'wl_2',
      executionKey: 'review@2',
      attemptKey: 'review@2@1',
      ts: '2026-01-01T00:00:02.000Z',
    });
    expect(indexWorkLog(owner, first)).toBeGreaterThan(0);
    expect(indexWorkLog(owner, first)).toBe(indexWorkLog(owner, first));
    indexWorkLog(owner, second);
    expect(() =>
      indexWorkLog(owner, workLogRecord({ recordId: 'wl_1', outcome: 'failed' })),
    ).toThrow(/record_id 冲突/);
    const rows = listIndexedWorkLogs(owner, 'r-20260101-abcd');
    expect(rows.map((row) => row.recordId)).toEqual(['wl_1', 'wl_2']);
    expect(rows.map((row) => row.seq)).toEqual([0, 1]);
    owner.close();
  });

  it('upserts and reads run records from SQLite index', () => {
    const dir = makeTempDir();
    const owner = getSqliteOwner(path.join(dir, 'index.sqlite'));
    migrateSqliteSchema(owner);
    const record = runRecord();
    indexRunRecord(owner, record);
    expect(readIndexedRunRecord(owner, record.id)).toEqual(record);
    indexRunRecord(owner, { ...record, status: 'completed' });
    expect(readIndexedRunRecord(owner, record.id)?.status).toBe('completed');
    owner.close();
  });
});
