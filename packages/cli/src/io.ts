import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliError } from './errors.js';

/** Persistent user-environment operations used by `crw2 uninstall`. */
export interface UserEnvAdapter {
  readPathEntries(): Promise<string[]> | string[];
  removePathEntries(entries: readonly string[]): Promise<void> | void;
  removeEnvVar(name: string): Promise<boolean> | boolean;
}

export interface CliIo {
  writeOut(text: string): void;
  writeErr(text: string): void;
  /** Reads stdin; when `maxBytes` is set, fails closed once the limit is exceeded. */
  readStdin(maxBytes?: number): Promise<string>;
  /** Reads one interactive answer; returns null on EOF. */
  readLine(prompt: string): Promise<string | null>;
  readonly interactive: boolean;
  readonly env: Record<string, string | undefined>;
  readonly cwd: string;
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  openBrowser(url: string): Promise<void> | void;
  readonly userEnv: UserEnvAdapter;
  now(): Date;
}

export interface CliIoOverrides {
  writeOut?: (text: string) => void;
  writeErr?: (text: string) => void;
  readStdin?: (maxBytes?: number) => Promise<string>;
  readLine?: (prompt: string) => Promise<string | null>;
  interactive?: boolean;
  env?: Record<string, string | undefined>;
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  openBrowser?: (url: string) => Promise<void> | void;
  userEnv?: UserEnvAdapter;
  now?: () => Date;
}

function profilePaths(homeDir: string): string[] {
  return ['.bashrc', '.zshrc', '.profile', '.bash_profile'].map((name) =>
    path.join(homeDir, name),
  );
}

const MANAGED_ENV_BEGIN = '# >>> crw2 managed env >>>';
const MANAGED_ENV_END = '# <<< crw2 managed env <<<';

function filterManagedBlock(
  lines: readonly string[],
  beginMarker: string,
  endMarker: string,
  shouldRemoveLine: (line: string) => boolean,
): { readonly lines: string[]; readonly changed: boolean } {
  const result: string[] = [];
  let changed = false;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.trim() === beginMarker) {
      const end = lines.findIndex((item, i) => i > index && item.trim() === endMarker);
      if (end >= 0) {
        const inner = lines.slice(index + 1, end);
        const keptInner = inner.filter((item) => !shouldRemoveLine(item));
        if (keptInner.length !== inner.length) {
          changed = true;
          if (keptInner.length > 0) {
            result.push(line, ...keptInner, lines[end]!);
          }
          index = end + 1;
          continue;
        }
        result.push(...lines.slice(index, end + 1));
        index = end + 1;
        continue;
      }
    }
    result.push(line);
    index += 1;
  }
  return { lines: result, changed };
}

