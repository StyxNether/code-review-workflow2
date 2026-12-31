import fs from 'node:fs';
import path from 'node:path';
import { flagSet, parseArgs, type FlagSpec } from '../args.js';
import { CliError, CliUsageError, formatErrorMessage } from '../errors.js';
import type { CliRuntime } from '../runtime.js';
import { sanitizeCliText } from './shared.js';

export const UNINSTALL_HELP = `用法：crw2 uninstall

分级确认卸载（仅交互式终端；不提供 --yes，确认前零删除）：
  1. 程序/垫片文件（仅检测到的 crw2 垫片）
  2. PATH 条目（指向本程序数据目录/垫片的托管条目）
  3. env-vars.json 登记的 CRW2_* 环境变量
  4. 数据目录（CRW2_HOME 或 ~/.crw2）

数据目录护栏（任何删除前校验，违规直接退出码 2）：
  拒绝文件系统根、Git 仓库、用户主目录、当前目录及其内部与上级、符号链接/联接点、
  以及任何工作区目录（数据目录与工作区互相包含均拒绝）；永不触碰工作区。
不复制/不导入旧目录；旧 ~/.crw 仅由 crw2 config import 只读导入配置。

退出码：0 清理完成或用户取消（未删除任何确认前内容）；2 存在未完成清理/护栏拒绝/参数错误。`;

const UNINSTALL_FLAGS: readonly FlagSpec[] = [
  { name: 'help', alias: 'h' },
];

