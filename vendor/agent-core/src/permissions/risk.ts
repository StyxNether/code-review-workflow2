import path from 'node:path';
import type { RiskLevel } from '@cra2/protocol';
import { isCredentialPath } from '../workspace/credentials.js';
import { isDriveRelative, isTildePath } from '../workspace/path-utils.js';
import type { Workspace } from '../workspace/workspace.js';

export interface CommandRisk {
  level: RiskLevel;
  reasons: string[];
  /** True when the command touches a credential-class path. */
  credential: boolean;
  /** True when the command touches a path outside the workspace. */
  outsideWorkspace: boolean;
}

export interface ClassifyCommandOptions {
  /** Working directory used to resolve relative path arguments. */
  cwd?: string;
  workspace?: Workspace;
  dataDir?: string;
}

interface Redirect {
  op: string;
  target: string;
}

interface Segment {
  tokens: string[];
  redirects: Redirect[];
}

interface TokenizeResult {
  segments: Segment[];
  unparseable?: string;
}

const FORBIDDEN_COMMANDS = new Set([
  'sudo',
  'runas',
  'su',
  'doas',
  'format',
  'mkfs',
  'diskpart',
  'fdisk',
  'parted',
  'shutdown',
  'reboot',
  'poweroff',
  'halt',
  'bcdedit',
  'vssadmin',
]);

const NETWORK_COMMANDS = new Set([
  'curl',
  'wget',
  'invoke-webrequest',
  'iwr',
  'invoke-restmethod',
  'irm',
  'fetch',
  'nc',
  'ncat',
  'netcat',
]);

const SYSTEM_PATH_PREFIXES = [
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/dev',
  '/boot',
  '/sys',
  '/proc',
  '/var',
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  'c:\\programdata',
];

const LOW_READONLY_COMMANDS = new Set([
  'ls',
  'dir',
  'pwd',
  'echo',
  'cat',
  'head',
  'tail',
  'wc',
  'grep',
  'rg',
  'which',
  'where',
  'type',
  'whoami',
  'date',
  'uname',
  'hostname',
  'env',
  'printenv',
  'true',
  'false',
  'test',
  '[',
  'stat',
  'file',
  'du',
  'df',
  'sort',
  'uniq',
  'cut',
  'tr',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'diff',
  'cmp',
  'tree',
]);

const MEDIUM_COMMANDS = new Set([
  'mkdir',
  'cp',
  'mv',
  'touch',
  'tee',
  'pytest',
  'tsc',
  'ruff',
  'eslint',
  'vitest',
  'jest',
  'mocha',
  'make',
  'cmake',
  'ninja',
  'gradle',
  'mvn',
  'dotnet',
  'cargo',
  'go',
  'tsx',
  'ts-node',
  'sed',
  'awk',
]);

const HIGH_COMMANDS = new Set([
  'chmod',
  'chown',
  'chgrp',
  'icacls',
  'takeown',
  'kill',
  'pkill',
  'taskkill',
  'npx',
  'pnpx',
  'bunx',
]);

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'pip', 'pip3', 'apt', 'apt-get', 'brew', 'gem', 'composer']);

const INTERPRETERS = new Set(['node', 'python', 'python3', 'py', 'ruby', 'perl', 'php', 'deno', 'bun']);

const SHELL_WRAPPERS = new Set(['bash', 'sh', 'zsh', 'pwsh', 'powershell', 'cmd', 'eval']);

function normalizePathToken(token: string): string | undefined {
  let candidate = token;
  if (candidate.startsWith('-')) {
    const eq = candidate.indexOf('=');
    if (eq === -1) {
      return undefined;
    }
    candidate = candidate.slice(eq + 1);
  }
  if (candidate.startsWith('@')) {
    candidate = candidate.slice(1);
  }
  if (candidate.startsWith('file=')) {
    candidate = candidate.slice(5);
  }
  return candidate === '' ? undefined : candidate;
}

