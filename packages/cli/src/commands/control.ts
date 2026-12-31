import { resolveRunExitCode, type RunRestartRequest } from '@crw2/workflow';
import { flagSet, optionValue, parseArgs, type FlagSpec } from '../args.js';
import { CliError, CliUsageError, formatErrorMessage } from '../errors.js';
import type { CliRuntime } from '../runtime.js';
import { withServerContext } from '../runtime.js';
import {
  parseCliRoundFlag,
  parsePermissionMode,
  parseRoundsMode,
  parseThinkingFlag,
  resolveModelRefOption,
  sanitizeCliText,
} from './shared.js';
import {
  blockingCountFromState,
  printRunSummary,
  startDeferredEventPrinter,
  startEventPrinter,
} from './run-common.js';

export const CONTINUE_HELP = `用法：crw2 continue <runId> [选项]

续跑被中断/崩溃的同一 run（复用 checkpoint、步骤日志与上下文；
待定审批保持 pending 不消费）。

选项：
      --no-stream   关闭增量事件输出（默认仅输出本 run 自身事件，不含子 run）
  -h, --help        显示本帮助

退出码：0 完成且无阻塞；1 完成但达限仍有阻塞；2 运行/参数错误。`;

export const RESTART_HELP = `用法：crw2 restart-from-version <runId> [选项]
       crw2 resume <runId> [选项]（兼容别名）

从父 run 的最新/指定版本新建 run（fresh context、parent_run_id）。
继承规则：轮次设置与 --parallel-review 继承；--severe-only 与父取或；
--no-exec 不继承（需显式再传）。

选项：
      --from-version <n|code_vN>  指定起点版本（默认最新 code_vN）
      --max-iter <n>              CLI 轮次 0–10（覆盖继承值）
      --rounds-mode <m>           up-to | exact（覆盖继承值）
      --severe-only               与父取或
      --parallel-review           继承/启用并行审查工作流
      --no-exec                   新 run 禁用命令执行（不继承）
      --revision <id>             使用指定 approved Spec 修订
      --latest-revision           使用最新 approved Spec 修订
      --model <m> / --provider <p> / --thinking <level>
      --permission-mode <ask|auto|full>  权限模式（覆盖继承值）
      --no-stream                 关闭增量事件输出（默认仅输出重启产生的新 run
                                  自身事件，不含子 run 与父 run 事件）
  -h, --help                      显示本帮助

退出码：0 完成且无阻塞；1 完成但达限仍有阻塞；2 运行/参数错误。`;

const RESTART_FLAGS: readonly FlagSpec[] = [
  { name: 'from-version', takesValue: true },
  { name: 'max-iter', takesValue: true },
  { name: 'rounds-mode', takesValue: true },
  { name: 'severe-only' },
  { name: 'parallel-review' },
  { name: 'no-exec' },
  { name: 'revision', takesValue: true },
  { name: 'latest-revision' },
  { name: 'model', takesValue: true },
  { name: 'provider', takesValue: true },
  { name: 'thinking', takesValue: true },
  { name: 'permission-mode', takesValue: true },
  { name: 'no-stream' },
  { name: 'help', alias: 'h' },
];

export async function runContinueCommand(
  argv: readonly string[],
  runtime: CliRuntime,
): Promise<number> {
  const io = runtime.io;
  const parsed = parseArgs(argv, [
    { name: 'no-stream' },
    { name: 'help', alias: 'h' },
  ]);
  if (flagSet(parsed, 'help')) {
    io.writeOut(`${CONTINUE_HELP}\n`);
    return 0;
  }
  if (parsed.positionals.length !== 1) {
    throw new CliUsageError('continue 需要且仅需要一个 runId；用法：crw2 continue <runId>');
  }
  const runId = parsed.positionals[0]!;
  return withServerContext(runtime, async (ctx) => {
    const streaming = !flagSet(parsed, 'no-stream');
    const unsubscribe = streaming ? startEventPrinter(runtime, io, runId) : () => undefined;
    try {
      const result = await ctx.continueRun(runId);
      unsubscribe();
      printRunSummary(io, runtime, {
        runId: result.runId,
        status: result.status,
        state: result.state as Record<string, unknown>,
        ...(result.error !== undefined ? { error: result.error } : {}),
        versions: result.versions,
        runDir: result.runDir,
      });
      if (!result.resumed) {
        io.writeOut('提示：run 仍处于 interrupted（例如存在待定审批），未重复副作用\n');
      }
      return resolveRunExitCode({
        status: result.status,
        blockingCount: blockingCountFromState(result.state),
      });
    } catch (error) {
      unsubscribe();
      throw error;
    }
  });
}

