import path from 'node:path';
import {
  StagingError,
  VersionStore,
  assertVersionName,
  type ApprovalDto,
  type FixItem,
  type Finding,
  type PlanRecord,
  type RunDiffFileDto,
  type RunDiffResponseDto,
  type RunRecord,
  type VersionSummaryDto,
  type WorkLogRecord,
  type WorkflowSpec,
  type SqliteConnectionOwner,
} from '@crw2/workflow';
import { sanitizeText } from './errors.js';

export interface ReportInput {
  readonly record: RunRecord;
  readonly state: Record<string, unknown>;
  readonly spec: WorkflowSpec;
  readonly workLogs: readonly WorkLogRecord[];
  readonly versions: readonly VersionSummaryDto[];
  readonly approvals: readonly ApprovalDto[];
  readonly plans: readonly PlanRecord[];
  readonly children: readonly RunRecord[];
  readonly generatedAt: string;
  /** Route-level sanitizer (secrets + home/app data paths); defaults to sanitizeText. */
  readonly sanitize?: (text: string) => string;
}

type Sanitizer = (text: string) => string;

function sanitizerFor(input: ReportInput): Sanitizer {
  return input.sanitize ?? ((text: string) => sanitizeText(text));
}

function safeText(text: unknown, clean: Sanitizer, max = 2000): string {
  const value = typeof text === 'string' ? text : JSON.stringify(text);
  const cleaned = clean(value ?? '').replace(/\r/g, '');
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

/** Escapes Markdown table cell delimiters/newlines after sanitization. */
function tableCell(text: unknown, clean: Sanitizer, max = 2000): string {
  return safeText(text, clean, max).replace(/\|/g, '\\|').replace(/\n/g, '<br>');
}

function findingsFromState(state: Record<string, unknown>): Finding[] {
  const review = state.review_result;
  if (review !== null && typeof review === 'object' && Array.isArray((review as { findings?: unknown }).findings)) {
    return ((review as { findings: unknown[] }).findings as Finding[]) ?? [];
  }
  return [];
}

function fixesFromState(state: Record<string, unknown>): FixItem[] {
  const fixes = state.fixes;
  if (fixes !== null && typeof fixes === 'object' && Array.isArray((fixes as { fixes?: unknown }).fixes)) {
    return ((fixes as { fixes: unknown[] }).fixes as FixItem[]) ?? [];
  }
  return [];
}

/** Renders a human-readable Markdown report for a run (exportable from Web/CLI). */
export function buildRunReportMarkdown(input: ReportInput): string {
  const { record, state } = input;
  const clean = sanitizerFor(input);
  const fmt = (value: unknown, max = 2000): string => safeText(value, clean, max);
  const cell = (value: unknown, max = 2000): string => tableCell(value, clean, max);
  const findings = findingsFromState(state);
  const fixes = fixesFromState(state);
  const lines: string[] = [
    `# 运行报告 ${fmt(record.id)}`,
    '',
    `- 生成时间：${fmt(input.generatedAt)}`,
    `- 状态：${fmt(record.status)}`,
    `- 工作流：${fmt(record.specId)}（specHash: ${fmt(record.specHash)}）`,
    ...(record.specRevision !== undefined ? [`- Spec 修订：${fmt(record.specRevision)}`] : []),
    ...(record.sessionId !== undefined ? [`- 会话：${fmt(record.sessionId)}`] : []),
    ...(record.parentRunId !== undefined ? [`- 父运行：${fmt(record.parentRunId)}`] : []),
    ...(record.previousRunId !== undefined ? [`- 上一轮：${fmt(record.previousRunId)}`] : []),
    `- 开始：${fmt(record.startedAt)}`,
    ...(record.finishedAt !== undefined ? [`- 完成：${fmt(record.finishedAt)}`] : []),
    ...(record.modelRef !== undefined ? [`- 模型：${fmt(record.modelRef)}`] : []),
    ...(record.error !== undefined
      ? [`- 错误：${fmt(record.error.code)}：${fmt(record.error.message)}`]
      : []),
    '',
    '## 用量与缓存',
    '',
  ];
  if (record.usage !== undefined) {
    lines.push(
      `- 调用次数：${record.usage.calls ?? 0}`,
      `- 输入 tokens：${record.usage.inputTokens ?? 0}`,
      `- 输出 tokens：${record.usage.outputTokens ?? 0}`,
      `- 缓存命中 tokens：${record.usage.cachedTokens ?? 0}`,
      `- 缓存命中率：${
        record.usage.cacheHitRate !== undefined
          ? `${(record.usage.cacheHitRate * 100).toFixed(1)}%`
          : '未知'
      }`,
    );
  } else {
    lines.push('- 无用量记录');
  }
  if (record.budget !== undefined) {
    lines.push(
      '',
      '## 预算',
      '',
      `- 已用 tokens：${record.budget.spentTokens ?? 0}${record.budget.maxTokens !== undefined ? ` / ${record.budget.maxTokens}` : ''}`,
      `- 工具轮次：${record.budget.toolRounds ?? 0}${record.budget.maxToolRounds !== undefined ? ` / ${record.budget.maxToolRounds}` : ''}`,
      `- 节点执行：${record.budget.nodeExecutions ?? 0}${record.budget.maxNodeExecutions !== undefined ? ` / ${record.budget.maxNodeExecutions}` : ''}`,
    );
  }
  lines.push('', '## 审查结论', '');
  const review = state.review_result as { summary?: string } | undefined;
  if (review !== undefined && typeof review.summary === 'string' && review.summary.length > 0) {
    lines.push(`摘要：${fmt(review.summary)}`, '');
  }
  if (findings.length === 0) {
    lines.push('- 无 findings');
  } else {
    lines.push('| ID | 严重度 | 位置 | 问题 | 建议 |', '|----|--------|------|------|------|');
    for (const finding of findings) {
      lines.push(
        `| ${cell(finding.id ?? '', 40)} | ${cell(finding.severity, 20)} | ${cell(finding.location, 160)} | ${cell(finding.issue, 300)} | ${cell(finding.suggestion ?? '', 300)} |`,
      );
    }
  }
  lines.push('', '## 修复项', '');
  if (fixes.length === 0) {
    lines.push('- 无修复记录');
  } else {
    for (const fix of fixes) {
      lines.push(
        `- ${fmt(fix.finding_id, 40)}：${fmt(fix.status, 20)} — ${fmt(fix.note, 300)}`,
      );
    }
  }
  lines.push('', '## 版本', '');
  if (input.versions.length === 0) {
    lines.push('- 无代码版本');
  } else {
    for (const version of input.versions) {
      lines.push(
        `- ${fmt(version.versionName)}：${version.manifest.files.length} 个文件，${version.manifest.totalBytes} 字节，fingerprint=${fmt(version.fingerprint)}`,
      );
    }
  }
  lines.push('', '## 节点时间线', '');
  if (input.workLogs.length === 0) {
    lines.push('- 无节点日志');
  } else {
    lines.push('| 节点 | 尝试 | 状态 | 耗时(ms) | 工具 | 说明 |', '|------|------|------|----------|------|------|');
    for (const log of input.workLogs) {
      lines.push(
        `| ${cell(log.nodeId, 60)} | ${cell(log.attemptKey)} | ${cell(log.outcome)} | ${Math.round(log.durationMs)} | ${cell(log.toolEvents.map((event) => `${event.name}:${event.status}`).join(', '))} | ${cell(log.error?.message ?? '', 200)} |`,
      );
    }
  }
  lines.push('', '## 审批', '');
  if (input.approvals.length === 0) {
    lines.push('- 无审批记录');
  } else {
    for (const approval of input.approvals) {
      lines.push(
        `- [${fmt(approval.kind)}] ${fmt(approval.id)}：${fmt(approval.status)}${
          approval.path !== undefined
            ? `（${fmt(approval.path)}，${approval.size ?? 0} 字节，sha256=${fmt(approval.sha256 ?? '')}）`
            : ''
        }${approval.decision?.reason !== undefined ? `，理由：${fmt(approval.decision.reason, 200)}` : ''}`,
      );
    }
  }
  if (input.plans.length > 0) {
    lines.push('', '## 动态计划', '');
    for (const plan of input.plans) {
      lines.push(
        `- ${fmt(plan.id)}（${fmt(plan.kind)}）状态：${fmt(plan.status)}${plan.reason !== undefined ? `，原因：${fmt(plan.reason, 200)}` : ''}${plan.childRunId !== undefined ? `，子运行：${fmt(plan.childRunId)}` : ''}`,
      );
    }
  }
  if (input.children.length > 0) {
    lines.push('', '## 子运行', '');
    for (const child of input.children) {
      lines.push(`- ${fmt(child.id)}（${fmt(child.kind)}）状态：${fmt(child.status)}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function sanitizeJsonValue(value: unknown, clean: Sanitizer): unknown {
  if (typeof value === 'string') return clean(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeJsonValue(item, clean));
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = sanitizeJsonValue(item, clean);
    }
    return result;
  }
  return value;
}

/** Parses JSON report payload for `?format=json`. */
export function buildRunReportJson(input: ReportInput): string {
  const clean = sanitizerFor(input);
  const findings = findingsFromState(input.state);
  const fixes = fixesFromState(input.state);
  const payload = {
    runId: input.record.id,
    generatedAt: input.generatedAt,
    record: input.record,
    findings,
    fixes,
    versions: input.versions.map((version) => ({
      versionName: version.versionName,
      versionNo: version.versionNo,
      fingerprint: version.fingerprint,
      files: version.manifest.files.map((file) => file.path),
    })),
    workLogs: input.workLogs.map((log) => ({
      nodeId: log.nodeId,
      attemptKey: log.attemptKey,
      outcome: log.outcome,
      durationMs: log.durationMs,
      tools: log.toolEvents.map((event) => ({
        name: event.name,
        status: event.status,
        durationMs: event.durationMs,
      })),
    })),
    approvals: input.approvals,
    plans: input.plans.map((plan) => ({
      id: plan.id,
      kind: plan.kind,
      status: plan.status,
      reason: plan.reason,
      childRunId: plan.childRunId,
    })),
    children: input.children.map((child) => ({ id: child.id, kind: child.kind, status: child.status })),
  };
  return JSON.stringify(sanitizeJsonValue(payload, clean), null, 2);
}

function splitLines(text: string | undefined): string[] {
  if (text === undefined || text.length === 0) return [];
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

const MAX_LCS_CELLS = 1_000_000;
const MAX_LCS_LINES = 4096;

/** Line diff with `+`/`-`/` ` prefixes (deterministic LCS, bounded work). */
export function buildTextDiff(
  oldText: string | undefined,
  newText: string | undefined,
  maxLines = 1500,
): string[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const prefix = a.slice(0, start).map((line) => ` ${line}`);
  const suffix = a.slice(endA).map((line) => ` ${line}`);
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const middle: string[] = [];
  if (midA.length === 0) {
    for (const line of midB) middle.push(`+${line}`);
  } else if (midB.length === 0) {
    for (const line of midA) middle.push(`-${line}`);
  } else if (
    midA.length > MAX_LCS_LINES ||
    midB.length > MAX_LCS_LINES ||
    midA.length * midB.length > MAX_LCS_CELLS
  ) {
    for (const line of midA) middle.push(`-${line}`);
    for (const line of midB) middle.push(`+${line}`);
  } else {
    const n = midA.length;
    const m = midB.length;
    const width = m + 1;
    // Flat Uint32Array: per-side caps + product cap keep allocation bounded
    // even for pathological one-sided huge inputs (e.g. 1,000,000 x 1 lines).
    const dp = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
      const rowBase = i * width;
      const nextBase = (i + 1) * width;
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[rowBase + j] =
          midA[i] === midB[j]
            ? dp[nextBase + j + 1]! + 1
            : Math.max(dp[nextBase + j]!, dp[rowBase + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        middle.push(` ${midA[i]}`);
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
        middle.push(`-${midA[i]}`);
        i += 1;
      } else {
        middle.push(`+${midB[j]}`);
        j += 1;
      }
    }
    while (i < n) {
      middle.push(`-${midA[i]}`);
      i += 1;
    }
    while (j < m) {
      middle.push(`+${midB[j]}`);
      j += 1;
    }
  }
  const combined = [...prefix, ...middle, ...suffix];
  if (combined.length <= maxLines) return combined;
  return [
    ...combined.slice(0, maxLines),
    `… 已截断（共 ${combined.length} 行差异）`,
  ];
}

/**
 * Compares two versions of a run and returns per-file line diffs for the Web
 * version viewer. Version directories are verified through `VersionStore`.
 */
export function diffRunVersions(input: {
  readonly runDir: string;
  readonly runId: string;
  readonly owner: SqliteConnectionOwner;
  readonly from: string;
  readonly to: string;
}): RunDiffResponseDto {
  assertVersionName(input.from);
  assertVersionName(input.to);
  const store = new VersionStore({
    runDir: input.runDir,
    runId: input.runId,
    owner: input.owner,
  });
  const fromVersion = store.readVersion(input.from);
  const toVersion = store.readVersion(input.to);
  if (fromVersion === undefined) {
    throw new StagingError('version_missing', `版本不存在：${input.from}`);
  }
  if (toVersion === undefined) {
    throw new StagingError('version_missing', `版本不存在：${input.to}`);
  }
  const fromFiles = new Map(fromVersion.manifest.files.map((file) => [file.path, file]));
  const toFiles = new Map(toVersion.manifest.files.map((file) => [file.path, file]));
  const paths = [...new Set([...fromFiles.keys(), ...toFiles.keys()])].sort();
  const files: RunDiffFileDto[] = [];
  for (const filePath of paths) {
    const oldEntry = fromFiles.get(filePath);
    const newEntry = toFiles.get(filePath);
    if (oldEntry === undefined && newEntry !== undefined) {
      const content = toVersion.files.get(filePath)?.toString('utf8');
      files.push({
        path: filePath,
        status: 'added',
        newSha256: newEntry.sha256,
        lines: buildTextDiff(undefined, content),
      });
      continue;
    }
    if (oldEntry !== undefined && newEntry === undefined) {
      const content = fromVersion.files.get(filePath)?.toString('utf8');
      files.push({
        path: filePath,
        status: 'removed',
        oldSha256: oldEntry.sha256,
        lines: buildTextDiff(content, undefined),
      });
      continue;
    }
    if (oldEntry !== undefined && newEntry !== undefined) {
      if (oldEntry.sha256 === newEntry.sha256) {
        files.push({
          path: filePath,
          status: 'unchanged',
          oldSha256: oldEntry.sha256,
          newSha256: newEntry.sha256,
          lines: [],
        });
      } else {
        const oldContent = fromVersion.files.get(filePath)?.toString('utf8');
        const newContent = toVersion.files.get(filePath)?.toString('utf8');
        files.push({
          path: filePath,
          status: 'changed',
          oldSha256: oldEntry.sha256,
          newSha256: newEntry.sha256,
          lines: buildTextDiff(oldContent, newContent),
        });
      }
    }
  }
  return { runId: input.runId, from: input.from, to: input.to, files };
}

/** Relative run directory helper shared by server routes. */
export function runDirectory(runsRoot: string, runId: string): string {
  return path.join(runsRoot, runId);
}
