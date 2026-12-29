import fs from 'node:fs';
import path from 'node:path';
import {
  BUILTIN_STATE_KEYS,
  computeSpecHash,
  createInitialState,
  exportWorkflowMermaid,
  getBuiltinTemplate,
  listBuiltinTemplateIds,
  parseWorkflowDocument,
  parseWorkflowSpec,
  parseWorkflowSpecYaml,
  redactSecrets,
  resolveStateDeclarations,
  validateCliRoundRounds,
  validateThinkingSelector,
  validateWorkflowSpec,
  WorkflowSpecSchema,
  type PermissionMode,
  type RoundsMode,
  type SeedFileVersion,
  type StateValueType,
  type WorkflowSpec,
} from '@crw2/workflow';
import type { ServerContext } from '@crw2/server';
import { CliError, CliUsageError } from '../errors.js';
import type { CliRuntime } from '../runtime.js';
import { RoundsValidationError } from '@crw2/workflow';

export const CLI_MAX_SEED_FILES = 20;
export const CLI_MAX_SEED_FILE_BYTES = 256 * 1024;
export const CLI_MAX_SEED_TOTAL_BYTES = 1024 * 1024;

export function parseIntegerOption(value: string, name: string): number {
  if (!/^[+-]?\d+$/.test(value.trim())) {
    throw new CliUsageError(`${name} 必须是整数，收到 ${JSON.stringify(value)}`);
  }
  return Number.parseInt(value.trim(), 10);
}

export function parseBooleanValue(value: string, name: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (['true', '1', 'on', 'yes', 'y'].includes(normalized)) return true;
  if (['false', '0', 'off', 'no', 'n'].includes(normalized)) return false;
  throw new CliUsageError(`${name} 必须是 true/false（或 on/off），收到 ${JSON.stringify(value)}`);
}

export function parseCliRoundFlag(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = parseIntegerOption(value, '--max-iter');
  try {
    return validateCliRoundRounds(parsed);
  } catch (error) {
    if (error instanceof RoundsValidationError) {
      throw new CliUsageError(error.message);
    }
    throw error;
  }
}

export function parseRoundsMode(value: string | undefined): RoundsMode | undefined {
  if (value === undefined) return undefined;
  if (value !== 'up-to' && value !== 'exact') {
    throw new CliUsageError(`--rounds-mode 只支持 up-to 或 exact，收到 ${JSON.stringify(value)}`);
  }
  return value;
}

export function parseThinkingFlag(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    return validateThinkingSelector(value);
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }
}

export function parsePermissionMode(value: string | undefined): PermissionMode | undefined {
  if (value === undefined) return undefined;
  if (value !== 'ask' && value !== 'auto' && value !== 'full') {
    throw new CliUsageError(`--permission-mode 只支持 ask/auto/full，收到 ${JSON.stringify(value)}`);
  }
  return value;
}

const ALLOWED_CONTROL_INPUTS = new Set(['maxIterations', 'roundsMode', 'severeOnly']);

/**
 * Parses `--input <json>` into a raw state input object. Built-in engine
 * control keys may not be overridden (except the safe round/mode/severe keys
 * with range validation), mirroring the server's run input guard.
 */
