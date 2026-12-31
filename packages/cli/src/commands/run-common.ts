import fs from 'node:fs';
import path from 'node:path';
import {
  buildRunReportMarkdown,
  type ServerContext,
} from '@crw2/server';
import {
  computeBlockingCount,
  subscribeRunEvents,
  type Finding,
  type PersistedRunEvent,
  type RunStatus,
  type RunWorkflowResult,
  type WorkflowState,
} from '@crw2/workflow';
import type { CliIo } from '../io.js';
import type { CliRuntime } from '../runtime.js';
import { sanitizeCliText } from './shared.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function truncate(text: string, max = 240): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Formats one persisted workflow event as a concise human-readable line. */
export function formatRunEvent(event: PersistedRunEvent, runtime: CliRuntime): string {
  const data = isRecord(event.data) ? event.data : {};
  const nodeId = typeof data.nodeId === 'string' ? data.nodeId : undefined;
  const tool = typeof data.name === 'string' ? data.name : typeof data.tool === 'string' ? data.tool : undefined;
  const status =
    typeof data.status === 'string'
      ? data.status
      : typeof data.outcome === 'string'
        ? data.outcome
        : typeof data.decision === 'string'
          ? data.decision
          : undefined;
  const reason = typeof data.reason === 'string' ? data.reason : undefined;
  const parts: string[] = [];
  if (nodeId !== undefined) parts.push(`node=${nodeId}`);
  if (tool !== undefined) parts.push(`tool=${tool}`);
  if (status !== undefined) parts.push(`status=${status}`);
  if (reason !== undefined) parts.push(`reason=${reason}`);
  if (parts.length === 0) {
    const keys = Object.keys(data);
    if (keys.length > 0) {
      parts.push(truncate(sanitizeCliText(JSON.stringify(data), runtime), 160));
    }
  }
  const prefix = event.seq !== undefined ? `[${String(event.seq)}]` : '[event]';
  return sanitizeCliText(`${prefix} ${event.type}${parts.length > 0 ? ` ${parts.join(' ')}` : ''}`, runtime);
}

/**
 * Subscribes to run events and prints them to stdout; returns an unsubscribe
 * function. When `filterRunId` is set only that run's own events are printed
 * (child/sub-run events are excluded).
 */
export function startEventPrinter(
  runtime: CliRuntime,
  io: CliIo,
  filterRunId?: string,
): () => void {
  return subscribeRunEvents((event) => {
    if (filterRunId !== undefined && event.runId !== filterRunId) return;
    io.writeOut(`${formatRunEvent(event, runtime)}\n`);
  });
}

export interface DeferredEventPrinter {
  /** Selects the target runId; buffered events matching it are flushed. */
  selectRunId(runId: string): void;
  readonly unsubscribe: () => void;
}

/**
 * Event printer for commands that only learn the target runId after starting
 * execution (`run`/`restart`). Events arriving before the runId is known are
 * buffered so synchronous start events are not lost; once selected, only the
 * target run's own events are printed (child/sub-run and concurrent runs are
 * filtered out).
 */
export function startDeferredEventPrinter(runtime: CliRuntime, io: CliIo): DeferredEventPrinter {
  let targetRunId: string | undefined;
  const pending: PersistedRunEvent[] = [];
  const print = (event: PersistedRunEvent): void => {
    io.writeOut(`${formatRunEvent(event, runtime)}\n`);
  };
  const unsubscribe = subscribeRunEvents((event) => {
    if (targetRunId === undefined) {
      pending.push(event);
      return;
    }
    if (event.runId !== targetRunId) return;
    print(event);
  });
  return {
    selectRunId(runId: string): void {
      if (targetRunId !== undefined) return;
      targetRunId = runId;
      for (const event of pending) {
        if (event.runId === targetRunId) print(event);
      }
      pending.length = 0;
    },
    unsubscribe,
  };
}

export function blockingCountFromState(state: WorkflowState | Record<string, unknown>): number {
  if (typeof state.blockingCount === 'number') return state.blockingCount;
  const review = state.review_result;
  if (isRecord(review) && Array.isArray(review.findings)) {
    return computeBlockingCount(review.findings as Finding[], state.severeOnly === true);
  }
  return 0;
}

export interface RunSummaryInput {
  readonly runId: string;
  readonly status: RunStatus;
  readonly state?: Record<string, unknown>;
  readonly error?: { readonly code?: string; readonly message: string };
  readonly versions?: readonly { readonly versionName: string }[];
  readonly runDir?: string;
}