export async function runRestartCommand(
  argv: readonly string[],
  runtime: CliRuntime,
  commandLabel: 'restart-from-version' | 'resume' = 'restart-from-version',
): Promise<number> {
  const io = runtime.io;
  const parsed = parseArgs(argv, RESTART_FLAGS);
  if (flagSet(parsed, 'help')) {
    io.writeOut(`${RESTART_HELP}\n`);
    return 0;
  }
  if (parsed.positionals.length !== 1) {
    throw new CliUsageError(
      `${commandLabel} 需要且仅需要一个 runId；用法：crw2 ${commandLabel} <runId> [选项]`,
    );
  }
  const runId = parsed.positionals[0]!;
  const maxIter = parseCliRoundFlag(optionValue(parsed, 'max-iter'));
  const roundsMode = parseRoundsMode(optionValue(parsed, 'rounds-mode'));
  const thinking = parseThinkingFlag(optionValue(parsed, 'thinking'));
  const permissionMode = parsePermissionMode(optionValue(parsed, 'permission-mode'));
  const modelRef = resolveModelRefOption({
    ...(optionValue(parsed, 'model') !== undefined ? { model: optionValue(parsed, 'model')! } : {}),
    ...(optionValue(parsed, 'provider') !== undefined
      ? { provider: optionValue(parsed, 'provider')! }
      : {}),
  });
  const revisionId = optionValue(parsed, 'revision');
  if (revisionId !== undefined && flagSet(parsed, 'latest-revision')) {
    throw new CliUsageError('--revision 与 --latest-revision 不能同时使用');
  }
  const request: RunRestartRequest = {
    ...(optionValue(parsed, 'from-version') !== undefined
      ? { fromVersion: optionValue(parsed, 'from-version')! }
      : {}),
    ...(maxIter !== undefined ? { maxIterations: maxIter } : {}),
    ...(roundsMode !== undefined ? { roundsMode } : {}),
    ...(flagSet(parsed, 'severe-only') ? { severeOnly: true } : {}),
    ...(flagSet(parsed, 'parallel-review') ? { parallelReview: true } : {}),
    ...(flagSet(parsed, 'no-exec') ? { disableExec: true } : {}),
    ...(revisionId !== undefined ? { revisionId } : {}),
    ...(flagSet(parsed, 'latest-revision') ? { latestRevision: true } : {}),
    ...(modelRef !== undefined ? { modelRef } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
  };
  return withServerContext(runtime, async (ctx) => {
    const streaming = !flagSet(parsed, 'no-stream');
    const printer = streaming ? startDeferredEventPrinter(runtime, io) : undefined;
    try {
      // restartRun creates the new runId internally and emits run.started
      // synchronously; capture it from the active-run set before awaiting so
      // streaming only prints the new run's own events (no child/parent runs).
      const activeBefore = new Set(ctx.activeRunIds());
      const restartPromise = ctx.restartRun(runId, request);
      const startedRunId = ctx.activeRunIds().find((id) => !activeBefore.has(id));
      if (startedRunId !== undefined) printer?.selectRunId(startedRunId);
      const result = await restartPromise;
      if (startedRunId === undefined) printer?.selectRunId(result.newRunId);
      printer?.unsubscribe();
      printRunSummary(io, runtime, {
        runId: result.newRunId,
        status: result.run.status,
        state: result.run.state as Record<string, unknown>,
        ...(result.run.error !== undefined ? { error: result.run.error } : {}),
        versions: result.run.versions,
        runDir: result.run.runDir,
      });
      io.writeOut(
        `继承：parent=${result.parentRunId}${result.fromVersion !== undefined ? ` from=${result.fromVersion}` : ''} maxIterations=${String(result.inherited.maxIterations)} roundsMode=${result.inherited.roundsMode} severeOnly=${String(result.inherited.severeOnly)} parallelReview=${String(result.inherited.parallelReview)} disableExec=${String(result.inherited.disableExec)}\n`,
      );
      if (result.specRevision !== undefined) {
        io.writeOut(`Spec 修订：${result.specRevision}\n`);
      }
      return resolveRunExitCode({
        status: result.run.status,
        blockingCount: blockingCountFromState(result.run.state),
      });
    } catch (error) {
      printer?.unsubscribe();
      if (error instanceof Error) {
        throw new CliError(sanitizeCliText(formatErrorMessage(error), runtime), 2);
      }
      throw error;
    }
  });
}
