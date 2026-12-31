import path from 'node:path';
import {
  computeSpecHash,
  resolveRunExitCode,
  validateCliRoundRounds,
} from '@crw2/workflow';
import { flagSet, optionValue, parseArgs, type FlagSpec } from '../args.js';
import { CliError, CliUsageError } from '../errors.js';
import type { CliRuntime } from '../runtime.js';
import { withServerContext } from '../runtime.js';
import {
  applySpecOverrides,
  buildSeedFileVersion,
  collectSeedFiles,
  collectTargets,
  parseCliRoundFlag,
  parsePermissionMode,
  parseRoundsMode,
  parseThinkingFlag,
  parseCliInputJson,
  resolveModelRefOption,
  resolveWorkflowChoice,
  stateHas,
  validateInputForSpec,
} from './shared.js';
import {
  blockingCountFromState,
  exportRunOut,
  printWorkflowResult,
  startDeferredEventPrinter,
} from './run-common.js';

export const RUN_HELP = `用法：crw2 run [需求...] [选项]

运行工作流（默认 review-fix-loop；--parallel-review 使用 parallel-review）。

选项：
  -f, --file <文件>          以既有代码开始（作为 code_base 版本摄入）
      --max-iter <n>         CLI 轮次 0–10（越界=参数错误）
      --rounds-mode <m>      up-to | exact
      --severe-only          仅严重 findings 阻塞
      --no-exec              不注册 run_command（禁用命令执行）
      --parallel-review      使用并行双视角审查模板
      --workflow <id|path>   内置模板/自定义工作流 id 或 Spec 文件
      --spec <file>          Spec JSON/YAML 文件
      --input <json>         自定义 Spec 的初始 state 输入 JSON 对象（按 Spec state 声明校验）
      --model <m>            模型名（可带 Provider/ 前缀）
      --provider <p>         供应商名（与 --model 组合）
      --thinking <level>     思考挡位（共享 core 挡位表或 budget:<n>）
      --permission-mode <m>  ask | auto | full
      --workspace <dir>      绑定工作区（登记到 workspaces.json，作为项目级角色记忆 projectId）
      --out <dir>            成对导出 code_final + report.md（重名 _2/_3）
      --no-stream            关闭增量事件输出（默认仅输出本 run 自身事件，不含子 run）
  -h, --help                 显示本帮助

退出码：0 完成且无阻塞；1 完成但达限仍有阻塞；2 运行/参数/配置错误。`;

const RUN_FLAGS: readonly FlagSpec[] = [
  { name: 'file', alias: 'f', takesValue: true },
  { name: 'max-iter', takesValue: true },
  { name: 'rounds-mode', takesValue: true },
  { name: 'severe-only' },
  { name: 'no-exec' },
  { name: 'parallel-review' },
  { name: 'workflow', takesValue: true },
  { name: 'spec', takesValue: true },
  { name: 'input', takesValue: true },
  { name: 'model', takesValue: true },
  { name: 'provider', takesValue: true },
  { name: 'thinking', takesValue: true },
  { name: 'permission-mode', takesValue: true },
  { name: 'workspace', takesValue: true },
  { name: 'out', takesValue: true },
  { name: 'no-stream' },
  { name: 'help', alias: 'h' },
];

