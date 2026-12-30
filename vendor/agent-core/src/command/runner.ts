import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { ToolResult } from '@cra2/protocol';
import { maskSecrets } from '../permissions/redact.js';
import { ARTIFACT_WRITE_FAILED_NOTICE, writeToolArtifact } from '../tools/artifacts.js';
import { truncateUtf8HeadTail, utf8AlignStart, utf8CompleteEnd } from '../util/utf8.js';
import type { Workspace } from '../workspace/workspace.js';
import { sanitizeEnv, type EnvInput } from './env.js';
import { detectShell, type ShellInfo } from './shell.js';

export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
export const MAX_COMMAND_TIMEOUT_MS = 600_000;
export const OUTPUT_RING_BYTES = 64 * 1024;
export const MODEL_OUTPUT_BYTES = 8 * 1024;
export const MAX_FULL_OUTPUT_BYTES = 10 * 1024 * 1024;

export interface TimeoutSources {
  /** Tool argument `timeout_ms` (highest priority). */
  timeoutMs?: number;
  /** Explicitly configured `settings.json` `command.timeoutMs`. */
  settingsTimeoutMs?: number;
  /** `CRA2_EXEC_TIMEOUT` in seconds. */
  execTimeoutSeconds?: number;
}

/**
 * Resolves the effective command timeout: `timeout_ms` > settings
 * `command.timeoutMs` > `CRA2_EXEC_TIMEOUT × 1000` > 120000ms, capped at 600s.
 */
export function resolveCommandTimeoutMs(sources: TimeoutSources): number {
  let chosen: number | undefined;
  if (sources.timeoutMs !== undefined) {
    if (!Number.isFinite(sources.timeoutMs) || sources.timeoutMs <= 0) {
      throw new Error(`timeout_ms 必须为正数，得到：${String(sources.timeoutMs)}`);
    }
    chosen = Math.floor(sources.timeoutMs);
  } else if (sources.settingsTimeoutMs !== undefined) {
    if (!Number.isFinite(sources.settingsTimeoutMs) || sources.settingsTimeoutMs <= 0) {
      throw new Error(`settings command.timeoutMs 必须为正数，得到：${String(sources.settingsTimeoutMs)}`);
    }
    chosen = Math.floor(sources.settingsTimeoutMs);
  } else if (sources.execTimeoutSeconds !== undefined) {
    if (!Number.isFinite(sources.execTimeoutSeconds) || sources.execTimeoutSeconds <= 0) {
      throw new Error(`CRA2_EXEC_TIMEOUT 必须为正数，得到：${String(sources.execTimeoutSeconds)}`);
    }
    chosen = Math.floor(sources.execTimeoutSeconds * 1000);
  } else {
    chosen = DEFAULT_COMMAND_TIMEOUT_MS;
  }
  return Math.min(Math.max(1, chosen), MAX_COMMAND_TIMEOUT_MS);
}

const INTERACTIVE_COMMANDS = new Set([
  'vim',
  'vi',
  'nvim',
  'nano',
  'emacs',
  'less',
  'more',
  'top',
  'htop',
  'man',
  'ssh',
  'telnet',
  'ftp',
  'sftp',
  'mysql',
  'psql',
  'sqlite3',
  'python',
  'python3',
  'py',
  'ipython',
  'node',
  'irb',
  'julia',
  'lua',
  'bash',
  'sh',
  'zsh',
  'pwsh',
  'powershell',
  'cmd',
]);

const REPL_LIKE = new Set([
  'python',
  'python3',
  'py',
  'ipython',
  'node',
  'irb',
  'julia',
  'lua',
  'bash',
  'sh',
  'zsh',
  'pwsh',
  'powershell',
  'cmd',
  'sqlite3',
  'mysql',
  'psql',
]);

function detectInteractive(command: string): string | undefined {
  const trimmed = command.trim();
  if (trimmed === '') {
    return undefined;
  }
  if (/\bgit\s+rebase\s+-i\b/.test(trimmed)) {
    return 'git rebase -i';
  }
  const segments = trimmed.split(/(?:;|&&|\|\||\||\n)/);
  for (const segment of segments) {
    const part = segment.trim();
    if (part === '') {
      continue;
    }
    const firstToken = part.split(/\s+/)[0] ?? '';
    const base = firstToken.replace(/^.*[\\/]/, '').replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
    if (!INTERACTIVE_COMMANDS.has(base)) {
      continue;
    }
    const rest = part.slice(firstToken.length).trim();
    if (REPL_LIKE.has(base)) {
      // Bare interpreters without a script/argument open an interactive REPL.
      if (rest === '' || rest === '-i' || rest === '--interactive') {
        return base;
      }
      continue;
    }
    return base;
  }
  return undefined;
}