function tokenizeCommand(command: string): TokenizeResult {
  const segments: Segment[] = [];
  let tokens: string[] = [];
  let redirects: Redirect[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let pendingRedirect: string | undefined;
  let unparseable: string | undefined;

  const flushToken = (): void => {
    if (current === '') {
      return;
    }
    if (pendingRedirect !== undefined) {
      redirects.push({ op: pendingRedirect, target: current });
      pendingRedirect = undefined;
    } else {
      tokens.push(current);
    }
    current = '';
  };
  const endSegment = (): void => {
    flushToken();
    if (pendingRedirect !== undefined) {
      pendingRedirect = undefined;
    }
    if (tokens.length > 0 || redirects.length > 0) {
      segments.push({ tokens, redirects });
    }
    tokens = [];
    redirects = [];
  };

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? '';
    const next = command[index + 1] ?? '';
    if (quote === "'") {
      if (char === "'") {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = null;
      } else if (char === '\\' && next !== '') {
        current += next;
        index += 1;
      } else if (char === '`' || (char === '$' && next === '(')) {
        unparseable = '命令替换（$() 或反引号）';
      } else {
        current += char;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '`' || (char === '$' && next === '(')) {
      unparseable = '命令替换（$() 或反引号）';
      continue;
    }
    if (char === '\\' && next !== '') {
      // Preserve Windows path separators (e.g. `C:\Users\...`) while still
      // honoring shell escapes for whitespace/quotes/operators.
      if (/[\s'"\\;|&<>]/.test(next)) {
        current += next;
        index += 1;
      } else {
        current += char;
      }
      continue;
    }
    if (char === ' ' || char === '\t' || char === '\r') {
      flushToken();
      continue;
    }
    if (char === '\n' || char === ';') {
      endSegment();
      continue;
    }
    if (char === '&' && next === '&') {
      endSegment();
      index += 1;
      continue;
    }
    if (char === '|' && next === '|') {
      endSegment();
      index += 1;
      continue;
    }
    if (char === '|' || char === '&') {
      endSegment();
      continue;
    }
    if (char === '>' || char === '<') {
      let op = char;
      if (next === '>') {
        op += '>';
        index += 1;
      }
      // Handle fd-prefixed redirects like `2>` / `2>>`.
      if (current !== '' && /^\d+$/.test(current)) {
        op = `${current}${op}`;
        current = '';
      } else {
        flushToken();
      }
      // Ignore fd duplication like `2>&1`.
      if (command[index + 1] === '&' && /\d/.test(command[index + 2] ?? '')) {
        index += 2;
        continue;
      }
      pendingRedirect = op;
      continue;
    }
    current += char;
  }
  if (quote !== null) {
    unparseable = '引号未闭合';
  }
  endSegment();
  return { segments, ...(unparseable !== undefined ? { unparseable } : {}) };
}

function isUrlLike(token: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(token) || /^git@[^:]+:/.test(token);
}

function isSystemPath(target: string): boolean {
  const normalized = target.replace(/\\/g, '/').toLowerCase();
  return SYSTEM_PATH_PREFIXES.some((prefix) => {
    const p = prefix.replace(/\\/g, '/');
    return normalized === p || normalized.startsWith(`${p}/`);
  });
}

function isRootOrHomeTarget(target: string): boolean {
  const trimmed = target.trim();
  if (trimmed === '/' || trimmed === '/*' || trimmed === '~' || trimmed === '~/' || trimmed === '~\\') {
    return true;
  }
  if (/^[A-Za-z]:[\\/]?\*?$/.test(trimmed)) {
    return true;
  }
  if (trimmed === '$HOME' || trimmed === '%USERPROFILE%' || trimmed === '${HOME}') {
    return true;
  }
  return false;
}

function hasFlag(args: readonly string[], flags: readonly string[]): boolean {
  return args.some((arg) => flags.includes(arg.toLowerCase()));
}

function isRecursiveRm(args: readonly string[]): boolean {
  return args.some((arg) => {
    const lower = arg.toLowerCase();
    if (lower === '--recursive') {
      return true;
    }
    return /^-[a-z]*r[a-z]*$/i.test(arg) && !lower.startsWith('--');
  });
}

interface SegmentAnalysis {
  level: RiskLevel;
  reasons: string[];
  touchesCredential: boolean;
  touchesOutside: boolean;
  hasNetwork: boolean;
}

const LEVEL_ORDER: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2, forbidden: 3 };

function maxLevel(a: RiskLevel, b: RiskLevel): RiskLevel {
  return LEVEL_ORDER[a] >= LEVEL_ORDER[b] ? a : b;
}

function analyzeSegment(
  segment: Segment,
  options: ClassifyCommandOptions,
): SegmentAnalysis {
  const reasons: string[] = [];
  let level: RiskLevel = 'low';
  let touchesCredential = false;
  let touchesOutside = false;
  let hasNetwork = false;
  const bump = (next: RiskLevel, reason: string): void => {
    level = maxLevel(level, next);
    if (!reasons.includes(reason)) {
      reasons.push(reason);
    }
  };

  const tokens = segment.tokens;
  if (tokens.length === 0) {
    // Redirect-only segment: still inspect targets.
    for (const redirect of segment.redirects) {
      inspectPath(redirect.target, 'redirect');
      if (redirect.op.includes('>')) {
        const candidate = normalizePathToken(redirect.target);
        if (candidate !== undefined && !isUrlLike(candidate)) {
          const info = resolveTarget(candidate);
          if (!info.outside && !info.denied && !info.credential) {
            bump('medium', '工作区文件重定向写入');
          }
        }
      }
    }
    return { level, reasons, touchesCredential, touchesOutside, hasNetwork };
  }
  const rawCommand = tokens[0] ?? '';
  const commandName = rawCommand.replace(/^.*[\\/]/, '').replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
  const args = tokens.slice(1);
  const lowerArgs = args.map((arg) => arg.toLowerCase());
  const workspace = options.workspace;

  function resolveTarget(target: string): { outside: boolean; denied: boolean; credential: boolean } {
    if (workspace === undefined) {
      const credential = isCredentialPath(target);
      return { outside: false, denied: false, credential };
    }
    // Home/tilde, env-home and Windows drive-relative paths are never inside
    // the workspace and must not be resolved relative to cwd/root.
    if (
      isTildePath(target) ||
      /\$HOME|\$\{HOME\}|%USERPROFILE%/i.test(target) ||
      (workspace.platform === 'win32' && isDriveRelative(target))
    ) {
      return {
        outside: true,
        denied: /(^|[\\/])\.(cra2|crw2|cra)([\\/]|$)/i.test(target),
        credential: isCredentialPath(target),
      };
    }
    try {
      const base = options.cwd ?? workspace.root;
      const absoluteTarget = path.isAbsolute(target) ? target : path.resolve(base, target);
      const resolved = workspace.resolve(absoluteTarget);
      return {
        outside: !resolved.insideWorkspace,
        denied: resolved.denied,
        credential: resolved.credential,
      };
    } catch {
      return { outside: false, denied: false, credential: isCredentialPath(target) };
    }
  }

  function inspectPath(target: string, context: 'arg' | 'redirect'): void {
    const candidate = normalizePathToken(target);
    if (candidate === undefined || isUrlLike(candidate)) {
      return;
    }
    const info = resolveTarget(candidate);
    if (info.denied) {
      bump('forbidden', '访问数据目录');
    }
    if (info.credential) {
      touchesCredential = true;
      bump('high', '访问凭证类路径');
    }
    if (info.outside) {
      touchesOutside = true;
      bump('high', '工作区外路径');
    }
    if (context === 'redirect' && isSystemPath(candidate)) {
      bump('high', '重定向到系统路径');
    }
  }

  for (const redirect of segment.redirects) {
    inspectPath(redirect.target, 'redirect');
    if (redirect.op.includes('>')) {
      const candidate = normalizePathToken(redirect.target);
      if (candidate !== undefined && !isUrlLike(candidate)) {
        const info = resolveTarget(candidate);
        if (!info.outside && !info.denied && !info.credential) {
          bump('medium', '工作区文件重定向写入');
        }
      }
    }
  }

  // Version/help flags are low risk only at the command's own top level:
  // `python script.py --version` still executes repository code.
  const topLevelHelp =
    args.length === 1 && ['--help', '--version', '-v', 'help'].includes(lowerArgs[0] ?? '');
  const nonExecHelp =
    !INTERPRETERS.has(commandName) &&
    !SHELL_WRAPPERS.has(commandName) &&
    (lowerArgs.includes('--help') || lowerArgs.includes('--version'));
  const helpOrVersion = topLevelHelp || nonExecHelp;

  if (FORBIDDEN_COMMANDS.has(commandName)) {
    bump('forbidden', `禁止的命令：${commandName}`);
    return { level, reasons, touchesCredential, touchesOutside, hasNetwork };
  }

  if (commandName === 'dd' && args.some((arg) => /^of=\/dev\//i.test(arg))) {
    bump('forbidden', '直接写设备');
  }

  if (commandName === 'rm' || commandName === 'rmdir' || commandName === 'del' || commandName === 'erase') {
    const recursive =
      commandName === 'rm'
        ? isRecursiveRm(args)
        : commandName === 'rmdir'
          ? hasFlag(args, ['/s'])
          : hasFlag(args, ['/s']);
    const targets = args.filter((arg) => !arg.startsWith('-') && !/^\/[a-z]$/i.test(arg));
    for (const target of targets) {
      inspectPath(target, 'arg');
      if (recursive && isRootOrHomeTarget(target)) {
        bump('forbidden', '删除根目录/用户主目录');
      }
      if (recursive && target === '*' && workspace !== undefined) {
        const cwdResolved = workspace.resolve(options.cwd ?? '.');
        if (cwdResolved.insideWorkspace && cwdResolved.relativePath === '') {
          bump('forbidden', '删除工作区根目录内容');
        }
      }
      if (workspace !== undefined) {
        try {
          const resolved = workspace.resolve(target);
          if (recursive && resolved.insideWorkspace && resolved.relativePath === '') {
            bump('forbidden', '删除工作区根目录');
          }
          if (recursive && resolved.denied) {
            bump('forbidden', '删除数据目录');
          }
        } catch {
          // Unresolvable targets fall through to generic checks.
        }
      }
    }
    if (recursive) {
      bump('high', '递归删除');
    } else if (commandName === 'rm' || commandName === 'del' || commandName === 'erase') {
      bump('medium', '删除文件');
    }
  }

  if (commandName === 'remove-item') {
    const recursive = hasFlag(args, ['-recurse', '-r']);
    const targets = args.filter((arg) => !arg.startsWith('-'));
    for (const target of targets) {
      inspectPath(target, 'arg');
      if (recursive && isRootOrHomeTarget(target)) {
        bump('forbidden', '删除根目录/用户主目录');
      }
    }
    if (recursive) {
      bump('high', '递归删除');
    } else {
      bump('medium', '删除文件');
    }
  }

  if (commandName === 'git') {
    const sub = lowerArgs[0] ?? '';
    if (sub === 'reset' && hasFlag(args, ['--hard'])) {
      bump('high', 'git reset --hard');
    } else if (sub === 'push') {
      bump('high', 'git push');
    } else if (sub === 'clean' && args.some((arg) => /^-[a-z]*f/i.test(arg))) {
      bump('high', 'git clean 强制清理');
    } else if (sub === 'clone' || sub === 'fetch' || sub === 'pull') {
      hasNetwork = true;
      bump('high', '网络下载');
    } else if (sub === 'status' || sub === 'log' || sub === 'diff' || sub === 'show' || sub === 'blame' || sub === 'describe' || sub === 'rev-parse' || sub === 'ls-files' || sub === 'shortlog') {
      bump('low', '只读命令');
    } else if (sub === 'branch') {
      if (lowerArgs.includes('-d') || lowerArgs.includes('-m') || lowerArgs.includes('--delete')) {
        bump('medium', 'git 分支修改');
      } else {
        bump('low', '只读命令');
      }
    } else if (sub === 'remote') {
      if (lowerArgs.includes('add') || lowerArgs.includes('remove') || lowerArgs.includes('set-url')) {
        bump('medium', 'git 远程配置修改');
      } else {
        bump('low', '只读命令');
      }
    } else if (sub === 'add' || sub === 'commit' || sub === 'checkout' || sub === 'switch' || sub === 'merge' || sub === 'rebase' || sub === 'stash' || sub === 'restore' || sub === 'tag') {
      bump('medium', 'git 工作区修改');
    } else if (sub === 'config') {
      if (args.some((arg) => /^--(get|list)$/.test(arg) || arg === '-l')) {
        bump('low', '只读命令');
      } else {
        bump('medium', 'git 配置修改');
      }
    } else {
      bump('medium', 'git 命令');
    }
    // Inspect path-like args for git commands (skip commit message values).
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index] ?? '';
      if (arg === '-m' || arg === '--message' || arg === '-c') {
        index += 1;
        continue;
      }
      if (!arg.startsWith('-')) {
        inspectPath(arg, 'arg');
      }
    }
  } else if (NETWORK_COMMANDS.has(commandName)) {
    hasNetwork = true;
    bump('high', '网络下载');
    for (const arg of args) {
      inspectPath(arg, 'arg');
    }
  } else if (PACKAGE_MANAGERS.has(commandName)) {
    const sub = lowerArgs[0] ?? '';
    if (sub === 'add' || sub === 'install' || sub === 'i' || sub === 'require') {
      const nonFlagArgs = args.slice(1).filter((arg) => !arg.startsWith('-'));
      if (sub === 'install' && nonFlagArgs.length === 0) {
        bump('medium', '安装依赖（本地/缓存）');
      } else if (sub === 'i' && nonFlagArgs.length === 0) {
        bump('medium', '安装依赖（本地/缓存）');
      } else {
        hasNetwork = true;
        bump('high', '包管理器远程获取');
      }
    } else if (sub === 'ci') {
      bump('medium', '安装依赖（本地/缓存）');
    } else if (sub === 'test' || sub === 'run' || sub === 'build' || sub === 'lint' || sub === 'exec' || sub === 'start') {
      bump('medium', '执行项目脚本');
    } else if (sub === 'publish') {
      hasNetwork = true;
      bump('high', '发布包（网络）');
    } else if (sub === '--version' || sub === '-v' || sub === '--help' || sub === '-h') {
      bump('low', '版本/帮助命令');
    } else {
      bump('medium', '包管理器命令');
    }
  } else if (INTERPRETERS.has(commandName)) {
    const nonFlag = args.find((arg) => !arg.startsWith('-'));
    if (nonFlag === undefined) {
      if (helpOrVersion) {
        bump('low', '版本/帮助命令');
      } else {
        bump('medium', '执行解释器');
      }
    } else if (nonFlag === '-m' || lowerArgs.includes('-m')) {
      bump('medium', '执行项目脚本');
    } else if (nonFlag === '-c' || nonFlag === '-e') {
      bump('medium', '执行内联代码');
    } else {
      bump('medium', '执行仓库代码');
      inspectPath(nonFlag, 'arg');
    }
  } else if (HIGH_COMMANDS.has(commandName)) {
    bump('high', `高风险命令：${commandName}`);
  } else if (MEDIUM_COMMANDS.has(commandName)) {
    if (commandName === 'sed' && !args.some((arg) => arg === '-i' || arg.startsWith('-i'))) {
      bump('low', '只读命令');
    } else {
      bump('medium', '构建/测试/文件修改命令');
    }
    for (const arg of args) {
      if (!arg.startsWith('-')) {
        inspectPath(arg, 'arg');
      }
    }
  } else if (LOW_READONLY_COMMANDS.has(commandName)) {
    bump('low', '只读命令');
    for (const arg of args) {
      if (!arg.startsWith('-')) {
        inspectPath(arg, 'arg');
      }
    }
  } else if (commandName === 'find') {
    if (hasFlag(args, ['-delete']) || args.some((arg) => arg === '-exec' || arg === '-execdir')) {
      bump('high', 'find 删除/执行');
    } else {
      bump('low', '只读命令');
    }
    for (const arg of args) {
      if (!arg.startsWith('-')) {
        inspectPath(arg, 'arg');
      }
    }
  } else if (helpOrVersion) {
    bump('low', '版本/帮助命令');
  } else {
    bump('high', '未知命令（默认按高风险处理）');
    for (const arg of args) {
      if (!arg.startsWith('-')) {
        inspectPath(arg, 'arg');
      }
    }
  }

  const pathRiskReasons = new Set([
    '工作区外路径',
    '访问凭证类路径',
    '访问数据目录',
    '重定向到系统路径',
    '访问凭证类路径并外发',
    '工作区文件重定向写入',
  ]);
  if (
    helpOrVersion &&
    (level as RiskLevel) !== 'forbidden' &&
    !reasons.some((reason) => pathRiskReasons.has(reason))
  ) {
    // `--help`/`--version` never mutate state, but path risks are preserved.
    level = 'low';
    reasons.length = 0;
    reasons.push('版本/帮助命令');
  }

  if (hasNetwork && touchesCredential) {
    bump('forbidden', '访问凭证类路径并外发');
  }
  if (reasons.length === 0) {
    reasons.push('只读命令');
  }
  return { level, reasons, touchesCredential, touchesOutside, hasNetwork };
}

