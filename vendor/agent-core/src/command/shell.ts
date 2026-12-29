import { existsSync } from 'node:fs';
import path from 'node:path';

export type ShellKind = 'bash' | 'pwsh' | 'powershell' | 'cmd' | 'sh';

export interface ShellInfo {
  kind: ShellKind;
  /** Absolute path to the shell executable. */
  path: string;
  /** Human-readable label recorded in command results. */
  label: string;
  /** Builds the non-interactive argument vector for a command string. */
  args(command: string): string[];
}

export interface DetectShellOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  exists?: (target: string) => boolean;
}

function findInPath(
  env: Record<string, string | undefined>,
  executable: string,
  platform: NodeJS.Platform,
  exists: (target: string) => boolean,
): string | undefined {
  const pathValue = env.PATH ?? env.Path ?? env.path ?? '';
  const separator = platform === 'win32' ? ';' : ':';
  const dirs = pathValue.split(separator).filter((dir) => dir.trim() !== '');
  for (const dir of dirs) {
    const cleaned = dir.trim().replace(/^"+|"+$/g, '');
    if (cleaned === '') {
      continue;
    }
    const candidate = path.join(cleaned, executable);
    if (exists(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function makeShell(kind: ShellKind, shellPath: string, label: string): ShellInfo {
  return {
    kind,
    path: shellPath,
    label,
    args(command: string): string[] {
      switch (kind) {
        case 'bash':
          return ['-lc', command];
        case 'pwsh':
        case 'powershell':
          return ['-NoProfile', '-NonInteractive', '-Command', command];
        case 'cmd':
          return ['/d', '/s', '/c', command];
        case 'sh':
          return ['-c', command];
      }
    },
  };
}

/**
 * Detects the command shell (Design §6.6): Windows prefers Git Bash, then
 * pwsh/powershell, then cmd.exe; POSIX uses `$SHELL`, bash, then sh.
 */
export function detectShell(options: DetectShellOptions = {}): ShellInfo {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? {};
  const exists = options.exists ?? existsSync;

  if (platform === 'win32') {
    const bashCandidates = [
      env.CRA2_GIT_BASH,
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\usr\\bin\\bash.exe',
      findInPath(env, 'bash.exe', platform, exists),
    ];
    for (const candidate of bashCandidates) {
      if (candidate !== undefined && candidate !== '' && exists(candidate)) {
        return makeShell('bash', candidate, 'Git Bash');
      }
    }
    const pwshCandidates = [
      findInPath(env, 'pwsh.exe', platform, exists),
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    ];
    for (const candidate of pwshCandidates) {
      if (candidate !== undefined && candidate !== '' && exists(candidate)) {
        return makeShell('pwsh', candidate, 'pwsh');
      }
    }
    const powershellCandidates = [
      findInPath(env, 'powershell.exe', platform, exists),
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ];
    for (const candidate of powershellCandidates) {
      if (candidate !== undefined && candidate !== '' && exists(candidate)) {
        return makeShell('powershell', candidate, 'Windows PowerShell');
      }
    }
    const cmdPath = env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe';
    return makeShell('cmd', cmdPath, 'cmd.exe');
  }

  const shellEnv = env.SHELL;
  if (shellEnv !== undefined && shellEnv.trim() !== '' && exists(shellEnv)) {
    const base = path.posix.basename(shellEnv);
    if (base === 'bash' || base === 'zsh') {
      return makeShell('bash', shellEnv, base);
    }
    if (base === 'sh' || base === 'dash' || base === 'ash') {
      return makeShell('sh', shellEnv, base);
    }
    return makeShell('sh', shellEnv, base);
  }
  for (const candidate of ['/bin/bash', '/usr/bin/bash']) {
    if (exists(candidate)) {
      return makeShell('bash', candidate, 'bash');
    }
  }
  return makeShell('sh', '/bin/sh', 'sh');
}
