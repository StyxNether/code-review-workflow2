import fs from 'node:fs';
import path from 'node:path';
import {
  RUN_ID_PATTERN,
  RunRecordSchema,
  SessionRecordSchema,
  closeSqliteOwner,
  getSqliteOwner,
  migrateSqliteSchema,
  readJsonFileSafe,
  readJsonlFile,
  readRunRecordWithFallback,
  readStateSnapshotSafe,
  type RunRecord,
  type SessionRecord,
} from '@crw2/workflow';
import { flagSet, optionValue, parseArgs } from '../args.js';
import { CliUsageError, formatErrorMessage } from '../errors.js';
import type { CliRuntime } from '../runtime.js';
import { parseIntegerOption, sanitizeCliText, sanitizeCliValue } from './shared.js';

export const STALE_RUNNING_MS = 30 * 60 * 1000;

export const RUNS_HELP = `用法：crw2 runs [选项]

列出运行记录（记录读取退出码恒 0；参数/用法错误=2）。30 分钟无心跳/写入的 running 记录标注“可能已中断”。

选项：
      --search <text>   按 id/工作流/状态/会话/模型过滤
      --status <status> 按状态过滤
      --limit <n>       限制条数
      --json            输出 JSON
  -h, --help            显示本帮助`;

export const SESSIONS_HELP = `用法：crw2 sessions [选项]

列出会话记录（记录读取退出码恒 0；参数/用法错误=2）。

选项：
      --json            输出 JSON
  -h, --help            显示本帮助`;

export const SHOW_HELP = `用法：crw2 show [runId] [选项]

展示运行详情。主记录缺失/损坏时从 log.jsonl/产物降级展示并标注损坏，
退出码 2；记录缺失或状态为 cancelled 也退出 2；不崩溃。

选项：
      --json            输出 JSON
  -h, --help            显示本帮助`;

export interface RunSummaryItem {
  readonly record: RunRecord;
  readonly possiblyInterrupted: boolean;
}

function parseRunRowsFromDb(dbPath: string, nowMs: number): RunSummaryItem[] {
  if (!fs.existsSync(dbPath)) return [];
  const owner = getSqliteOwner(dbPath);
  try {
    migrateSqliteSchema(owner);
    const rows = owner
      .prepare('SELECT id, record_json, updated_at FROM runs ORDER BY updated_at DESC, id DESC')
      .all() as Array<{ id: string; record_json: string; updated_at: string }>;
    const items: RunSummaryItem[] = [];
    for (const row of rows) {
      try {
        const parsed = RunRecordSchema.safeParse(JSON.parse(row.record_json));
        if (!parsed.success) continue;
        const record = parsed.data as RunRecord;
        items.push({
          record,
          possiblyInterrupted: isStaleRunning(record, row.updated_at, nowMs),
        });
      } catch {
        // skip corrupt row
      }
    }
    return items;
  } finally {
    closeSqliteOwner(dbPath);
  }
}

function isStaleRunning(record: RunRecord, updatedAt: string | undefined, nowMs: number): boolean {
  if (record.status !== 'running') return false;
  const reference = updatedAt ?? record.startedAt;
  const timestamp = Date.parse(reference);
  if (!Number.isFinite(timestamp)) return false;
  return nowMs - timestamp > STALE_RUNNING_MS;
}

function scanRunFiles(runsRoot: string, nowMs: number): RunSummaryItem[] {
  if (!fs.existsSync(runsRoot)) return [];
  const items: RunSummaryItem[] = [];
  for (const entry of fs.readdirSync(runsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !RUN_ID_PATTERN.test(entry.name)) continue;
    const runDir = path.join(runsRoot, entry.name);
    const file = path.join(runDir, 'run.json');
    const read = readJsonFileSafe<unknown>(file);
    let record: RunRecord | undefined;
    if (read.ok) {
      const parsed = RunRecordSchema.safeParse(read.data);
      if (parsed.success) record = parsed.data as RunRecord;
    }
    if (record === undefined) continue;
    let updatedAt = record.startedAt;
    try {
      updatedAt = new Date(fs.statSync(file).mtimeMs).toISOString();
    } catch {
      // keep startedAt
    }
    items.push({ record, possiblyInterrupted: isStaleRunning(record, updatedAt, nowMs) });
  }
  return items;
}

