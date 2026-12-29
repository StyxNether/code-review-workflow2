import type { EvalCaseReport, EvalReport, EvalUsageSummary } from './types.js';

function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function formatCached(usage: EvalUsageSummary): string {
  const unknown =
    usage.cachedUnknownCases !== undefined && usage.cachedUnknownCases > 0
      ? `未知 ${String(usage.cachedUnknownCases)} 条`
      : '';
  if (usage.cachedTokens === undefined) {
    return usage.cachedUnknownCases !== undefined && usage.cachedUnknownCases > 0
      ? `未知（${unknown}）`
      : '未知';
  }
  if (usage.cacheHitRate !== undefined) {
    return `${String(usage.cachedTokens)}（${(usage.cacheHitRate * 100).toFixed(1)}%${unknown.length > 0 ? `；${unknown}` : ''}）`;
  }
  return `${String(usage.cachedTokens)}${unknown.length > 0 ? `（${unknown}）` : ''}`;
}

function renderCaseSection(item: EvalCaseReport): string[] {
  const lines: string[] = [];
  const mark = item.status === 'pass' ? 'PASS' : 'FAIL';
  lines.push(`### [${mark}] ${item.id} — ${item.title}`);
  lines.push('');
  lines.push(`- 类型：${item.kind}`);
  lines.push(`- 耗时：${String(item.durationMs)} ms`);
  lines.push(
    `- Token：调用 ${String(item.usage.calls)} 次，输入 ${String(item.usage.inputTokens)}，输出 ${String(item.usage.outputTokens)}，缓存 ${formatCached(item.usage)}`,
  );
  lines.push(
    `- Trace：模型调用 ${String(item.trace.modelCalls)} 次；工具 ${item.trace.toolNames.length > 0 ? item.trace.toolNames.join(', ') : '无'}（事件 ${String(item.trace.toolEventCount)}）；节点工作日志 ${String(item.trace.workLogCount)}；拒绝审批决策 ${String(item.trace.deniedApprovalDecisions)}`,
  );
  if (item.error !== undefined) {
    lines.push(`- 错误：${item.error}`);
  }
  lines.push('');
  if (item.checks.length > 0) {
    lines.push('断言：');
    for (const check of item.checks) {
      lines.push(`- [${check.passed ? 'x' : ' '}] ${check.name}：${check.detail}`);
    }
    lines.push('');
  }
  return lines;
}

/** Renders the Markdown eval report. */
export function renderEvalMarkdown(report: EvalReport): string {
  const lines: string[] = [];
  lines.push('# crw2 eval 报告');
  lines.push('');
  lines.push(
    `- 结果：${String(report.passed)} / ${String(report.total)} 通过，${String(report.failed)} 失败`,
  );
  lines.push(`- 总耗时：${String(report.durationMs)} ms`);
  lines.push(
    `- 总 Token：调用 ${String(report.totals.calls)} 次，输入 ${String(report.totals.inputTokens)}，输出 ${String(report.totals.outputTokens)}，缓存 ${formatCached(report.totals)}`,
  );
  lines.push('');
  lines.push('| 用例 | 类型 | 结果 | 模型调用 | 输入 | 输出 | 缓存 | 耗时(ms) |');
  lines.push('|------|------|------|----------|------|------|------|----------|');
  for (const item of report.cases) {
    lines.push(
      `| ${cell(item.id)} | ${item.kind} | ${item.status === 'pass' ? '通过' : '失败'} | ${String(item.trace.modelCalls)} | ${String(item.usage.inputTokens)} | ${String(item.usage.outputTokens)} | ${cell(formatCached(item.usage))} | ${String(item.durationMs)} |`,
    );
  }
  lines.push('');
  lines.push('## 用例详情');
  lines.push('');
  for (const item of report.cases) {
    lines.push(...renderCaseSection(item));
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/** Renders the machine-readable eval report JSON. */
export function renderEvalJson(report: EvalReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