function normalizeForCompare(target: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(target);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** True when `target` equals or lies inside `base`. */
function isSameOrInside(base: string, target: string, platform: NodeJS.Platform): boolean {
  const relative = path.relative(
    normalizeForCompare(base, platform),
    normalizeForCompare(target, platform),
  );
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Reads registered workspace paths. Returns `undefined` when workspaces.json
 * exists but cannot be parsed: uninstall prefers failing closed over deleting
 * a data directory that might overlap a workspace.
 */
function readWorkspacePaths(appHome: string): string[] | undefined {
  const file = path.join(appHome, 'workspaces.json');
  if (!fs.existsSync(file)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!Array.isArray(raw)) return undefined;
    const paths: string[] = [];
    for (const item of raw) {
      if (
        item === null ||
        typeof item !== 'object' ||
        typeof (item as { path?: unknown }).path !== 'string'
      ) {
        return undefined;
      }
      paths.push((item as { path: string }).path);
    }
    return paths;
  } catch {
    return undefined;
  }
}

function hasGitInAncestors(target: string): boolean {
  let current = path.resolve(target);
  for (let depth = 0; depth < 64; depth += 1) {
    if (fs.existsSync(path.join(current, '.git'))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  return false;
}

function resolveSafeDataDir(runtime: CliRuntime): string {
  const io = runtime.io;
  const lexical = path.resolve(runtime.appHome);
  if (path.parse(lexical).root === lexical) {
    throw new CliError(`拒绝操作：数据目录解析为文件系统根目录（${lexical}），不会执行卸载。`, 2);
  }
  let real = lexical;
  if (fs.existsSync(lexical)) {
    try {
      real = fs.realpathSync.native(lexical);
    } catch (error) {
      throw new CliError(
        `拒绝操作：无法解析数据目录真实路径（${lexical}）：${formatErrorMessage(error)}`,
        2,
      );
    }
  }
  if (normalizeForCompare(lexical, io.platform) !== normalizeForCompare(real, io.platform)) {
    throw new CliError(
      `拒绝操作：数据目录是符号链接/联接点（${lexical} -> ${real}）；为避免误删目标目录，请直接指定真实数据目录后重试。`,
      2,
    );
  }
  const target = real;
  if (isSameOrInside(target, io.cwd, io.platform)) {
    throw new CliError(
      `拒绝操作：数据目录（${target}）等于或包含当前工作目录（${io.cwd}）；不会删除工作区/仓库目录。`,
      2,
    );
  }
  if (isSameOrInside(io.cwd, target, io.platform)) {
    throw new CliError(
      `拒绝操作：数据目录（${target}）位于当前工作目录（${io.cwd}）内；删除会波及工作区目录，已拒绝卸载。`,
      2,
    );
  }
  if (isSameOrInside(target, io.homeDir, io.platform)) {
    throw new CliError(
      `拒绝操作：数据目录（${target}）等于或包含用户主目录（${io.homeDir}）；不会删除主目录。`,
      2,
    );
  }
  if (hasGitInAncestors(target)) {
    throw new CliError(
      `拒绝操作：数据目录（${target}）位于 Git 仓库内或是 Git 仓库根目录；不会删除仓库目录。`,
      2,
    );
  }
  const workspacePaths = readWorkspacePaths(lexical);
  if (workspacePaths === undefined) {
    throw new CliError(
      '拒绝操作：workspaces.json 无法解析，无法确认数据目录是否与工作区重叠；已拒绝卸载。',
      2,
    );
  }
  for (const workspaceRaw of workspacePaths) {
    const workspace = path.resolve(workspaceRaw);
    const workspaceReal = fs.existsSync(workspace)
      ? (() => {
          try {
            return fs.realpathSync.native(workspace);
          } catch {
            return workspace;
          }
        })()
      : workspace;
    if (
      isSameOrInside(target, workspaceReal, io.platform) ||
      isSameOrInside(workspaceReal, target, io.platform)
    ) {
      throw new CliError(
        `拒绝操作：数据目录（${target}）与已登记工作区（${workspaceReal}）相同或互相包含；永不触碰工作区。`,
        2,
      );
    }
  }
  return target;
}

interface ShimCandidate {
  readonly path: string;
  readonly reason: string;
}

function pathEnvValue(env: Record<string, string | undefined>): string {
  return env.PATH ?? env.Path ?? '';
}

function collectShimCandidates(runtime: CliRuntime, workspacePaths: readonly string[]): ShimCandidate[] {
  const io = runtime.io;
  const candidates = new Map<string, ShimCandidate>();
  const add = (candidatePath: string, reason: string): void => {
    const resolved = path.resolve(candidatePath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      return;
    }
    if (!stat.isFile()) return;
    let content = '';
    try {
      content = fs.readFileSync(resolved, 'utf8').slice(0, 4096);
    } catch {
      return;
    }
    // Require the script content itself to reference crw2; matching only the
    // file name would treat any unrelated user script named `crw2` as ours.
    if (!/crw2|code-review-workflow2/i.test(content)) {
      return;
    }
    if (/node_modules/.test(resolved) && resolved.split(/[\/]+/).includes('node_modules')) return;
    if (hasGitInAncestors(resolved)) {
      // Never delete files inside a Git repository/workspace via uninstall.
      return;
    }
    if (isSameOrInside(io.cwd, resolved, io.platform)) return;
    for (const workspaceRaw of workspacePaths) {
      const workspace = path.resolve(workspaceRaw);
      if (
        isSameOrInside(workspace, resolved, io.platform) ||
        isSameOrInside(resolved, workspace, io.platform)
      ) {
        return;
      }
    }
    const key = normalizeForCompare(resolved, io.platform);
    if (!candidates.has(key)) candidates.set(key, { path: resolved, reason });
  };
  const explicit = io.env.CRW2_SHIM_PATH;
  if (explicit !== undefined && explicit.trim() !== '') {
    for (const part of explicit.split(io.platform === 'win32' ? ';' : path.delimiter)) {
      if (part.trim().length > 0) add(path.resolve(io.cwd, part.trim()), '环境变量 CRW2_SHIM_PATH');
    }
  }
  const pathEntries = pathEnvValue(io.env).split(io.platform === 'win32' ? ';' : ':');
  const names = io.platform === 'win32' ? ['crw2.cmd', 'crw2.ps1', 'crw2'] : ['crw2'];
  for (const dir of pathEntries) {
    const trimmed = dir.trim();
    if (trimmed.length === 0) continue;
    for (const name of names) {
      add(path.join(trimmed, name), `PATH 中的垫片（${trimmed}）`);
    }
  }
  const appBin = path.join(runtime.appHome, 'bin');
  for (const name of names) add(path.join(appBin, name), `应用 bin 目录（${appBin}）`);
  return [...candidates.values()].sort((left, right) => left.path.localeCompare(right.path));
}

async function collectManagedPathEntries(
  runtime: CliRuntime,
  shims: readonly ShimCandidate[],
  workspacePaths: readonly string[],
): Promise<string[]> {
  const io = runtime.io;
  const shimDirs = new Set(
    shims.map((shim) => normalizeForCompare(path.dirname(shim.path), io.platform)),
  );
  const appBin = normalizeForCompare(path.join(runtime.appHome, 'bin'), io.platform);
  const result: string[] = [];
  for (const entry of await io.userEnv.readPathEntries()) {
    if (entry.trim().length === 0) continue;
    const normalized = normalizeForCompare(entry, io.platform);
    const matchesShim = shimDirs.has(normalized);
    const matchesApp =
      normalized === appBin || normalized.startsWith(`${normalizeForCompare(runtime.appHome, io.platform)}${path.sep}`);
    if (!matchesShim && !matchesApp) continue;
    if (isSameOrInside(io.cwd, entry, io.platform)) continue;
    let touchesWorkspace = false;
    for (const workspaceRaw of workspacePaths) {
      if (
        isSameOrInside(workspaceRaw, entry, io.platform) ||
        isSameOrInside(entry, workspaceRaw, io.platform)
      ) {
        touchesWorkspace = true;
      }
    }
    if (touchesWorkspace) continue;
    if (!result.includes(entry)) result.push(entry);
  }
  return result;
}

function readRegisteredEnvVarNames(runtime: CliRuntime): {
  readonly names: string[];
  readonly warning?: string;
} {
  const file = path.join(runtime.appHome, 'env-vars.json');
  if (!fs.existsSync(file)) return { names: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  } catch (error) {
    return { names: [], warning: `env-vars.json 无法解析（${formatErrorMessage(error)}），不会清除环境变量` };
  }
  const names: string[] = [];
  const pushName = (value: unknown): void => {
    if (typeof value === 'string' && /^CRW2_[A-Za-z0-9_]+$/.test(value)) names.push(value);
    else if (value !== null && typeof value === 'object') {
      const name = (value as { name?: unknown }).name;
      if (typeof name === 'string' && /^CRW2_[A-Za-z0-9_]+$/.test(name)) names.push(name);
    }
  };
  if (Array.isArray(raw)) {
    for (const item of raw) pushName(item);
  } else if (raw !== null && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    const envVars = record.env_vars;
    const entries = record.entries;
    if (Array.isArray(envVars)) {
      for (const item of envVars) pushName(item);
    } else if (Array.isArray(entries)) {
      for (const item of entries) pushName(item);
    } else {
      for (const key of Object.keys(record)) pushName(key);
    }
  }
  const unique = [...new Set(names)].sort();
  return { names: unique };
}

async function confirm(io: CliRuntime['io'], prompt: string): Promise<boolean> {
  const answer = await io.readLine(`${prompt} [y/N] `);
  if (answer === null) return false;
  const normalized = answer.trim().toLowerCase();
  return normalized === 'y' || normalized === 'yes' || normalized === '是' || normalized === '1';
}

export async function runUninstallCommand(
  argv: readonly string[],
  runtime: CliRuntime,
): Promise<number> {
  const io = runtime.io;
  const parsed = parseArgs(argv, UNINSTALL_FLAGS);
  if (flagSet(parsed, 'help')) {
    io.writeOut(`${UNINSTALL_HELP}\n`);
    return 0;
  }
  if (parsed.positionals.length > 0) {
    throw new CliUsageError(`uninstall 不接受位置参数：${parsed.positionals.join(' ')}`);
  }
  // Guardrail validation happens before any listing/confirmation/deletion.
  const dataDir = resolveSafeDataDir(runtime);
  if (!io.interactive) {
    io.writeErr(
      'crw2 uninstall 需要交互式终端确认（不提供 --yes）；当前环境非交互，已拒绝执行，未删除任何内容。\n',
    );
    return 2;
  }
  const workspacePaths = readWorkspacePaths(dataDir) ?? [];
  const shims = collectShimCandidates(runtime, workspacePaths);
  const pathEntries = await collectManagedPathEntries(runtime, shims, workspacePaths);
  const envRegistry = readRegisteredEnvVarNames(runtime);
  const dataExists = fs.existsSync(dataDir);

  io.writeOut('即将检查并清理以下内容（确认前不会删除任何内容）：\n');
  io.writeOut(`  数据目录：${sanitizeCliText(dataDir, runtime)}${dataExists ? '' : '（当前不存在）'}\n`);
  io.writeOut(
    `  [1] 程序/垫片：${shims.length === 0 ? '未检测到' : shims.map((shim) => sanitizeCliText(shim.path, runtime)).join(', ')}\n`,
  );
  io.writeOut(
    `  [2] PATH 条目：${pathEntries.length === 0 ? '未检测到托管条目' : pathEntries.map((entry) => sanitizeCliText(entry, runtime)).join(', ')}\n`,
  );
  if (envRegistry.warning !== undefined) {
    io.writeOut(`  [3] 登记环境变量：${sanitizeCliText(envRegistry.warning, runtime)}\n`);
  } else {
    io.writeOut(
      `  [3] 登记环境变量：${envRegistry.names.length === 0 ? '无' : envRegistry.names.join(', ')}（仅 CRW2_*，不修改未登记变量）\n`,
    );
  }
  io.writeOut('  永不触碰：任何工作区/仓库目录、源码文件、未登记环境变量。\n\n');

  const answers = {
    shims: false,
    path: false,
    env: false,
    data: false,
  };
  if (shims.length > 0) {
    answers.shims = await confirm(io, `清理程序/垫片文件（${String(shims.length)} 个）？`);
  }
  if (pathEntries.length > 0) {
    answers.path = await confirm(io, `从用户 PATH 移除条目（${pathEntries.length} 个）？`);
  }
  if (envRegistry.warning === undefined && envRegistry.names.length > 0) {
    answers.env = await confirm(io, `清除已登记环境变量（${String(envRegistry.names.length)} 个）？`);
  }
  if (dataExists) {
    answers.data = await confirm(io, `删除数据目录（${sanitizeCliText(dataDir, runtime)}）？`);
  }
  if (!answers.shims && !answers.path && !answers.env && !answers.data) {
    io.writeOut('已取消卸载，未删除任何内容。\n');
    return 0;
  }

  const failures: string[] = [];
  let shimsRemoved = 0;
  let pathRemoved = 0;
  const envRemoved: string[] = [];
  const envKept: string[] = [];

  if (answers.shims) {
    for (const shim of shims) {
      try {
        fs.unlinkSync(shim.path);
        shimsRemoved += 1;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          shimsRemoved += 1;
        } else {
          failures.push(
            sanitizeCliText(`删除垫片失败 ${shim.path}：${formatErrorMessage(error)}`, runtime),
          );
        }
      }
    }
  }
  if (answers.path) {
    try {
      await io.userEnv.removePathEntries(pathEntries);
      pathRemoved = pathEntries.length;
    } catch (error) {
      failures.push(sanitizeCliText(`移除 PATH 条目失败：${formatErrorMessage(error)}`, runtime));
    }
  }
  if (answers.env) {
    for (const name of envRegistry.names) {
      try {
        const removed = await io.userEnv.removeEnvVar(name);
        if (removed) {
          envRemoved.push(name);
        } else {
          failures.push(`清除环境变量 ${name} 失败：未找到可自动清理的托管条目`);
          envKept.push(name);
        }
      } catch (error) {
        failures.push(
          sanitizeCliText(`清除环境变量 ${name} 失败：${formatErrorMessage(error)}`, runtime),
        );
        envKept.push(name);
      }
    }
  }

  let dataDeleted = false;
  if (failures.length > 0) {
    io.writeErr(`部分清理失败：${failures.map((item) => sanitizeCliText(item, runtime)).join('；')}\n`);
    io.writeErr('因前置清理未完成，已保留数据目录以便修复后重试。\n');
  } else if (answers.data) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      if (fs.existsSync(dataDir)) throw new Error('删除后数据目录仍然存在');
      dataDeleted = true;
    } catch (error) {
      const message = sanitizeCliText(formatErrorMessage(error), runtime);
      failures.push(`删除数据目录失败：${message}`);
      io.writeErr(`错误：删除数据目录失败：${message}\n`);
    }
  }

  io.writeOut('\n卸载摘要：\n');
  io.writeOut(`  程序/垫片：${answers.shims ? `已删除 ${String(shimsRemoved)} 个` : '未清理'}\n`);
  io.writeOut(`  PATH 条目：${answers.path ? `已移除 ${String(pathRemoved)} 个` : '未清理'}\n`);
  io.writeOut(
    `  环境变量：${answers.env ? `已清除 ${envRemoved.length > 0 ? envRemoved.join(', ') : '无'}${envKept.length > 0 ? `；保留 ${envKept.join(', ')}` : ''}` : '未清理'}\n`,
  );
  io.writeOut(
    `  数据目录：${dataDeleted ? `已删除（${sanitizeCliText(dataDir, runtime)}）` : dataExists ? '保留' : '原本不存在'}\n`,
  );
  io.writeOut('  未触碰：工作区/仓库目录、源码文件、未登记的环境变量\n');
  return failures.length > 0 ? 2 : 0;
}