export function parseCliInputJson(value: string | undefined): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(value) as unknown;
  } catch (error) {
    throw new CliUsageError(
      `--input 必须是合法 JSON 对象：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CliUsageError('--input 必须是 JSON 对象（键值对）');
  }
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if ((BUILTIN_STATE_KEYS as readonly string[]).includes(key)) {
      if (!ALLOWED_CONTROL_INPUTS.has(key)) {
        throw new CliUsageError(`--input 不能覆盖内置控制键：${key}`);
      }
      if (key === 'maxIterations') {
        if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 10) {
          throw new CliUsageError('--input.maxIterations 必须是 0–10 的整数');
        }
      } else if (key === 'roundsMode') {
        if (val !== 'up-to' && val !== 'exact') {
          throw new CliUsageError('--input.roundsMode 只支持 up-to 或 exact');
        }
      } else if (key === 'severeOnly' && typeof val !== 'boolean') {
        throw new CliUsageError('--input.severeOnly 必须是布尔值');
      }
    }
    result[key] = val;
  }
  return result;
}

/** Validates merged run input against the resolved Spec's declared state keys/types. */
export function validateInputForSpec(
  spec: WorkflowSpec,
  input: Record<string, unknown>,
): void {
  try {
    createInitialState(spec, input);
  } catch (error) {
    throw new CliUsageError(
      `运行输入无效：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function resolveModelRefOption(options: {
  readonly model?: string;
  readonly provider?: string;
  readonly modelRef?: string;
}): string | undefined {
  if (options.modelRef !== undefined) {
    if (options.model !== undefined || options.provider !== undefined) {
      throw new CliUsageError('--model-ref 不能与 --model/--provider 同时使用');
    }
    const trimmed = options.modelRef.trim();
    if (trimmed.length === 0) throw new CliUsageError('--model-ref 不能为空');
    return trimmed;
  }
  if (options.provider !== undefined && options.model === undefined) {
    throw new CliUsageError('使用 --provider 时必须同时提供 --model');
  }
  if (options.model !== undefined) {
    const model = options.model.trim();
    if (model.length === 0) throw new CliUsageError('--model 不能为空');
    if (options.provider !== undefined) {
      const provider = options.provider.trim();
      if (provider.length === 0) throw new CliUsageError('--provider 不能为空');
      return `${provider}/${model}`;
    }
    return model;
  }
  return undefined;
}

/** Collects builtin + app-home custom workflow templates for cross-workflow references. */
function knownWorkflowTemplates(
  appHome: string,
  extra: readonly WorkflowSpec[] = [],
): Record<string, WorkflowSpec> {
  const known: Record<string, WorkflowSpec> = {};
  for (const id of listBuiltinTemplateIds()) {
    const spec = getBuiltinTemplate(id);
    if (spec !== undefined) known[id] = spec;
  }
  const workflowsDir = path.join(appHome, 'workflows');
  const candidates: Record<string, WorkflowSpec> = {};
  try {
    for (const entry of fs.readdirSync(workflowsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.(json|ya?ml)$/i.test(entry.name)) continue;
      try {
        const raw = parseWorkflowDocument(
          fs.readFileSync(path.join(workflowsDir, entry.name), 'utf8'),
          entry.name,
        );
        const parsed = WorkflowSpecSchema.safeParse(raw);
        if (parsed.success && !Object.hasOwn(known, parsed.data.id) && !Object.hasOwn(candidates, parsed.data.id)) {
          candidates[parsed.data.id] = parsed.data;
        }
      } catch {
        // invalid custom files are reported when selected or by server refreshWorkflows
      }
    }
  } catch {
    // workflows directory may not exist
  }
  // Iteratively drop custom files that fail semantic validation or depend on
  // another dropped custom workflow; registry mirrors the server two-pass load.
  for (const [id, spec] of Object.entries(candidates)) known[id] = spec;
  let pruned = true;
  while (pruned) {
    pruned = false;
    for (const [id, spec] of Object.entries(candidates)) {
      if (validateWorkflowSpec(spec, { knownTemplates: known }).valid) continue;
      delete known[id];
      delete candidates[id];
      pruned = true;
    }
  }
  for (const spec of extra) {
    if (!Object.hasOwn(known, spec.id)) known[spec.id] = spec;
  }
  return known;
}

/** Reads a JSON/YAML workflow spec file and validates it. */
export function loadSpecFile(
  filePath: string,
  cwd: string,
  knownTemplates: Readonly<Record<string, WorkflowSpec>> = {},
): WorkflowSpec {
  const absolute = path.resolve(cwd, filePath);
  let text: string;
  try {
    text = fs.readFileSync(absolute, 'utf8');
  } catch (error) {
    throw new CliError(`无法读取 Spec 文件 ${filePath}：${error instanceof Error ? error.message : String(error)}`, 2);
  }
  let spec: WorkflowSpec;
  try {
    const options = { knownTemplates };
    spec = /\.ya?ml$/i.test(absolute)
      ? parseWorkflowSpecYaml(text, options)
      : parseWorkflowSpec(JSON.parse(text) as unknown, options);
  } catch (error) {
    throw new CliError(
      `Spec 文件无效 ${filePath}：${error instanceof Error ? error.message : String(error)}`,
      2,
    );
  }
  const validation = validateWorkflowSpec(spec, { knownTemplates });
  if (!validation.valid) {
    throw new CliError(`Spec 校验失败 ${filePath}：${validation.errors.join('; ')}`, 2);
  }
  return spec;
}

export interface ResolvedWorkflow {
  readonly spec: WorkflowSpec;
  readonly specHash: string;
  readonly specRevision?: string;
  readonly sourceLabel: string;
}

/** Resolves `--workflow/--spec` selectors: builtin id, custom app workflow id or file path. */
export function resolveWorkflowChoice(
  runtime: CliRuntime,
  selector: string | undefined,
  ctx?: ServerContext,
): ResolvedWorkflow {
  const value = selector?.trim();
  if (value === undefined || value.length === 0) {
    const spec = getBuiltinTemplate('review-fix-loop');
    if (spec === undefined) throw new CliError('内置工作流 review-fix-loop 不存在', 2);
    return { spec, specHash: computeSpecHash(spec), sourceLabel: '内置模板 review-fix-loop' };
  }
  const absolute = path.resolve(runtime.io.cwd, value);
  const looksLikeFile =
    /\.(json|ya?ml)$/i.test(value) || value.includes('/') || value.includes('\\') || fs.existsSync(absolute);
  if (looksLikeFile && fs.existsSync(absolute)) {
    const known = knownWorkflowTemplates(
      runtime.appHome,
      ctx?.listWorkflows().map((entry) => ctx.specPatches.latestApproved(entry.id)?.spec ?? entry.spec) ?? [],
    );
    const spec = loadSpecFile(absolute, runtime.io.cwd, known);
    return { spec, specHash: computeSpecHash(spec), sourceLabel: `Spec 文件 ${value}` };
  }
  if (ctx !== undefined) {
    const effective = ctx.getEffectiveWorkflowSpec(value);
    if (effective !== undefined) {
      return {
        spec: effective.spec,
        specHash: effective.specHash,
        ...(effective.revisionId !== undefined ? { specRevision: effective.revisionId } : {}),
        sourceLabel: effective.source === 'builtin' ? `内置模板 ${value}` : `自定义工作流 ${value}`,
      };
    }
  } else {
    const builtin = getBuiltinTemplate(value);
    if (builtin !== undefined) {
      return { spec: builtin, specHash: computeSpecHash(builtin), sourceLabel: `内置模板 ${value}` };
    }
    for (const ext of ['json', 'yaml', 'yml']) {
      const candidate = path.join(runtime.appHome, 'workflows', `${value}.${ext}`);
      if (fs.existsSync(candidate)) {
        const known = knownWorkflowTemplates(runtime.appHome);
        const spec = loadSpecFile(candidate, runtime.io.cwd, known);
        return { spec, specHash: computeSpecHash(spec), sourceLabel: `自定义工作流 ${value}` };
      }
    }
  }
  throw new CliError(`工作流不存在：${value}`, 2);
}

export interface SpecOverrideOptions {
  readonly modelRef?: string;
  readonly thinking?: string;
  readonly permissionMode?: PermissionMode;
}

/**
 * Clones a Spec and applies explicit CLI overrides to roles and agent nodes.
 * Settings defaults (modelRef/thinking/disableExec/memory) are applied at the
 * host/runtime layer via `defaultThinking` etc., so approved Spec revisions
 * keep their specHash when no explicit CLI override is requested.
 */
export function applySpecOverrides(spec: WorkflowSpec, options: SpecOverrideOptions): WorkflowSpec {
  const clone = JSON.parse(JSON.stringify(spec)) as WorkflowSpec;
  for (const role of clone.roles) {
    if (options.modelRef !== undefined) role.model = options.modelRef;
    if (options.thinking !== undefined) role.thinking = options.thinking;
    if (options.permissionMode !== undefined) role.permissions = options.permissionMode;
  }
  for (const node of clone.nodes) {
    if (node.type !== 'agent') continue;
    const config = { ...(node.config ?? {}) };
    if (options.modelRef !== undefined) config.model = options.modelRef;
    if (options.thinking !== undefined) config.thinking = options.thinking;
    if (Object.keys(config).length > 0) node.config = config;
  }
  try {
    // Shape-normalize only; cross-workflow template references are validated with the registry at run time.
    return WorkflowSpecSchema.parse(clone);
  } catch (error) {
    throw new CliError(`应用 CLI 覆盖后 Spec 无效：${error instanceof Error ? error.message : String(error)}`, 2);
  }
}

export interface CollectedSeedFile {
  readonly path: string;
  readonly content: Buffer;
}

export interface CollectedTarget {
  readonly absolutePath: string;
  readonly displayPath: string;
  readonly isDirectory: boolean;
}

/** Resolves CLI path arguments into readable absolute target descriptors. */
export function collectTargets(inputs: readonly string[], cwd: string): CollectedTarget[] {
  const targets: CollectedTarget[] = [];
  for (const input of inputs) {
    const absolute = path.resolve(cwd, input);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(absolute);
    } catch {
      throw new CliError(`路径不存在或无法访问：${input}`, 2);
    }
    if (!stat.isFile() && !stat.isDirectory()) {
      throw new CliError(`不支持的路径类型：${input}`, 2);
    }
    targets.push({ absolutePath: absolute, displayPath: input, isDirectory: stat.isDirectory() });
  }
  return targets;
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.crw2',
  '.cra2',
  '.cra',
  'dist',
  'build',
  'out',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
]);

