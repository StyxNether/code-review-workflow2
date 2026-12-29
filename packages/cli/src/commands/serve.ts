import { startServer, type RunningServer } from '@crw2/server';
import { flagSet, optionValue, parseArgs, type FlagSpec } from '../args.js';
import { CliError, CliUsageError, formatErrorMessage } from '../errors.js';
import type { CliRuntime } from '../runtime.js';
import { serverOptionsForRuntime } from '../runtime.js';
import { parseIntegerOption, sanitizeCliText } from './shared.js';

export const SERVE_HELP = `用法：crw2 serve [选项] / crw2

启动本地 Web 服务（仅绑定 127.0.0.1，默认随机端口并打印带一次性 token 的 URL）。

选项：
      --port <n>   指定端口（0–65535，默认随机）
      --no-open    不自动打开浏览器
  -h, --help       显示本帮助`;

const SERVE_FLAGS: readonly FlagSpec[] = [
  { name: 'port', takesValue: true },
  { name: 'no-open' },
  { name: 'help', alias: 'h' },
];

function waitForShutdown(signal: AbortSignal | undefined): Promise<void> {
  if (signal !== undefined) {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  }
  return new Promise((resolve) => {
    const stop = (): void => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      resolve();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

export async function runServe(argv: readonly string[], runtime: CliRuntime): Promise<number> {
  const io = runtime.io;
  const parsed = parseArgs(argv, SERVE_FLAGS);
  if (flagSet(parsed, 'help')) {
    io.writeOut(`${SERVE_HELP}\n`);
    return 0;
  }
  if (parsed.positionals.length > 0) {
    throw new CliUsageError(`serve 不接受位置参数：${parsed.positionals.join(' ')}`);
  }
  const portRaw = optionValue(parsed, 'port');
  let port: number | undefined;
  if (portRaw !== undefined) {
    port = parseIntegerOption(portRaw, '--port');
    if (port < 0 || port > 65535) {
      throw new CliUsageError('--port 必须在 0–65535 之间');
    }
  }
  let server: RunningServer;
  try {
    server = await startServer({
      ...serverOptionsForRuntime(runtime, 'interactive'),
      ...(port !== undefined ? { port } : {}),
    });
  } catch (error) {
    throw new CliError(
      `启动服务失败：${sanitizeCliText(formatErrorMessage(error), runtime)}`,
      2,
    );
  }
  let closed = false;
  try {
    io.writeOut(`crw2 服务已启动：${server.url}\n`);
    io.writeOut('按 Ctrl+C 停止服务。\n');
    if (!flagSet(parsed, 'no-open')) {
      try {
        await io.openBrowser(server.url);
      } catch {
        // Browser opening is best-effort.
      }
    }
    if (runtime.options.onServerStarted !== undefined) {
      await runtime.options.onServerStarted(server);
    }
    await waitForShutdown(runtime.options.signal);
    await server.close();
    closed = true;
    return 0;
  } finally {
    if (!closed) {
      await server.close();
    }
  }
}
