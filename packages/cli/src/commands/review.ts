import fs from 'node:fs';
import path from 'node:path';
import { resolveReviewExitCode, type RunWorkflowResult } from '@crw2/workflow';
import { flagSet, optionValue, parseArgs, type FlagSpec } from '../args.js';
import { CliError, CliUsageError, formatErrorMessage } from '../errors.js';
import type { CliRuntime } from '../runtime.js';
import { withServerContext } from '../runtime.js';
import {
  CLI_MAX_SEED_FILE_BYTES,
  applySpecOverrides,
  buildSeedFileVersion,
  collectSeedFiles,
  collectTargets,
  parsePermissionMode,
  parseThinkingFlag,
  resolveModelRefOption,
  resolveWorkflowChoice,
  sanitizeCliText,
  sanitizeCliValue,
  stateHas,
  stateHasType,
} from './shared.js';

export const REVIEW_HELP = `用法：crw2 review <路径...> | - [选项]

单次审查（复用单审查工作流）：
  - 单文件/stdin（-）：内联快审（文件内容嵌入提示词）
  - 多路径/目录：整项目一次审查（扫描文件并作为 code_base 版本供只读工具检查）
  - --per-file：回退逐文件隔离审查

选项：
      --spec <id|file>       审查工作流（内置模板/自定义工作流 id 或 Spec 文件；默认 single-review）
      --per-file             逐文件隔离审查
      --json                 输出 JSON（仅 --json 且存在【严重】时退出 1）
  -o, --out <file>           将报告写入文件（Markdown 或 JSON）
      --no-exec              不注册 run_command
      --model <m> / --provider <p> / --thinking <level>
      --permission-mode <m>  ask | auto | full
  -h, --help                 显示本帮助

退出码：0 完成；1 仅 --json 模式下存在【严重】finding；2 运行/参数/配置错误。`;

const REVIEW_FLAGS: readonly FlagSpec[] = [
  { name: 'spec', takesValue: true },
  { name: 'per-file' },
  { name: 'json' },
  { name: 'out', alias: 'o', takesValue: true },
  { name: 'no-exec' },
  { name: 'model', takesValue: true },
  { name: 'provider', takesValue: true },
  { name: 'thinking', takesValue: true },
  { name: 'permission-mode', takesValue: true },
  { name: 'help', alias: 'h' },
];

export interface ReviewFindingDto {
  readonly severity: string;
  readonly location: string;
  readonly issue: string;
  readonly suggestion: string;
}