function isBinarySample(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  for (const byte of sample) {
    if (byte === 0) return true;
  }
  return false;
}

/**
 * Collects seed files from file/directory inputs with staging-compatible
 * limits (max files / per-file bytes / total bytes). Paths are relative POSIX
 * paths inside a version directory.
 */
export function collectSeedFiles(
  targets: readonly CollectedTarget[],
  options: {
    readonly maxFiles?: number;
    readonly includeHidden?: boolean;
    readonly maxTotalBytes?: number;
  } = {},
): CollectedSeedFile[] {
  const maxFiles = options.maxFiles ?? CLI_MAX_SEED_FILES;
  const maxTotalBytes = options.maxTotalBytes ?? CLI_MAX_SEED_TOTAL_BYTES;
  const files: CollectedSeedFile[] = [];
  let totalBytes = 0;
  const pushFile = (absolute: string, relPath: string): void => {
    const normalized = relPath.replace(/\\/g, '/');
    if (files.some((file) => file.path.toLowerCase() === normalized.toLowerCase())) {
      throw new CliError(`重复的输入文件路径：${normalized}`, 2);
    }
    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(absolute);
    } catch (error) {
      throw new CliError(
        `无法读取文件 ${absolute}：${error instanceof Error ? error.message : String(error)}`,
        2,
      );
    }
    if (buffer.length > CLI_MAX_SEED_FILE_BYTES) {
      throw new CliError(
        `文件过大（${buffer.length} 字节，上限 ${CLI_MAX_SEED_FILE_BYTES} 字节）：${relPath}`,
        2,
      );
    }
    totalBytes += buffer.length;
    if (files.length + 1 > maxFiles) {
      throw new CliError(`输入文件数超过上限 ${maxFiles}；请使用 --per-file 或缩小审查范围`, 2);
    }
    if (totalBytes > maxTotalBytes) {
      throw new CliError(
        `输入文件总量超过上限 ${maxTotalBytes} 字节；请缩小范围或使用 --per-file`,
        2,
      );
    }
    files.push({ path: normalized, content: buffer });
  };
  const walk = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      throw new CliError(
        `无法读取目录 ${dir}：${error instanceof Error ? error.message : String(error)}`,
        2,
      );
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith('.crw2-') || entry.name === 'manifest.json') continue;
      if (entry.name.startsWith('.') && options.includeHidden !== true) {
        if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
        continue;
      }
      if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        let buffer: Buffer;
        try {
          buffer = fs.readFileSync(full);
        } catch {
          continue;
        }
        if (isBinarySample(buffer)) continue;
        pushFile(full, rel);
      }
    }
  };
  for (const target of targets) {
    if (target.isDirectory) {
      const baseName = path.basename(target.absolutePath);
      const prefix = targets.length > 1 ? baseName : '';
      walk(target.absolutePath, prefix);
    } else {
      pushFile(target.absolutePath, path.basename(target.absolutePath));
    }
  }
  if (files.length === 0) {
    throw new CliError('没有可用的输入文件（目录为空或仅包含二进制/忽略文件）', 2);
  }
  return files;
}