/** Reads run summaries from SQLite, falling back to run.json files if needed. */
export function loadRunSummaries(runtime: CliRuntime, nowMs: number): RunSummaryItem[] {
  const dbPath = path.join(runtime.appHome, 'db.sqlite');
  let dbItems: RunSummaryItem[] = [];
  try {
    dbItems = parseRunRowsFromDb(dbPath, nowMs);
  } catch {
    dbItems = [];
  }
  const fileItems = scanRunFiles(path.join(runtime.appHome, 'runs'), nowMs);
  const byId = new Map<string, RunSummaryItem>();
  for (const item of fileItems) byId.set(item.record.id, item);
  for (const item of dbItems) byId.set(item.record.id, item);
  return [...byId.values()].sort((left, right) => {
    const leftTime = left.record.finishedAt ?? left.record.startedAt;
    const rightTime = right.record.finishedAt ?? right.record.startedAt;
    if (leftTime !== rightTime) return leftTime < rightTime ? 1 : -1;
    return left.record.id < right.record.id ? 1 : -1;
  });
}

export async function runRunsCommand(argv: readonly string[], runtime: CliRuntime): Promise<number> {
  const io = runtime.io;
  try {
    const parsed = parseArgs(argv, [
      { name: 'search', takesValue: true },
      { name: 'status', takesValue: true },
      { name: 'limit', takesValue: true },
      { name: 'json' },
      { name: 'help', alias: 'h' },
    ]);
    if (flagSet(parsed, 'help')) {
      io.writeOut(`${RUNS_HELP}\n`);
      return 0;
    }
    if (parsed.positionals.length > 0) {
      throw new CliUsageError(`runs 不接受位置参数：${parsed.positionals.join(' ')}`);
    }
    const limitRaw = optionValue(parsed, 'limit');
    const limit = limitRaw !== undefined ? parseIntegerOption(limitRaw, '--limit') : undefined;
    if (limit !== undefined && limit < 0) throw new CliUsageError('--limit 必须是非负整数');
    const search = optionValue(parsed, 'search')?.trim().toLowerCase();
    const status = optionValue(parsed, 'status')?.trim();
    let items = loadRunSummaries(runtime, io.now().getTime());
    if (search !== undefined && search.length > 0) {
      items = items.filter((item) => {
        const record = item.record;
        return [record.id, record.specId, record.status, record.sessionId ?? '', record.modelRef ?? '']
          .join(' ')
          .toLowerCase()
          .includes(search);
      });
    }
    if (status !== undefined && status.length > 0) {
      items = items.filter((item) => item.record.status === status);
    }
    if (limit !== undefined) items = items.slice(0, limit);
    if (flagSet(parsed, 'json')) {
      io.writeOut(`${JSON.stringify(sanitizeCliValue({ runs: items }, runtime), null, 2)}\n`);
      return 0;
    }
    if (items.length === 0) {
      io.writeOut('暂无运行记录\n');
      return 0;
    }
    for (const item of items) {
      const record = item.record;
      const marker = item.possiblyInterrupted ? '  possibly interrupted（可能已中断）' : '';
      io.writeOut(
        `${record.id}  ${record.status}  ${record.specId}  ${record.startedAt}${record.sessionId !== undefined ? `  session=${record.sessionId}` : ''}${marker}\n`,
      );
    }
    return 0;
  } catch (error) {
    if (error instanceof CliUsageError) throw error;
    io.writeErr(`错误：${sanitizeCliText(formatErrorMessage(error), runtime)}\n`);
    return 0;
  }
}

function loadSessionRecords(runtime: CliRuntime): SessionRecord[] {
  const dbPath = path.join(runtime.appHome, 'db.sqlite');
  const sessions = new Map<string, SessionRecord>();
  if (fs.existsSync(dbPath)) {
    let owner;
    try {
      owner = getSqliteOwner(dbPath);
      migrateSqliteSchema(owner);
      const rows = owner
        .prepare('SELECT id, record_json FROM sessions ORDER BY updated_at DESC, id DESC')
        .all() as Array<{ id: string; record_json: string }>;
      for (const row of rows) {
        try {
          const parsed = SessionRecordSchema.safeParse(JSON.parse(row.record_json));
          if (parsed.success) sessions.set(parsed.data.id, parsed.data);
        } catch {
          // fall through to disk projection
        }
      }
    } catch {
      // ignore DB errors and scan projections
    } finally {
      if (owner !== undefined) closeSqliteOwner(dbPath);
    }
  }
  const sessionsRoot = path.join(runtime.appHome, 'sessions');
  if (fs.existsSync(sessionsRoot)) {
    for (const entry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || sessions.has(entry.name)) continue;
      const read = readJsonFileSafe<unknown>(path.join(sessionsRoot, entry.name, 'session.json'));
      if (!read.ok) continue;
      const parsed = SessionRecordSchema.safeParse(read.data);
      if (parsed.success) sessions.set(parsed.data.id, parsed.data);
    }
  }
  return [...sessions.values()].sort((left, right) => {
    if (left.updatedAt !== right.updatedAt) return left.updatedAt < right.updatedAt ? 1 : -1;
    return left.id < right.id ? 1 : -1;
  });
}