export interface ReviewRunOutcome {
  readonly runId: string;
  readonly status: string;
  readonly summary: string;
  readonly findings: readonly ReviewFindingDto[];
  readonly severeCount: number;
  readonly error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractFindings(state: Record<string, unknown>): {
  summary: string;
  findings: ReviewFindingDto[];
} {
  const review = state.review_result;
  if (!isRecord(review)) return { summary: '', findings: [] };
  const summary = typeof review.summary === 'string' ? review.summary : '';
  const rawFindings = Array.isArray(review.findings) ? review.findings : [];
  const findings: ReviewFindingDto[] = [];
  for (const raw of rawFindings) {
    if (!isRecord(raw)) continue;
    findings.push({
      severity: typeof raw.severity === 'string' ? raw.severity : '一般',
      location: typeof raw.location === 'string' ? raw.location : '',
      issue: typeof raw.issue === 'string' ? raw.issue : '',
      suggestion: typeof raw.suggestion === 'string' ? raw.suggestion : '',
    });
  }
  return { summary, findings };
}

function countSevere(findings: readonly ReviewFindingDto[]): number {
  return findings.filter((finding) => finding.severity === '严重').length;
}

function toOutcome(runId: string, result: RunWorkflowResult): ReviewRunOutcome {
  const state = result.state as Record<string, unknown>;
  const { summary, findings } = extractFindings(state);
  const severeCount = countSevere(findings);
  return {
    runId,
    status: result.status,
    summary,
    findings,
    severeCount,
    ...(result.error !== undefined
      ? { error: `${result.error.code}: ${result.error.message}` }
      : {}),
  };
}

function tableCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function renderFindingsMarkdown(findings: readonly ReviewFindingDto[]): string[] {
  if (findings.length === 0) return ['- 未发现问题。'];
  const lines = ['| 严重度 | 位置 | 问题 | 建议 |', '|--------|------|------|------|'];
  for (const finding of findings) {
    lines.push(
      `| ${tableCell(finding.severity)} | ${tableCell(finding.location)} | ${tableCell(finding.issue)} | ${tableCell(finding.suggestion)} |`,
    );
  }
  return lines;
}

export interface ReviewReport {
  readonly mode: 'inline' | 'stdin' | 'project' | 'per-file';
  readonly status: 'completed' | 'failed';
  readonly severeCount: number;
  readonly findings: readonly ReviewFindingDto[];
  readonly runs: readonly (ReviewRunOutcome & { readonly file?: string })[];
}

function renderMarkdownReport(report: ReviewReport): string {
  const lines: string[] = [
    '# 代码审查报告',
    '',
    `- 模式：${report.mode}`,
    `- 状态：${report.status}`,
    `- 严重 findings：${String(report.severeCount)}`,
    '',
    '## 摘要',
    '',
  ];
  if (report.mode === 'per-file') {
    for (const run of report.runs) {
      lines.push(`### ${run.file ?? '(unknown)'}`, '', `- 状态：${run.status}（run ${run.runId}）`);
      if (run.summary.length > 0) lines.push(`- 摘要：${run.summary}`);
      if (run.error !== undefined) lines.push(`- 错误：${run.error}`);
      lines.push('', ...renderFindingsMarkdown(run.findings), '');
    }
  } else {
    const run = report.runs[0];
    if (run !== undefined) {
      lines.push(`- 运行：${run.runId}`);
      lines.push(`- 摘要：${run.summary.length > 0 ? run.summary : '（无）'}`);
      if (run.error !== undefined) lines.push(`- 错误：${run.error}`);
      lines.push('', '## 发现', '', ...renderFindingsMarkdown(report.findings));
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function renderJsonReport(report: ReviewReport): string {
  const base = {
    mode: report.mode,
    status: report.status,
    severeCount: report.severeCount,
    findings: report.findings,
    runs: report.runs.map((run) => ({
      ...(run.file !== undefined ? { file: run.file } : {}),
      runId: run.runId,
      status: run.status,
      summary: run.summary,
      findings: run.findings,
      severeCount: run.severeCount,
      ...(run.error !== undefined ? { error: run.error } : {}),
    })),
  };
  return `${JSON.stringify(base, null, 2)}\n`;
}

interface ReviewTaskInput {
  readonly displayName: string;
  readonly files: readonly { readonly path: string; readonly content: Buffer }[];
  readonly inline: boolean;
}

export async function runReview(argv: readonly string[], runtime: CliRuntime): Promise<number> {
  const io = runtime.io;
  const parsed = parseArgs(argv, REVIEW_FLAGS);
  if (flagSet(parsed, 'help')) {
    io.writeOut(`${REVIEW_HELP}\n`);
    return 0;
  }
  const perFile = flagSet(parsed, 'per-file');
  const jsonMode = flagSet(parsed, 'json');
  const outPath = optionValue(parsed, 'out');
  const specArg = optionValue(parsed, 'spec');
  const noExec = flagSet(parsed, 'no-exec');
  const thinking = parseThinkingFlag(optionValue(parsed, 'thinking'));
  const permissionMode = parsePermissionMode(optionValue(parsed, 'permission-mode'));
  const modelRef = resolveModelRefOption({
    ...(optionValue(parsed, 'model') !== undefined ? { model: optionValue(parsed, 'model')! } : {}),
    ...(optionValue(parsed, 'provider') !== undefined
      ? { provider: optionValue(parsed, 'provider')! }
      : {}),
  });
  const inputs = [...parsed.positionals];
  if (inputs.length === 0) {
    throw new CliUsageError('review 需要至少一个路径或 -（标准输入）');
  }
  const usesStdin = inputs.includes('-');
  if (usesStdin && inputs.length > 1) {
    throw new CliUsageError('review 的 -（标准输入）不能与文件路径同时使用');
  }
  if (usesStdin && perFile) {
    throw new CliUsageError('review --per-file 不支持标准输入（-）');
  }

  let tasks: ReviewTaskInput[];
  let mode: ReviewReport['mode'];
  if (usesStdin) {
    const stdinText = await io.readStdin(CLI_MAX_SEED_FILE_BYTES);
    const content = Buffer.from(stdinText, 'utf8');
    if (content.length > CLI_MAX_SEED_FILE_BYTES) {
      throw new CliError(
        `标准输入过大（${content.length} 字节，上限 ${CLI_MAX_SEED_FILE_BYTES} 字节）`,
        2,
      );
    }
    tasks = [
      {
        displayName: '<stdin>',
        files: [{ path: 'stdin.txt', content }],
        inline: true,
      },
    ];
    mode = 'stdin';
  } else {
    const targets = collectTargets(inputs, io.cwd);
    if (perFile) {
      const perFileTasks: ReviewTaskInput[] = [];
      for (const target of targets) {
        const files = collectSeedFiles([target], {
          maxFiles: 2000,
          maxTotalBytes: Number.MAX_SAFE_INTEGER,
        });
        for (const file of files) {
          const displayName =
            targets.length > 1 && target.isDirectory
              ? `${path.basename(target.absolutePath)}/${file.path}`
              : file.path;
          perFileTasks.push({
            displayName,
            files: [file],
            inline: true,
          });
        }
      }
      if (perFileTasks.length === 0) {
        throw new CliError('未找到可审查的文件', 2);
      }
      if (perFileTasks.length > 2000) {
        throw new CliError('逐文件审查文件数超过上限 2000；请缩小审查范围', 2);
      }
      tasks = perFileTasks;
      mode = 'per-file';
    } else if (targets.length === 1 && !targets[0]!.isDirectory) {
      const files = collectSeedFiles(targets);
      tasks = [
        {
          displayName: inputs[0]!,
          files,
          inline: true,
        },
      ];
      mode = 'inline';
    } else {
      const files = collectSeedFiles(targets);
      tasks = [
        {
          displayName: inputs.join(' '),
          files,
          inline: false,
        },
      ];
      mode = 'project';
    }
  }

  return withServerContext(runtime, async (ctx) => {
    const snapshot = ctx.settings.snapshot();
    if (!snapshot.valid) {
      throw new CliError(`settings.json 无效：${snapshot.errors.join('; ')}`, 2);
    }
    const resolved = resolveWorkflowChoice(runtime, specArg ?? 'single-review', ctx);
    const template = resolved.spec;
    if (!stateHas(template, 'review_result')) {
      throw new CliError('review 使用的 --spec 工作流必须声明 state.review_result（审查报告输出）', 2);
    }
    if (!stateHasType(template, 'review_result', ['findings', 'json'])) {
      throw new CliError('review 使用的 --spec 工作流 state.review_result 类型应为 findings（或 json）', 2);
    }
    if (!stateHasType(template, 'requirement', ['string'])) {
      throw new CliError('review 使用的 --spec 工作流必须声明 string 类型的 state.requirement（审查输入文本）', 2);
    }
    if (stateHas(template, 'code_ref') && !stateHasType(template, 'code_ref', ['ref'])) {
      throw new CliError('review 使用的 --spec 工作流 state.code_ref 类型应为 ref', 2);
    }
    if (mode === 'project' && !stateHas(template, 'code_ref')) {
      throw new CliError('review 整项目模式使用的 --spec 工作流必须声明 state.code_ref', 2);
    }
    const spec = applySpecOverrides(template, {
      ...(modelRef !== undefined ? { modelRef } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
    });
    const runs: (ReviewRunOutcome & { file?: string })[] = [];
    for (const task of tasks) {
      const files = task.files;
      let requirement: string;
      if (task.inline) {
        const parts = files.map((file) => {
          const text = file.content.toString('utf8');
          return `文件：${task.displayName}\n\`\`\`\n${text}\n\`\`\``;
        });
        requirement = [
          '请审查以下代码并输出 review_result JSON 契约。',
          ...parts,
        ].join('\n\n');
      } else {
        requirement = [
          '请审查以下项目文件并输出 review_result JSON 契约；使用只读工具读取代码，只报告可定位的问题。',
          `文件列表（${String(files.length)}）：`,
          ...files.map((file) => `- ${file.path}`),
        ].join('\n');
      }
      let runId: string | undefined;
      try {
        const started = await ctx.startRun({
          spec,
          kind: 'review',
          input: {
            requirement,
            ...(stateHas(spec, 'code_ref')
              ? { code_ref: { kind: 'version', ref: 'code_base' } }
              : {}),
          },
          seedFiles: [buildSeedFileVersion(files)],
          ...(modelRef !== undefined ? { modelRef } : {}),
          ...(noExec ? { disableExec: true } : {}),
        });
        runId = started.runId;
        const result = await started.promise;
        runs.push({
          ...toOutcome(runId, result),
          ...(mode === 'per-file' ? { file: task.displayName } : {}),
        });
      } catch (error) {
        runs.push({
          runId: runId ?? '(failed)',
          status: 'failed',
          summary: '',
          findings: [],
          severeCount: 0,
          error: formatErrorMessage(error),
          ...(mode === 'per-file' ? { file: task.displayName } : {}),
        });
      }
    }
    const allFindings = runs.flatMap((run) => run.findings);
    const severeCount = allFindings.filter((finding) => finding.severity === '严重').length;
    const status: ReviewReport['status'] =
      runs.length > 0 && runs.every((run) => run.status === 'completed') ? 'completed' : 'failed';
    // Sanitize the assembled report exactly once (previously outcomes were
    // sanitized once in the loop and then again when pushed).
    const report: ReviewReport = sanitizeCliValue(
      { mode, status, severeCount, findings: allFindings, runs },
      runtime,
    );
    const rendered = jsonMode ? renderJsonReport(report) : renderMarkdownReport(report);
    if (outPath !== undefined) {
      const absolute = path.resolve(io.cwd, outPath);
      try {
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        fs.writeFileSync(absolute, rendered, 'utf8');
      } catch (error) {
        throw new CliError(
          `写入审查报告失败：${sanitizeCliText(formatErrorMessage(error), runtime)}`,
          2,
        );
      }
      if (!jsonMode) {
        io.writeOut(`审查报告已写入：${sanitizeCliText(absolute, runtime)}\n`);
      }
    } else {
      io.writeOut(rendered);
    }
    const failedRun = report.runs.find((run) => run.status !== 'completed');
    if (failedRun?.error !== undefined) {
      io.writeErr(`错误：${failedRun.error}\n`);
    }
    return resolveReviewExitCode({ status, severeCount, jsonMode });
  });
}