export function buildSeedFileVersion(files: readonly CollectedSeedFile[]): SeedFileVersion {
  return {
    targetName: 'code_base',
    files: files.map((file) => ({ path: file.path, content: file.content })),
  };
}

export function stateHas(spec: WorkflowSpec, key: string): boolean {
  return resolveStateDeclarations(spec).has(key);
}

/** True when `key` is declared with one of the allowed state value types. */
export function stateHasType(
  spec: WorkflowSpec,
  key: string,
  allowed: readonly StateValueType[],
): boolean {
  const declaration = resolveStateDeclarations(spec).get(key);
  return declaration !== undefined && allowed.includes(declaration.type);
}

/** Mermaid export helper shared by `graph` and `run` summaries. */
export function renderSpecMermaid(spec: WorkflowSpec): string {
  return exportWorkflowMermaid(spec, computeSpecHash(spec));
}

export function sanitizeCliValue<T>(value: T, runtime: CliRuntime): T {
  if (typeof value === 'string') return sanitizeCliText(value, runtime) as T;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeCliValue(item, runtime)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = sanitizeCliValue(item, runtime);
    }
    return result as T;
  }
  return value;
}

export function sanitizeCliText(text: string, runtime: CliRuntime): string {
  let result = redactSecrets(text);
  const home = runtime.io.homeDir;
  if (home.length > 3) {
    result = result.split(home).join('~');
    result = result.split(home.replace(/\\/g, '/')).join('~');
  }
  if (runtime.appHome.length > 3) {
    result = result.split(runtime.appHome).join('<data>');
    result = result.split(runtime.appHome.replace(/\\/g, '/')).join('<data>');
  }
  return result;
}