export async function runSessionsCommand(argv: readonly string[], runtime: CliRuntime): Promise<number> {
  const io = runtime.io;
  try {
    const parsed = parseArgs(argv, [
      { name: 'json' },
      { name: 'help', alias: 'h' },
    ]);
    if (flagSet(parsed, 'help')) {
      io.writeOut(`${SESSIONS_HELP}\n`);
      return 0;
    }
    if (parsed.positionals.length > 0) {
      throw new CliUsageError(`sessions 不接受位置参数：${parsed.positionals.join(' ')}`);
    }
    const sessions = loadSessionRecords(runtime);
    if (flagSet(parsed, 'json')) {
      io.writeOut(`${JSON.stringify(sanitizeCliValue({ sessions }, runtime), null, 2)}\n`);
      return 0;
    }
    if (sessions.length === 0) {
      io.writeOut('暂无会话记录\n');
      return 0;
    }
    for (const session of sessions) {
      io.writeOut(
        `${session.id}  ${session.status}  rounds=${String(session.rounds.length)}  latest=${session.latestVersion?.versionName ?? '无'}  ${session.updatedAt}\n`,
      );
    }
    return 0;
  } catch (error) {
    if (error instanceof CliUsageError) throw error;
    io.writeErr(`错误：${sanitizeCliText(formatErrorMessage(error), runtime)}\n`);
    return 0;
  }
}