function hasUnquotedBackgroundSeparator(command: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? '';
    const next = command[index + 1] ?? '';
    if (quote !== null) {
      if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '&') {
      if (next === '&') {
        index += 1;
        continue;
      }
      // `2>&1` / `&>` fd redirections are not background separators.
      if (command[index - 1] === '>' || next === '>') {
        continue;
      }
      return true;
    }
  }
  return false;
}

function detectBackground(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed.endsWith('&&') || trimmed.endsWith('||')) {
    return false;
  }
  if (hasUnquotedBackgroundSeparator(trimmed)) {
    return true;
  }
  if (/^\s*nohup\s+/.test(trimmed)) {
    return true;
  }
  // Windows `start` launches detached processes.
  return /^\s*start(\s|$)/i.test(trimmed);
}

class OutputCollector {
  private chunks: Buffer[] = [];
  private keptBytes = 0;
  private fullChunks: Buffer[] = [];
  private fullBytes = 0;
  totalBytes = 0;

  push(chunk: Buffer): void {
    this.totalBytes += chunk.length;
    this.chunks.push(chunk);
    this.keptBytes += chunk.length;
    while (this.keptBytes > OUTPUT_RING_BYTES && this.chunks.length > 1) {
      const first = this.chunks[0];
      if (first === undefined) {
        break;
      }
      const excess = this.keptBytes - OUTPUT_RING_BYTES;
      if (first.length <= excess) {
        this.chunks.shift();
        this.keptBytes -= first.length;
      } else {
        this.chunks[0] = first.subarray(excess);
        this.keptBytes -= excess;
      }
    }
    if (this.fullBytes < MAX_FULL_OUTPUT_BYTES) {
      const remaining = MAX_FULL_OUTPUT_BYTES - this.fullBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      this.fullChunks.push(slice);
      this.fullBytes += slice.length;
    }
  }

  tail(): Buffer {
    const joined = Buffer.concat(this.chunks);
    // Chunk boundaries or ring-buffer drops may split a UTF-8 sequence; start
    // decoding at the next character boundary instead of emitting U+FFFD.
    const start = utf8AlignStart(joined, 0);
    return start === 0 ? joined : joined.subarray(start);
  }

  full(): Buffer {
    const joined = Buffer.concat(this.fullChunks);
    // The 10 MiB cap can cut a multibyte sequence at the tail; trim it.
    const end = utf8CompleteEnd(joined, joined.length);
    return end === joined.length ? joined : joined.subarray(0, end);
  }
}

function truncateHeadTail(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text, 'utf8');
  const parts = truncateUtf8HeadTail(buffer, maxBytes);
  if (!parts.truncated) {
    return { text, truncated: false };
  }
  return {
    text: `${parts.head}\n… [中间省略 ${parts.omittedBytes} 字节] …\n${parts.tail}`,
    truncated: true,
  };
}

function defaultKillTree(pid: number, platform: NodeJS.Platform): void {
  if (platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    } catch {
      // Best-effort kill; the close handler still resolves the run.
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Process may already have exited.
    }
  }
}

export interface CommandRunnerOptions {
  workspace: Workspace;
  dataDir: string;
  shell?: ShellInfo;
  /** Injected environment; core never reads `process.env` directly. */
  env: EnvInput;
  platform?: NodeJS.Platform;
  settingsTimeoutMs?: number;
  execTimeoutSeconds?: number;
  killTree?: (pid: number, platform: NodeJS.Platform) => void;
  /** Observability sink for non-fatal artifact spill failures. */
  onDiagnostic?: (message: string, error: unknown) => void;
}

export interface RunCommandArgs {
  command: string;
  purpose: string;
  cwd?: string;
  timeout_ms?: number;
}

export interface RunCommandContext {
  sessionId?: string;
  callId?: string;
  signal?: AbortSignal;
  /** Optional live output callback (masked text chunks for ephemeral tool.delta). */
  onOutput?: (stream: 'stdout' | 'stderr', delta: string) => void;
}

export interface CommandRunner {
  readonly shell: ShellInfo;
  run(args: RunCommandArgs, context?: RunCommandContext): Promise<ToolResult>;
}

/**
 * Non-interactive command execution with shell detection, timeout priority,
 * process-tree termination, output caps + artifact spill and env sanitization
 * (Design §6.6).
 */