function profileEol(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/** Atomically replaces a profile file in the same directory (temp + rename). */
function writeFileAtomicPreservingMode(file: string, content: string): void {
  let mode: number | undefined;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch {
    mode = undefined;
  }
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.crw2-tmp-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(16).slice(2, 8)}`,
  );
  try {
    if (mode !== undefined) {
      fs.writeFileSync(temp, content, { encoding: 'utf8', mode });
    } else {
      fs.writeFileSync(temp, content, 'utf8');
    }
    fs.renameSync(temp, file);
  } catch (error) {
    try {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    } catch {
      // best-effort temp cleanup
    }
    throw error;
  }
}

function removeManagedEnvVars(homeDir: string, names: ReadonlySet<string>): boolean {
  let removedAny = false;
  for (const file of profilePaths(homeDir)) {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const result = filterManagedBlock(
      text.split(/\r?\n/),
      MANAGED_ENV_BEGIN,
      MANAGED_ENV_END,
      (line) => {
        const match = /^export ([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
        return match?.[1] !== undefined && names.has(match[1]);
      },
    );
    if (result.changed) {
      writeFileAtomicPreservingMode(file, result.lines.join(profileEol(text)));
      removedAny = true;
    }
  }
  return removedAny;
}

function splitPathEntries(raw: string | undefined, platform: NodeJS.Platform): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const delimiter = platform === 'win32' ? ';' : ':';
  return raw
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function runPowerShell(script: string): string {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

function quotePs(value: string): string {
  return value.replace(/'/g, "''");
}

/** OS-backed user environment adapter (Windows registry via PowerShell; POSIX managed profile blocks). */
export function createOsUserEnv(
  env: Record<string, string | undefined>,
  homeDir: string,
  platform: NodeJS.Platform,
): UserEnvAdapter {
  if (platform === 'win32') {
    return {
      readPathEntries() {
        try {
          const raw = runPowerShell("[Environment]::GetEnvironmentVariable('Path','User')");
          return splitPathEntries(raw, platform);
        } catch {
          return splitPathEntries(env.Path ?? env.PATH, platform);
        }
      },
      removePathEntries(entries) {
        if (entries.length === 0) return;
        const target = new Set(entries.map((entry) => entry.toLowerCase()));
        const current = splitPathEntries(runPowerShell("[Environment]::GetEnvironmentVariable('Path','User')"), platform);
        const remaining = current.filter((entry) => !target.has(entry.toLowerCase()));
        runPowerShell(
          `[Environment]::SetEnvironmentVariable('Path', '${quotePs(remaining.join(';'))}', 'User')`,
        );
      },
      removeEnvVar(name) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          throw new Error(`环境变量名不合法：${name}`);
        }
        runPowerShell(`[Environment]::SetEnvironmentVariable('${quotePs(name)}', $null, 'User')`);
        return true;
      },
    };
  }
  return {
    readPathEntries() {
      return splitPathEntries(env.PATH, platform);
    },
    removePathEntries(entries) {
      if (entries.length === 0) return;
      const begin = '# >>> crw2 managed path >>>';
      const end = '# <<< crw2 managed path <<<';
      const target = new Set(entries);
      let changed = false;
      for (const file of profilePaths(homeDir)) {
        let text: string;
        try {
          text = fs.readFileSync(file, 'utf8');
        } catch {
          continue;
        }
        const result = filterManagedBlock(text.split(/\r?\n/), begin, end, (line) => {
          const match = /^export PATH='(.*):\$PATH'$/.exec(line);
          return match?.[1] !== undefined && target.has(match[1]);
        });
        if (result.changed) {
          writeFileAtomicPreservingMode(file, result.lines.join(profileEol(text)));
          changed = true;
        }
      }
      if (!changed) {
        throw new Error(
          '当前平台没有可自动清理的托管 PATH 条目（仅支持清理 crw2 托管配置块）；请手动从 shell 配置中移除该 PATH 条目后重试',
        );
      }
    },
    removeEnvVar(name) {
      return removeManagedEnvVars(homeDir, new Set([name]));
    },
  };
}

function defaultOpenBrowser(url: string): void {
  let command: string;
  let args: string[];
  if (process.platform === 'win32') {
    command = 'cmd';
    args = ['/c', 'start', '', url];
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = [url];
  } else {
    command = 'xdg-open';
    args = [url];
  }
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // Opening the browser is best-effort; the URL is always printed.
  }
}

async function readAllStdin(maxBytes?: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buffer.length;
    if (maxBytes !== undefined && total > maxBytes) {
      throw new CliError(`标准输入过大（超过 ${maxBytes} 字节上限）`, 2);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readLineFromProcess(prompt: string): Promise<string | null> {
  const readline = await import('node:readline/promises');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    process.stdout.write(prompt);
    const answer = await rl.question('');
    return answer;
  } catch {
    return null;
  } finally {
    rl.close();
  }
}

export function createCliIo(overrides: CliIoOverrides = {}): CliIo {
  const env = overrides.env ?? process.env;
  const cwd = overrides.cwd ?? process.cwd();
  const homeDir = overrides.homeDir ?? os.homedir();
  const platform = overrides.platform ?? process.platform;
  return {
    writeOut: overrides.writeOut ?? ((text) => process.stdout.write(text)),
    writeErr: overrides.writeErr ?? ((text) => process.stderr.write(text)),
    readStdin: overrides.readStdin ?? readAllStdin,
    readLine: overrides.readLine ?? readLineFromProcess,
    interactive: overrides.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
    env,
    cwd,
    homeDir,
    platform,
    openBrowser: overrides.openBrowser ?? defaultOpenBrowser,
    userEnv: overrides.userEnv ?? createOsUserEnv(env, homeDir, platform),
    now: overrides.now ?? (() => new Date()),
  };
}

export interface MemoryIoState {
  stdout: string;
  stderr: string;
  readonly prompts: string[];
  readonly removedEnvVars: string[];
  readonly removedPathEntries: string[];
  readonly openedUrls: string[];
  readonly readLineAnswers: string[];
}

export interface MemoryIoOptions extends CliIoOverrides {
  readonly stdinText?: string;
  readonly readLineAnswers?: string[];
  readonly pathEntries?: string[];
}

/** Deterministic in-memory IO for CLI tests (no TTY, no OS side effects). */
export function createMemoryIo(options: MemoryIoOptions = {}): { io: CliIo; state: MemoryIoState } {
  const state: MemoryIoState = {
    stdout: '',
    stderr: '',
    prompts: [],
    removedEnvVars: [],
    removedPathEntries: [],
    openedUrls: [],
    readLineAnswers: [...(options.readLineAnswers ?? [])],
  };
  const pathEntries = [...(options.pathEntries ?? [])];
  const userEnv: UserEnvAdapter = options.userEnv ?? {
    readPathEntries: () => [...pathEntries],
    removePathEntries(entries) {
      for (const entry of entries) {
        state.removedPathEntries.push(entry);
        const index = pathEntries.indexOf(entry);
        if (index >= 0) pathEntries.splice(index, 1);
      }
    },
    removeEnvVar(name) {
      state.removedEnvVars.push(name);
      return true;
    },
  };
  const io: CliIo = {
    writeOut:
      options.writeOut ??
      ((text) => {
        state.stdout += text;
      }),
    writeErr:
      options.writeErr ??
      ((text) => {
        state.stderr += text;
      }),
    readStdin:
      options.readStdin ??
      (async (maxBytes?: number) => {
        const text = options.stdinText ?? '';
        if (maxBytes !== undefined && Buffer.byteLength(text, 'utf8') > maxBytes) {
          throw new CliError(`标准输入过大（超过 ${maxBytes} 字节上限）`, 2);
        }
        return text;
      }),
    readLine:
      options.readLine ??
      (async (prompt) => {
        state.prompts.push(prompt);
        if (state.readLineAnswers.length === 0) return null;
        return state.readLineAnswers.shift()!;
      }),
    interactive: options.interactive ?? true,
    env: options.env ?? {},
    cwd: options.cwd ?? process.cwd(),
    homeDir: options.homeDir ?? os.homedir(),
    platform: options.platform ?? process.platform,
    openBrowser:
      options.openBrowser ??
      ((url) => {
        state.openedUrls.push(url);
      }),
    userEnv,
    now: options.now ?? (() => new Date()),
  };
  return { io, state };
}