/**
 * Conservative command risk classifier (Design §7.3). Splits compound commands
 * on shell operators, resolves path targets against the workspace and treats
 * unparseable constructs as high risk.
 */
export function classifyCommand(command: string, options: ClassifyCommandOptions = {}): CommandRisk {
  const trimmed = command.trim();
  if (trimmed === '') {
    return { level: 'high', reasons: ['空命令'], credential: false, outsideWorkspace: false };
  }
  const tokenized = tokenizeCommand(trimmed);
  if (tokenized.unparseable !== undefined) {
    return {
      level: 'high',
      reasons: [`无法可靠解析的复合命令：${tokenized.unparseable}`],
      credential: false,
      outsideWorkspace: false,
    };
  }
  if (tokenized.segments.length === 0) {
    return { level: 'high', reasons: ['无法解析命令'], credential: false, outsideWorkspace: false };
  }
  let level: RiskLevel = 'low';
  const reasons: string[] = [];
  let touchesCredential = false;
  let touchesOutside = false;
  let hasNetwork = false;
  for (const segment of tokenized.segments) {
    const analysis = analyzeSegment(segment, options);
    level = maxLevel(level, analysis.level);
    for (const reason of analysis.reasons) {
      if (!reasons.includes(reason)) {
        reasons.push(reason);
      }
    }
    touchesCredential = touchesCredential || analysis.touchesCredential;
    touchesOutside = touchesOutside || analysis.touchesOutside;
    hasNetwork = hasNetwork || analysis.hasNetwork;
  }
  if (hasNetwork && touchesCredential) {
    level = 'forbidden';
    if (!reasons.includes('访问凭证类路径并外发')) {
      reasons.push('访问凭证类路径并外发');
    }
  }
  if (reasons.length === 0) {
    reasons.push('只读命令');
  }
  return {
    level,
    reasons,
    credential: touchesCredential,
    outsideWorkspace: touchesOutside,
  };
}

/** Normalizes whitespace in a command string for rule matching. */
export function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ');
}

/** Derives a conservative prefix pattern for "allow for session" approvals. */
export function deriveCommandPattern(command: string): string {
  const normalized = normalizeCommand(command);
  // Compound commands never get a wildcard prefix; only the exact normalized
  // command string may be reused for the session.
  if (/[;&|`\n]|\$\(/.test(normalized)) {
    return normalized;
  }
  const tokens = normalized.split(' ');
  const first = tokens[0] ?? '';
  const second = tokens[1];
  if (second !== undefined && !second.startsWith('-')) {
    return `${first} ${second}*`;
  }
  return `${first}*`;
}
