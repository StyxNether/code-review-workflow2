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
  accept?: (candidate: string) => boolean,
): string | undefined {
  const pathValue = env.PATH ?? env.Path ?? env.path ?? '';
  const separator = platform === 'win32' ? ';' : ':';
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  const dirs = pathValue.split(separator).filter((dir) => dir.trim() !== '');
  for (const dir of dirs) {
    const cleaned = dir.trim().replace(/^"+|"+$/g, '');
    if (cleaned === '') {
      continue;
    }
    const candidate = join(cleaned, executable);
    if (exists(candidate) && (accept === undefined || accept(candidate))) {
      return candidate;
    }
  }
  return undefined;
}

/** WSL / Windows Store bash aliases are not Git Bash and fail `-lc` calls. */
function isWslBash(candidate: string): boolean {
  const normalized = candidate.replace(/\//g, '\\').toLowerCase();
  return (
    /(?:^|\\)windows\\system32\\bash\.exe$/.test(normalized) ||
    /(?:^|\\)windowsapps\\bash\.exe$/.test(normalized)
  );
}

/**
 * Derives Git Bash candidates from a `git.exe` location: `<root>\cmd\git.exe`
 * and `<root>\bin\git.exe` map to `<root>\bin\bash.exe` / `<root>\usr\bin\bash.exe`;
 * `mingw64`/`mingw32`/`usr` prefixes walk up to the Git install root.
 */
function gitBashCandidatesFromGitPath(gitPath: string): string[] {
  if (!path.win32.isAbsolute(gitPath)) {
    return [];
  }
  const installParent = path.win32.dirname(path.win32.dirname(gitPath));
  const roots = [installParent];
  const parentName = path.win32.basename(installParent).toLowerCase();
  if (parentName === 'mingw64' || parentName === 'mingw32' || parentName === 'usr') {
    roots.push(path.win32.dirname(installParent));
  }
  const candidates: string[] = [];
  for (const root of roots) {
    candidates.push(path.win32.join(root, 'bin', 'bash.exe'));
    candidates.push(path.win32.join(root, 'usr', 'bin', 'bash.exe'));
  }
  return candidates;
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
 * Detects the command shell (Design §6.6): Windows prefers Git Bash, derived
 * from PATH `git.exe` or common install paths (never the WSL/Store bash
 * aliases), then pwsh/powershell, then cmd.exe; POSIX uses `$SHELL`, bash,
 * then sh.
 */
export function detectShell(options: DetectShellOptions = {}): ShellInfo {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? {};
  const exists = options.exists ?? existsSync;

  if (platform === 'win32') {
    const gitExe = findInPath(env, 'git.exe', platform, exists);
    const pathBash = findInPath(env, 'bash.exe', platform, exists, (candidate) => !isWslBash(candidate));
    const bashCandidates = [
      env.CRA2_GIT_BASH,
      ...(gitExe === undefined ? [] : gitBashCandidatesFromGitPath(gitExe)),
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\usr\\bin\\bash.exe',
      pathBash,
    ];
    for (const candidate of bashCandidates) {
      if (candidate !== undefined && candidate !== '' && exists(candidate)) {
        if (candidate !== env.CRA2_GIT_BASH && isWslBash(candidate)) {
          continue;
        }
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