function listWorkspaceVersions(runDir: string): string[] {
  const workspace = path.join(runDir, 'workspace');
  if (!fs.existsSync(workspace)) return [];
  try {
    return fs
      .readdirSync(workspace, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.includes('.tmp-'))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

export async function runShowCommand(argv: readonly string[], runtime: CliRuntime): Promise<number> {
  const io = runtime.io;
  const parsed = parseArgs(argv, [
    { name: 'json' },
    { name: 'help', alias: 'h' },
  ]);
  if (flagSet(parsed, 'help')) {
    io.writeOut(`${SHOW_HELP}\n`);
    return 0;
  }
  if (parsed.positionals.length > 1) {
    throw new CliUsageError('show 最多接受一个 runId');
  }
  const nowMs = io.now().getTime();
  let runId = parsed.positionals[0];
  if (runId === undefined) {
    const latest = loadRunSummaries(runtime, nowMs)[0];
    if (latest === undefined) {
      io.writeErr('错误：没有可展示的运行记录\n');
      return 2;
    }
    runId = latest.record.id;
  }
  if (!RUN_ID_PATTERN.test(runId)) {
    io.writeErr(`错误：无效的 runId：${runId}\n`);
    return 2;
  }
  const runDir = path.join(runtime.appHome, 'runs', runId);
  if (!fs.existsSync(runDir)) {
    io.writeErr(`错误：运行不存在：${runId}\n`);
    return 2;
  }
  const fallback = readRunRecordWithFallback(runDir);
  const stateRead = readStateSnapshotSafe(runDir);
  const state = stateRead.ok && stateRead.data !== undefined ? stateRead.data.state : {};
  const logRead = readJsonlFile(path.join(runDir, 'log.jsonl'));
  const versions = listWorkspaceVersions(runDir);
  let mtimeIso: string | undefined;
  for (const candidate of ['run.json', 'log.jsonl']) {
    const file = path.join(runDir, candidate);
    if (fs.existsSync(file)) {
      try {
        mtimeIso = new Date(fs.statSync(file).mtimeMs).toISOString();
      } catch {
        // ignore
      }
    }
  }
  const possiblyInterrupted =
    fallback.record !== undefined && isStaleRunning(fallback.record, mtimeIso, nowMs);
  const exitCode =
    !fallback.ok || fallback.degraded || fallback.record?.status === 'cancelled' ? 2 : 0;

  if (flagSet(parsed, 'json')) {
    io.writeOut(
      `${JSON.stringify(
        sanitizeCliValue(
          {
            ok: fallback.ok,
          degraded: fallback.degraded,
          missing: fallback.missing,
          corrupt: fallback.corrupt,
          source: fallback.source,
          warnings: fallback.warnings,
          ...(fallback.record !== undefined ? { record: fallback.record } : {}),
          ...(fallback.recovered !== undefined ? { recovered: fallback.recovered } : {}),
          possiblyInterrupted,
          state,
          versions,
          logEntries: logRead.entries.length,
            artifactRefs: {
              runDir: path.relative(runtime.appHome, runDir),
              report: fs.existsSync(path.join(runDir, 'report.md')),
              worklogs: fs.existsSync(path.join(runDir, 'worklogs')),
            },
          },
          runtime,
        ),
        null,
        2,
      )}\n`,
    );
    return exitCode;
  }

  if (!fallback.ok && fallback.recovered === undefined) {
    for (const warning of fallback.warnings) {
      io.writeOut(`损坏提示：${sanitizeCliText(warning, runtime)}\n`);
    }
    io.writeErr(`错误：运行 ${runId} 的记录缺失或损坏，且无法从日志/产物恢复\n`);
    return 2;
  }
  if (fallback.degraded) {
    io.writeOut(`记录降级展示（来源：${fallback.source}；主记录${fallback.corrupt ? '损坏' : '缺失'}）\n`);
    for (const warning of fallback.warnings) {
      io.writeOut(`损坏提示：${sanitizeCliText(warning, runtime)}\n`);
    }
    if (fallback.recovered !== undefined) {
      const recovered = fallback.recovered;
      io.writeOut(`runId：${recovered.id ?? runId}\n`);
      io.writeOut(`status：${recovered.status ?? 'unknown'}\n`);
      if (recovered.specId !== undefined) io.writeOut(`specId：${recovered.specId}\n`);
      if (recovered.specHash !== undefined) io.writeOut(`specHash：${recovered.specHash}\n`);
      io.writeOut(`log 事件数：${String(recovered.entryCount)}（lastSeq=${String(recovered.lastSeq)}）\n`);
    }
  } else if (fallback.record !== undefined) {
    const record = fallback.record;
    io.writeOut(`运行：${record.id}\n`);
    io.writeOut(`状态：${record.status}\n`);
    io.writeOut(`工作流：${record.specId}（${record.specHash}）\n`);
    if (record.sessionId !== undefined) io.writeOut(`会话：${record.sessionId}\n`);
    if (record.parentRunId !== undefined) io.writeOut(`父运行：${record.parentRunId}\n`);
    if (record.previousRunId !== undefined) io.writeOut(`上一轮：${record.previousRunId}\n`);
    io.writeOut(`开始：${record.startedAt}\n`);
    if (record.finishedAt !== undefined) io.writeOut(`完成：${record.finishedAt}\n`);
    if (record.modelRef !== undefined) io.writeOut(`模型：${record.modelRef}\n`);
    if (record.error !== undefined) {
      io.writeOut(`错误：${record.error.code}: ${sanitizeCliText(record.error.message, runtime)}\n`);
    }
    if (record.usage !== undefined) {
      io.writeOut(
        `用量：calls=${String(record.usage.calls ?? 0)} input=${String(record.usage.inputTokens ?? 0)} output=${String(record.usage.outputTokens ?? 0)} cached=${String(record.usage.cachedTokens ?? 0)}\n`,
      );
    }
  }
  if (possiblyInterrupted) {
    io.writeOut('提示：running 超过 30 分钟无心跳/写入，可能已中断（possibly interrupted）\n');
  }
  if (fallback.record?.status === 'cancelled') {
    io.writeOut('提示：运行状态为 cancelled（退出码 2）\n');
  }
  const review = state.review_result;
  if (review !== null && typeof review === 'object' && Array.isArray((review as { findings?: unknown }).findings)) {
    const findings = (review as { findings: unknown[] }).findings;
    io.writeOut(`findings：${String(findings.length)}（blocking=${String(typeof state.blockingCount === 'number' ? state.blockingCount : 0)}）\n`);
  }
  if (versions.length > 0) {
    io.writeOut(`版本：${versions.join(', ')}\n`);
  }
  io.writeOut(
    `日志事件：${String(logRead.entries.length)}；产物：run=${fs.existsSync(path.join(runDir, 'run.json')) ? '有' : '无'}, report=${fs.existsSync(path.join(runDir, 'report.md')) ? '有' : '无'}\n`,
  );
  return exitCode;
}