export function createCommandRunner(options: CommandRunnerOptions): CommandRunner {
  const platform = options.platform ?? process.platform;
  const shell = options.shell ?? detectShell({ platform, env: options.env });
  const killTree = options.killTree ?? defaultKillTree;

  return {
    shell,
    run(args, context = {}) {
      return new Promise<ToolResult>((resolve) => {
        const command = args.command?.trim() ?? '';
        const purpose = args.purpose?.trim() ?? '';
        if (purpose === '') {
          resolve({ ok: false, content: '错误：run_command 必须提供 purpose（说明执行目的）。' });
          return;
        }
        if (command === '') {
          resolve({ ok: false, content: '错误：command 不能为空。' });
          return;
        }
        const interactive = detectInteractive(command);
        if (interactive !== undefined) {
          resolve({
            ok: false,
            content: `错误：不支持交互式命令（${interactive}）；请使用非交互参数或脚本方式执行。`,
          });
          return;
        }
        if (detectBackground(command)) {
          resolve({
            ok: false,
            content: '错误：不支持后台常驻进程（检测到 & 后台运行或 nohup）；请前台执行并配合超时控制。',
          });
          return;
        }
        const rawCwd = args.cwd?.trim() || '.';
        const resolvedCwd = options.workspace.resolve(rawCwd);
        if (resolvedCwd.denied) {
          resolve({ ok: false, content: `错误：${resolvedCwd.denyReason ?? '禁止访问该路径'}` });
          return;
        }
        if (!resolvedCwd.insideWorkspace) {
          resolve({ ok: false, content: `错误：cwd 超出工作区范围：${rawCwd}` });
          return;
        }
        if (!resolvedCwd.exists || !resolvedCwd.isDirectory) {
          resolve({ ok: false, content: `错误：cwd 不存在或不是目录：${rawCwd}` });
          return;
        }
        let timeoutMs: number;
        try {
          timeoutMs = resolveCommandTimeoutMs({
            ...(args.timeout_ms !== undefined ? { timeoutMs: args.timeout_ms } : {}),
            ...(options.settingsTimeoutMs !== undefined ? { settingsTimeoutMs: options.settingsTimeoutMs } : {}),
            ...(options.execTimeoutSeconds !== undefined ? { execTimeoutSeconds: options.execTimeoutSeconds } : {}),
          });
        } catch (error) {
          resolve({ ok: false, content: `错误：${error instanceof Error ? error.message : String(error)}` });
          return;
        }

        const env = sanitizeEnv(options.env);
        const startedAt = Date.now();
        const stdout = new OutputCollector();
        const stderr = new OutputCollector();
        const stdoutDecoder = new StringDecoder('utf8');
        const stderrDecoder = new StringDecoder('utf8');
        let child: ChildProcess;
        try {
          child = spawn(shell.path, shell.args(command), {
            cwd: resolvedCwd.absolutePath,
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            // cmd.exe needs the raw `/c <command>` string; Node's default
            // argument quoting corrupts embedded quotes (e.g. `node -e "..."`).
            ...(shell.kind === 'cmd' ? { windowsVerbatimArguments: true } : {}),
            detached: platform !== 'win32',
          });
        } catch (error) {
          resolve({
            ok: false,
            content: `错误：无法启动命令：${error instanceof Error ? error.message : String(error)}`,
          });
          return;
        }

        let settled = false;
        let timedOut = false;
        let cancelled = false;
        let abortHandler: (() => void) | undefined;

        const cleanup = (): void => {
          clearTimeout(timer);
          if (abortHandler !== undefined && context.signal !== undefined) {
            context.signal.removeEventListener('abort', abortHandler);
          }
        };

        const finish = (exitCode: number | null, signal: NodeJS.Signals | null, spawnError?: Error): void => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          if (context.onOutput !== undefined) {
            const stdoutRest = stdoutDecoder.end();
            const stderrRest = stderrDecoder.end();
            if (stdoutRest !== '') {
              context.onOutput('stdout', maskSecrets(stdoutRest));
            }
            if (stderrRest !== '') {
              context.onOutput('stderr', maskSecrets(stderrRest));
            }
          }
          const durationMs = Date.now() - startedAt;
          const displayCwd = resolvedCwd.relativePath || '.';
          const stdoutText = stdout.tail().toString('utf8');
          const stderrText = stderr.tail().toString('utf8');
          const stdoutClipped = truncateHeadTail(stdoutText, MODEL_OUTPUT_BYTES);
          const stderrClipped = truncateHeadTail(stderrText, MODEL_OUTPUT_BYTES);
          const needsArtifact =
            stdout.totalBytes > OUTPUT_RING_BYTES ||
            stderr.totalBytes > OUTPUT_RING_BYTES ||
            stdoutClipped.truncated ||
            stderrClipped.truncated;
          let fullOutputPath: string | undefined;
          let artifactWriteFailed = false;
          if (needsArtifact) {
            const fullContent = [
              `命令：${command}`,
              `Shell：${shell.label} (${shell.kind})`,
              `cwd：${displayCwd}`,
              `退出码：${exitCode ?? 'null'}；信号：${signal ?? 'none'}；耗时：${durationMs}ms`,
              '--- stdout ---',
              stdout.full().toString('utf8'),
              '--- stderr ---',
              stderr.full().toString('utf8'),
            ].join('\n');
            try {
              fullOutputPath = writeToolArtifact(
                options.dataDir,
                context.sessionId ?? 'default',
                context.callId ?? `cmd-${startedAt}`,
                maskSecrets(fullContent),
              );
            } catch (error) {
              options.onDiagnostic?.(ARTIFACT_WRITE_FAILED_NOTICE, error);
              fullOutputPath = undefined;
              artifactWriteFailed = true;
            }
          }
          const sections: string[] = [];
          sections.push(`命令：${command}`);
          sections.push(
            `Shell：${shell.label}；cwd：${displayCwd}；退出码：${exitCode ?? 'null'}；耗时：${durationMs}ms`,
          );
          sections.push('--- stdout ---');
          sections.push(stdoutClipped.text === '' ? '（无输出）' : stdoutClipped.text);
          sections.push('--- stderr ---');
          sections.push(stderrClipped.text === '' ? '（无输出）' : stderrClipped.text);
          if (fullOutputPath !== undefined) {
            sections.push(`完整输出已落盘：${fullOutputPath}`);
          }
          if (artifactWriteFailed) {
            sections.push(`（提示：${ARTIFACT_WRITE_FAILED_NOTICE}）`);
          }
          const body = sections.join('\n');
          const truncated = needsArtifact;
          const baseMetadata = {
            durationMs,
            shell: shell.kind,
            cwd: displayCwd,
            ...(exitCode !== null ? { exitCode } : {}),
            ...(truncated ? { truncated: true } : {}),
            ...(fullOutputPath !== undefined ? { fullOutputPath } : {}),
          };
          if (spawnError !== undefined) {
            resolve({
              ok: false,
              content: `错误：无法启动命令：${spawnError.message}`,
              metadata: baseMetadata,
            });
            return;
          }
          if (timedOut) {
            resolve({
              ok: false,
              content: `错误：命令执行超时（${timeoutMs}ms），已终止进程树。\n${body}`,
              ...(truncated ? { truncated: true } : {}),
              ...(fullOutputPath !== undefined ? { fullOutputPath } : {}),
              metadata: { ...baseMetadata, timedOut: true },
            });
            return;
          }
          if (cancelled) {
            resolve({
              ok: false,
              content: `错误：命令已取消。\n${body}`,
              ...(truncated ? { truncated: true } : {}),
              ...(fullOutputPath !== undefined ? { fullOutputPath } : {}),
              metadata: { ...baseMetadata, cancelled: true },
            });
            return;
          }
          if (exitCode !== 0) {
            resolve({
              ok: false,
              content: `错误：命令以退出码 ${exitCode ?? 'null'} 结束。\n${body}`,
              ...(truncated ? { truncated: true } : {}),
              ...(fullOutputPath !== undefined ? { fullOutputPath } : {}),
              metadata: baseMetadata,
            });
            return;
          }
          resolve({
            ok: true,
            content: body,
            ...(truncated ? { truncated: true } : {}),
            ...(fullOutputPath !== undefined ? { fullOutputPath } : {}),
            metadata: baseMetadata,
          });
        };

        child.stdout?.on('data', (chunk: Buffer) => {
          stdout.push(chunk);
          if (context.onOutput !== undefined) {
            const text = stdoutDecoder.write(chunk);
            if (text !== '') {
              context.onOutput('stdout', maskSecrets(text));
            }
          }
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr.push(chunk);
          if (context.onOutput !== undefined) {
            const text = stderrDecoder.write(chunk);
            if (text !== '') {
              context.onOutput('stderr', maskSecrets(text));
            }
          }
        });
        child.on('error', (error) => finish(null, null, error));
        child.on('close', (code, signal) => finish(code, signal));
        child.on('exit', (code, signal) => {
          // Grandchildren may keep stdio pipes open after the shell exits
          // (notably after taskkill); resolve shortly after exit regardless.
          setTimeout(() => finish(code, signal), 100);
        });

        const timer = setTimeout(() => {
          timedOut = true;
          if (child.pid !== undefined) {
            killTree(child.pid, platform);
          }
          // Guarantee resolution even if the shell ignores termination.
          setTimeout(() => finish(null, null), 2000);
        }, timeoutMs);

        if (context.signal !== undefined) {
          abortHandler = () => {
            cancelled = true;
            if (child.pid !== undefined) {
              killTree(child.pid, platform);
            }
            setTimeout(() => finish(null, null), 2000);
          };
          if (context.signal.aborted) {
            abortHandler();
          } else {
            context.signal.addEventListener('abort', abortHandler, { once: true });
          }
        }
      });
    },
  };
}
