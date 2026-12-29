import {
  resolveChatExitCode,
  type SessionRoundResult,
  type WorkflowSpec,
} from '@crw2/workflow';
import { flagSet, optionValue, parseArgs, type FlagSpec } from '../args.js';
import { CliError, CliUsageError, formatErrorMessage } from '../errors.js';
import type { CliRuntime } from '../runtime.js';
import { withServerContext } from '../runtime.js';
import {
  buildSeedFileVersion,
  collectSeedFiles,
  collectTargets,
  parseCliRoundFlag,
  parseRoundsMode,
  parseThinkingFlag,
  resolveModelRefOption,
  resolveWorkflowChoice,
  sanitizeCliText,
  stateHas,
  stateHasType,
} from './shared.js';
import { blockingCountFromState, startEventPrinter } from './run-common.js';

export const CHAT_HELP = `用法：crw2 chat [消息...] [选项]

会话薄 CLI（完整交互在 Web）。会话不提供 --parallel-review 与 --out（传入即参数错误）。

选项：
  -f, --file <文件>          以既有代码开始会话（与 --resume 互斥）
      --resume <sessionId>   恢复会话（恢复设置/版本起点/记忆作用域）
      --spec <id|file>       会话工作流 Spec（须声明 user_message 与 orchestrator_route；默认 chat-session）
      --max-iter <n>         CLI 轮次 0–10
      --rounds-mode <m>      up-to | exact
      --severe-only          仅严重 findings 阻塞
      --no-exec              不注册 run_command
      --model <m> / --provider <p> / --thinking <level>
      --no-stream            关闭增量事件输出
  -h, --help                 显示本帮助

退出码：0 干净；1 最后一轮达限仍有阻塞；2 运行/参数错误（无轮次为 0）。`;

const CHAT_FLAGS: readonly FlagSpec[] = [
  { name: 'file', alias: 'f', takesValue: true },
  { name: 'resume', takesValue: true },
  { name: 'spec', takesValue: true },
  { name: 'max-iter', takesValue: true },
  { name: 'rounds-mode', takesValue: true },
  { name: 'severe-only' },
  { name: 'no-exec' },
  { name: 'model', takesValue: true },
  { name: 'provider', takesValue: true },
  { name: 'thinking', takesValue: true },
  { name: 'no-stream' },
  { name: 'parallel-review' },
  { name: 'out', takesValue: true },
  { name: 'help', alias: 'h' },
];

interface ChatRoundOutcome {
  readonly exitCode: number;
  readonly reply: string;
  readonly round: SessionRoundResult;
}