/** Prints the final run summary shared by run/continue/restart commands. */
export function printRunSummary(io: CliIo, runtime: CliRuntime, summary: RunSummaryInput): void {
  const blocking = summary.state !== undefined ? blockingCountFromState(summary.state) : 0;
  const versionNames = (summary.versions ?? []).map((version) => version.versionName);
  io.writeOut(`运行 ${summary.runId} 结束：${summary.status}\n`);
  if (summary.state !== undefined) {
    io.writeOut(`阻塞 findings：${blocking}\n`);
  }
  if (versionNames.length > 0) {
    io.writeOut(`版本：${versionNames.join(', ')}\n`);
  }
  if (summary.runDir !== undefined) {
    io.writeOut(`运行目录：${sanitizeCliText(summary.runDir, runtime)}\n`);
  }
  if (summary.error !== undefined) {
    io.writeErr(
      `错误：${summary.error.code !== undefined ? `${summary.error.code}: ` : ''}${sanitizeCliText(summary.error.message, runtime)}\n`,
    );
  }
}

export function printWorkflowResult(
  io: CliIo,
  runtime: CliRuntime,
  result: RunWorkflowResult,
): void {
  printRunSummary(io, runtime, {
    runId: result.runId,
    status: result.status,
    state: result.state as Record<string, unknown>,
    ...(result.error !== undefined ? { error: result.error } : {}),
    versions: result.versions,
    runDir: result.runDir,
  });
}

/**
 * Copies the latest numeric code version and report.md into `<out>/` as a
 * paired export (`code_final` + `report.md`, suffixed `_2`, `_3`... on name
 * collisions). Failure only warns on stderr and never changes the exit code.
 */
export function exportRunOut(
  runtime: CliRuntime,
  ctx: ServerContext,
  runId: string,
  outDirInput: string,
  result?: RunWorkflowResult,
): void {
  const io = runtime.io;
  try {
    const detail = ctx.getRunDetail(runId);
    const numeric = detail.versions.filter((version) => version.versionNo !== null);
    if (numeric.length === 0) {
      io.writeErr('警告：运行没有代码版本产物，已跳过 --out 导出（不影响退出码）\n');
      return;
    }
    const latest = [...numeric].sort((a, b) => (b.versionNo ?? 0) - (a.versionNo ?? 0))[0]!;
    const runDir = result?.runDir ?? path.join(ctx.runsRoot, runId);
    const sourceDir = path.join(runDir, 'workspace', latest.versionName);
    if (!fs.existsSync(sourceDir)) {
      io.writeErr(
        `警告：找不到最终版本目录 ${sanitizeCliText(sourceDir, runtime)}，已跳过 --out 导出（不影响退出码）\n`,
      );
      return;
    }
    const outBase = path.resolve(io.cwd, outDirInput);
    fs.mkdirSync(outBase, { recursive: true });
    const report = sanitizeCliText(
      buildRunReportMarkdown({
        record: detail.record,
        state: detail.state,
        spec: detail.spec,
        workLogs: detail.workLogs,
        versions: detail.versions,
        approvals: [...detail.approvals, ...detail.deletionApprovals],
        plans: detail.plans,
        children: detail.children,
        generatedAt: io.now().toISOString(),
      }),
      runtime,
    );
    let index = 1;
    for (;;) {
      const codeName = index === 1 ? 'code_final' : `code_final_${String(index)}`;
      const reportName = index === 1 ? 'report.md' : `report_${String(index)}.md`;
      const targetDir = path.join(outBase, codeName);
      const reportPath = path.join(outBase, reportName);
      if (!fs.existsSync(targetDir) && !fs.existsSync(reportPath)) {
        try {
          fs.cpSync(sourceDir, targetDir, { recursive: true });
          fs.writeFileSync(reportPath, report, 'utf8');
          io.writeOut(`已导出：${sanitizeCliText(targetDir, runtime)} + ${sanitizeCliText(reportPath, runtime)}\n`);
        } catch (error) {
          try {
            if (fs.existsSync(targetDir)) {
              fs.rmSync(targetDir, { recursive: true, force: true });
            }
            if (fs.existsSync(reportPath)) {
              fs.rmSync(reportPath, { force: true });
            }
          } catch {
            // Best-effort cleanup of partial export.
          }
          io.writeErr(
            `警告：--out 导出失败：${sanitizeCliText(error instanceof Error ? error.message : String(error), runtime)}（不影响退出码）\n`,
          );
        }
        return;
      }
      index += 1;
      if (index > 999) {
        io.writeErr('警告：--out 目录中已存在过多同名导出，已跳过导出（不影响退出码）\n');
        return;
      }
    }
  } catch (error) {
    io.writeErr(
      `警告：--out 导出失败：${sanitizeCliText(error instanceof Error ? error.message : String(error), runtime)}（不影响退出码）\n`,
    );
  }
}