export async function runRun(argv: readonly string[], runtime: CliRuntime): Promise<number> {
  const io = runtime.io;
  const parsed = parseArgs(argv, RUN_FLAGS);
  if (flagSet(parsed, 'help')) {
    io.writeOut(`${RUN_HELP}\n`);
    return 0;
  }
  const fileArg = optionValue(parsed, 'file');
  const maxIterFlag = parseCliRoundFlag(optionValue(parsed, 'max-iter'));
  const roundsModeFlag = parseRoundsMode(optionValue(parsed, 'rounds-mode'));
  const thinkingFlag = parseThinkingFlag(optionValue(parsed, 'thinking'));
  const permissionModeFlag = parsePermissionMode(optionValue(parsed, 'permission-mode'));
  const modelRefFlag = resolveModelRefOption({
    ...(optionValue(parsed, 'model') !== undefined ? { model: optionValue(parsed, 'model')! } : {}),
    ...(optionValue(parsed, 'provider') !== undefined
      ? { provider: optionValue(parsed, 'provider')! }
      : {}),
  });
  const workflowArg = optionValue(parsed, 'workflow');
  const specArg = optionValue(parsed, 'spec');
  const workspaceArg = optionValue(parsed, 'workspace');
  const explicitInput = parseCliInputJson(optionValue(parsed, 'input')) ?? {};
  if (workflowArg !== undefined && specArg !== undefined) {
    throw new CliUsageError('--workflow 与 --spec 不能同时使用');
  }
  const requirement = parsed.positionals.join(' ').trim();

  const seedFilesInput =
    fileArg !== undefined
      ? buildSeedFileVersion(collectSeedFiles(collectTargets([fileArg], io.cwd)))
      : undefined;

  return withServerContext(runtime, async (ctx) => {
    const snapshot = ctx.settings.snapshot();
    if (!snapshot.valid) {
      throw new CliError(`settings.json 无效：${snapshot.errors.join('; ')}`, 2);
    }
    const settings = snapshot.settings;
    const workspace =
      workspaceArg !== undefined
        ? ctx.addWorkspace({ path: path.resolve(io.cwd, workspaceArg) })
        : undefined;
    const parallelReview = flagSet(parsed, 'parallel-review') || settings.parallelReview === true;
    const selector =
      workflowArg ?? specArg ?? (parallelReview ? 'parallel-review' : 'review-fix-loop');
    const resolved = resolveWorkflowChoice(runtime, selector, ctx);
    const spec = applySpecOverrides(resolved.spec, {
      ...(modelRefFlag !== undefined ? { modelRef: modelRefFlag } : {}),
      ...(thinkingFlag !== undefined ? { thinking: thinkingFlag } : {}),
      ...(permissionModeFlag !== undefined ? { permissionMode: permissionModeFlag } : {}),
    });
    const overridden = resolved.specHash !== computeSpecHash(spec);
    const specRevision = overridden ? undefined : resolved.specRevision;

    let rounds = maxIterFlag;
    if (rounds === undefined) {
      const configured = settings.rounds.default;
      if (configured > 10) {
        io.writeErr(`提示：配置默认轮次 ${configured} 超过 CLI 上限 10，按 10 运行\n`);
        rounds = validateCliRoundRounds(10);
      } else {
        rounds = validateCliRoundRounds(configured);
      }
    }
    const input: Record<string, unknown> = { ...explicitInput };
    if (stateHas(spec, 'requirement')) {
      if (requirement.length > 0) input.requirement = requirement;
      else if (fileArg !== undefined && input.requirement === undefined) {
        input.requirement = `请审查/处理既有代码文件：${fileArg}`;
      }
    }
    const hasRequirement =
      typeof input.requirement === 'string' && input.requirement.trim().length > 0;
    if (!hasRequirement && fileArg === undefined && stateHas(spec, 'requirement')) {
      throw new CliUsageError(
        'run 需要需求描述（例如 crw2 run "实现 ..."）、-f <文件> 或 --input 中的 requirement',
      );
    }
    if (stateHas(spec, 'input_kind')) {
      if (seedFilesInput !== undefined) input.input_kind = 'existing';
      else if (input.input_kind === undefined) input.input_kind = 'requirement';
    }
    if (seedFilesInput !== undefined && stateHas(spec, 'code_ref')) {
      input.code_ref = { kind: 'version', ref: seedFilesInput.targetName };
    }
    if (stateHas(spec, 'maxIterations')) {
      if (maxIterFlag !== undefined || input.maxIterations === undefined) {
        input.maxIterations = rounds;
      }
    }
    if (stateHas(spec, 'roundsMode')) {
      if (roundsModeFlag !== undefined || input.roundsMode === undefined) {
        input.roundsMode = roundsModeFlag ?? 'up-to';
      }
    }
    if (stateHas(spec, 'severeOnly')) {
      if (flagSet(parsed, 'severe-only') || input.severeOnly === undefined) {
        input.severeOnly = flagSet(parsed, 'severe-only') || settings.severeOnly === true;
      }
    }
    validateInputForSpec(spec, input);

    const streaming = !flagSet(parsed, 'no-stream');
    const printer = streaming ? startDeferredEventPrinter(runtime, io) : undefined;
    try {
      const started = await ctx.startRun({
        spec,
        ...(specRevision !== undefined ? { specRevision } : {}),
        input,
        kind: 'run',
        ...(seedFilesInput !== undefined ? { seedFiles: [seedFilesInput] } : {}),
        ...(workspace !== undefined ? { projectId: workspace.id } : {}),
        ...(modelRefFlag !== undefined ? { modelRef: modelRefFlag } : {}),
        ...(flagSet(parsed, 'no-exec') ? { disableExec: true } : {}),
      });
      printer?.selectRunId(started.runId);
      const result = await started.promise;
      printer?.unsubscribe();
      printWorkflowResult(io, runtime, result);
      const exitCode = resolveRunExitCode({
        status: result.status,
        blockingCount: blockingCountFromState(result.state),
      });
      const outDir = optionValue(parsed, 'out');
      if (outDir !== undefined) {
        exportRunOut(runtime, ctx, started.runId, outDir, result);
      }
      return exitCode;
    } catch (error) {
      printer?.unsubscribe();
      throw error;
    }
  });
}