export async function runChat(argv: readonly string[], runtime: CliRuntime): Promise<number> {
  const io = runtime.io;
  const parsed = parseArgs(argv, CHAT_FLAGS);
  if (flagSet(parsed, 'help')) {
    io.writeOut(`${CHAT_HELP}\n`);
    return 0;
  }
  if (flagSet(parsed, 'parallel-review')) {
    throw new CliUsageError('chat 不支持 --parallel-review（会话不提供并行审查）');
  }
  if (flagSet(parsed, 'out')) {
    throw new CliUsageError('chat 不支持 --out（会话每轮为独立 run，不导出成对目录）');
  }
  const fileArg = optionValue(parsed, 'file');
  const resumeArg = optionValue(parsed, 'resume');
  const specArg = optionValue(parsed, 'spec');
  if (fileArg !== undefined && resumeArg !== undefined) {
    throw new CliUsageError('chat 的 -f/--file 与 --resume 互斥，不能同时使用');
  }
  const maxIterFlag = parseCliRoundFlag(optionValue(parsed, 'max-iter'));
  const roundsModeFlag = parseRoundsMode(optionValue(parsed, 'rounds-mode'));
  const thinkingFlag = parseThinkingFlag(optionValue(parsed, 'thinking'));
  const modelRefFlag = resolveModelRefOption({
    ...(optionValue(parsed, 'model') !== undefined ? { model: optionValue(parsed, 'model')! } : {}),
    ...(optionValue(parsed, 'provider') !== undefined
      ? { provider: optionValue(parsed, 'provider')! }
      : {}),
  });
  const seedFilesInput =
    fileArg !== undefined
      ? buildSeedFileVersion(collectSeedFiles(collectTargets([fileArg], io.cwd)))
      : undefined;
  const positionalMessage = parsed.positionals.join(' ').trim();
  let nonInteractiveMessage: string | undefined =
    positionalMessage.length > 0 ? positionalMessage : undefined;
  if (nonInteractiveMessage === undefined && !io.interactive) {
    const stdinText = (await io.readStdin()).trim();
    if (stdinText.length > 0) {
      nonInteractiveMessage = stdinText;
    } else if (fileArg !== undefined) {
      nonInteractiveMessage = `请审查并说明这份既有代码（${fileArg}）。`;
    } else {
      throw new CliUsageError('chat 需要消息内容（位置参数或标准输入），或使用交互式终端');
    }
  }

  return withServerContext(runtime, async (ctx) => {
    const snapshot = ctx.settings.snapshot();
    if (!snapshot.valid) {
      throw new CliError(`settings.json 无效：${snapshot.errors.join('; ')}`, 2);
    }
    const settings = snapshot.settings;
    let customSpec: WorkflowSpec | undefined;
    if (specArg !== undefined) {
      customSpec = resolveWorkflowChoice(runtime, specArg, ctx).spec;
      if (!stateHas(customSpec, 'user_message')) {
        throw new CliError('chat --spec 工作流必须声明 state.user_message（用户消息）', 2);
      }
      if (!stateHasType(customSpec, 'user_message', ['string'])) {
        throw new CliError('chat --spec 工作流 state.user_message 类型应为 string', 2);
      }
      if (!stateHas(customSpec, 'orchestrator_route')) {
        throw new CliError('chat --spec 工作流必须声明 state.orchestrator_route（编排路由输出）', 2);
      }
      if (!stateHasType(customSpec, 'orchestrator_route', ['route', 'json', 'object'])) {
        throw new CliError('chat --spec 工作流 state.orchestrator_route 类型应为 route（或 json/object）', 2);
      }
    }
    let sessionId: string | undefined;
    if (resumeArg !== undefined) {
      try {
        const restored = ctx.sessionService.resumeSession(resumeArg);
        sessionId = restored.session.id;
      } catch (error) {
        throw new CliError(
          `无法恢复会话 ${resumeArg}：${sanitizeCliText(formatErrorMessage(error), runtime)}`,
          2,
        );
      }
      io.writeOut(`会话：${sessionId}\n`);
    }
    const ensureSession = (): string => {
      if (sessionId !== undefined) return sessionId;
      try {
        const created = ctx.sessionService.createSession({
          ...(maxIterFlag !== undefined ? { maxIterations: maxIterFlag } : {}),
          ...(roundsModeFlag !== undefined ? { roundsMode: roundsModeFlag } : {}),
          severeOnly: flagSet(parsed, 'severe-only') || settings.severeOnly === true,
          ...(modelRefFlag !== undefined || settings.modelRef !== undefined
            ? { modelRef: modelRefFlag ?? settings.modelRef! }
            : {}),
          ...(flagSet(parsed, 'no-exec') || settings.disableExec === true ? { disableExec: true } : {}),
          roundsConfig: settings.rounds,
        });
        sessionId = created.id;
      } catch (error) {
        throw new CliError(`无法创建会话：${sanitizeCliText(formatErrorMessage(error), runtime)}`, 2);
      }
      io.writeOut(`会话：${sessionId}\n`);
      return sessionId;
    };

    let firstRound = true;
    const runOneRound = async (message: string): Promise<ChatRoundOutcome> => {
      if (message.trim().length === 0) {
        throw new CliUsageError('会话消息不能为空');
      }
      const activeSessionId = ensureSession();
      const streaming = !flagSet(parsed, 'no-stream');
      const unsubscribe = streaming ? startEventPrinter(runtime, io) : () => undefined;
      try {
        const result = await ctx.sessionService.runRound({
          sessionId: activeSessionId,
          message,
          ...(maxIterFlag !== undefined ? { cliRound: maxIterFlag } : {}),
          ...(roundsModeFlag !== undefined ? { cliRoundsMode: roundsModeFlag } : {}),
          severeOnly: flagSet(parsed, 'severe-only') || settings.severeOnly === true,
          roundsConfig: settings.rounds,
          ...(thinkingFlag !== undefined ? { thinking: thinkingFlag } : {}),
          ...(modelRefFlag !== undefined ? { modelRef: modelRefFlag } : {}),
          ...(flagSet(parsed, 'no-exec') ? { disableExec: true } : {}),
          ...(firstRound && seedFilesInput !== undefined ? { seedFiles: [seedFilesInput] } : {}),
          ...(customSpec !== undefined ? { spec: customSpec } : {}),
        });
        firstRound = false;
        unsubscribe();
        io.writeOut(
          `第 ${String(result.round.roundNo)} 轮（${result.round.intent}，${result.round.status}，工作流 ${result.round.selectedWorkflow}）\n`,
        );
        io.writeOut(`回复：${sanitizeCliText(result.reply, runtime)}\n`);
        if (result.round.latestVersion !== undefined) {
          io.writeOut(`最新版本：${result.round.latestVersion}\n`);
        }
        if (result.round.error !== undefined) {
          io.writeErr(`错误：${sanitizeCliText(result.round.error, runtime)}\n`);
        }
        const blocking =
          result.round.blockingCount ?? blockingCountFromState(result.run.state);
        const exitCode = resolveChatExitCode({ status: result.round.status, blockingCount: blocking });
        return { exitCode, reply: result.reply, round: result };
      } catch (error) {
        unsubscribe();
        throw error;
      }
    };

    if (nonInteractiveMessage !== undefined) {
      const outcome = await runOneRound(nonInteractiveMessage);
      return outcome.exitCode;
    }
    let lastExitCode = 0;
    for (;;) {
      const line = await io.readLine('crw2 chat> ');
      if (line === null) break;
      const message = line.trim();
      if (message.length === 0) continue;
      if (message === '/exit' || message === '/quit' || message === 'exit') break;
      const outcome = await runOneRound(message);
      lastExitCode = outcome.exitCode;
    }
    return lastExitCode;
  });
}
