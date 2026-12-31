import { CliError, CliUsageError, formatErrorMessage } from './errors.js';
import { createCliIo, type CliIo } from './io.js';
import { createRuntime, type CliRunOptions, type CliRuntime } from './runtime.js';
import { runChat } from './commands/chat.js';
import { runConfigCommand } from './commands/config.js';
import { runContinueCommand, runRestartCommand } from './commands/control.js';
import { runEvalCommand } from './commands/eval.js';
import { runGraphCommand } from './commands/graph.js';
import { runReview } from './commands/review.js';
import { runRunsCommand, runSessionsCommand, runShowCommand } from './commands/records.js';
import { runRun } from './commands/run.js';
import { runServe } from './commands/serve.js';
import { runUninstallCommand } from './commands/uninstall.js';
import { sanitizeCliText } from './commands/shared.js';

export const CLI_PACKAGE_NAME = '@crw2/cli' as const;
export const CLI_VERSION = '0.1.0' as const;

export {
  createCliIo,
  createMemoryIo,
  type CliIo,
  type MemoryIoOptions,
  type MemoryIoState,
  type UserEnvAdapter,
} from './io.js';
export { createRuntime, withServerContext, type CliRunOptions, type CliRuntime } from './runtime.js';
export { CliError, CliUsageError } from './errors.js';

export const CLI_HELP = `crw2 — code-review-workflow2 多 Agent 审查工作流 CLI

用法：crw2 <命令> [选项]

命令：
  serve                     启动本地 Web 服务并打开浏览器（默认命令）
  run [需求] | -f <文件>    运行工作流
  chat [消息...]            会话薄 CLI（-f / --resume）
  review <路径...> | -      单次代码审查（--json/--per-file/-o）
  runs                      列出运行记录
  sessions                  列出会话记录
  show [runId]              展示运行详情（损坏降级展示，退出码 2）
  continue <runId>          续跑被中断/崩溃的同一 run
  restart-from-version <runId>  从旧版本新建 run（兼容别名 resume）
  graph                     导出 mermaid 图
  config [show|test|set|import]  配置快照/自检/设置/旧 ~/.crw 配置导入
  eval                      运行确定性评测并生成报告
  uninstall                 分级确认卸载（数据目录护栏；永不触碰工作区）
  --version                 显示版本
  help                      显示本帮助

环境变量：CRW2_HOME（数据目录，默认 ~/.crw2）、CRW2_<PROVIDER>_API_KEY 等。
退出码：0 完成；1 达限仍有阻塞（或 review --json 含严重 finding / eval 失败）；
        2 运行/参数/配置错误。`;

function printHelp(io: CliIo): void {
  io.writeOut(`${CLI_HELP}\n`);
}

/**
 * CLI entry point: dispatches one command and returns its exit code (0/1/2).
 * All commands share the server/workflow services so Web and CLI semantics
 * (settings validation, dynamic runs, approvals fail-closed) stay identical.
 */
export async function runCli(argv: readonly string[], options: CliRunOptions = {}): Promise<number> {
  const io = options.io ?? createCliIo();
  const runtime: CliRuntime = createRuntime(io, options);
  try {
    if (argv.length === 0) {
      return await runServe([], runtime);
    }
    const first = argv[0]!;
    if (first === '--version' || first === '-v' || first === 'version') {
      io.writeOut(`crw2 ${CLI_VERSION}\n`);
      return 0;
    }
    if (first === '--help' || first === '-h' || first === 'help') {
      printHelp(io);
      return 0;
    }
    const rest = argv.slice(1);
    switch (first) {
      case 'serve':
        return await runServe(rest, runtime);
      case 'run':
        return await runRun(rest, runtime);
      case 'chat':
        return await runChat(rest, runtime);
      case 'review':
        return await runReview(rest, runtime);
      case 'runs':
        return await runRunsCommand(rest, runtime);
      case 'sessions':
        return await runSessionsCommand(rest, runtime);
      case 'show':
        return await runShowCommand(rest, runtime);
      case 'continue':
        return await runContinueCommand(rest, runtime);
      case 'restart-from-version':
        return await runRestartCommand(rest, runtime, 'restart-from-version');
      case 'resume':
        return await runRestartCommand(rest, runtime, 'resume');
      case 'graph':
        return await runGraphCommand(rest, runtime);
      case 'config':
        return await runConfigCommand(rest, runtime);
      case 'eval':
        return await runEvalCommand(rest, runtime);
      case 'uninstall':
        return await runUninstallCommand(rest, runtime);
      default:
        throw new CliUsageError(`未知命令：${first}（运行 crw2 --help 查看可用命令）`);
    }
  } catch (error) {
    const code = error instanceof CliError ? error.code : 2;
    const message = sanitizeCliText(formatErrorMessage(error), runtime);
    io.writeErr(`错误：${message}\n`);
    return code;
  }
}
