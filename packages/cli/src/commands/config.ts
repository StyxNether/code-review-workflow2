import {
  CoreUnavailableError,
  SettingsValidationError,
  createCoreRuntimePort,
  type EffectiveSettings,
} from '@crw2/workflow';
import { flagSet, optionValue, parseArgs, type FlagSpec, type ParsedArgs } from '../args.js';
import { CliError, CliUsageError, formatErrorMessage } from '../errors.js';
import type { CliRuntime } from '../runtime.js';
import { createRuntimeSettings } from '../runtime.js';
import {
  parseBooleanValue,
  parseIntegerOption,
  parsePermissionMode,
  parseThinkingFlag,
  resolveModelRefOption,
  sanitizeCliText,
  sanitizeCliValue,
} from './shared.js';

export const CONFIG_HELP = `用法：crw2 config [子命令] [选项]

子命令：
  show | （无子命令）     显示当前设置快照（支持 --json）
  test                    配置/模型连通性自检（退出码 0 正常 / 1 失败 / 2 配置或参数错误；
                          支持 --model-ref <ref> / --json）
  set <key> <value>       更新设置（共享 Web/CLI 校验语义）
  import                  幂等导入旧 ~/.crw 的 models/settings（支持 --json；冲突保留目标值并列清单；
                          不复制旧目录、不导入旧 runs/sessions）

config set 支持：
  位置参数：rounds <default> <limit> | rounds.default <n> | rounds.limit <n> |
            modelRef <Provider/model> | thinking <level> | permissionMode <ask|auto|full> |
            disableExec <true|false> | parallelReview <true|false> | severeOnly <true|false> |
            contextTokenBudget <n> | memory.enabled <true|false> |
            compaction.threshold <0<f<=1> | command.timeoutMs <n>
  选项：    --model-ref <ref> / --provider <p> --model <m> / --thinking <level> /
            --permission-mode <m> / --rounds-default <n> / --rounds-limit <n> /
            --disable-exec <true|false> / --parallel-review <true|false> /
            --severe-only <true|false> / --context-token-budget <n> /
            --memory-enabled <true|false> / --compaction-threshold <0<f<=1> /
            --command-timeout-ms <n> / --json

rounds 校验：0 ≤ default ≤ limit ≤ 20（违规=配置错误，不静默夹取）；
limit 仅用于配置一致性校验，不限制单次 --max-iter（固定 0–10）或消息提取轮次（夹取 10）。`;

const CONFIG_TEST_FLAGS: readonly FlagSpec[] = [
  { name: 'model-ref', takesValue: true },
  { name: 'json' },
  { name: 'help', alias: 'h' },
];

const CONFIG_IMPORT_FLAGS: readonly FlagSpec[] = [
  { name: 'json' },
  { name: 'help', alias: 'h' },
];

const CONFIG_SET_FLAGS: readonly FlagSpec[] = [
  { name: 'model-ref', takesValue: true },
  { name: 'provider', takesValue: true },
  { name: 'model', takesValue: true },
  { name: 'thinking', takesValue: true },
  { name: 'permission-mode', takesValue: true },
  { name: 'rounds-default', takesValue: true },
  { name: 'rounds-limit', takesValue: true },
  { name: 'disable-exec', takesValue: true },
  { name: 'parallel-review', takesValue: true },
  { name: 'severe-only', takesValue: true },
  { name: 'context-token-budget', takesValue: true },
  { name: 'memory-enabled', takesValue: true },
  { name: 'compaction-threshold', takesValue: true },
  { name: 'command-timeout-ms', takesValue: true },
  { name: 'json' },
  { name: 'help', alias: 'h' },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function formatSettingsSummary(settings: EffectiveSettings, roundsConfigured: boolean): string[] {
  const lines = [
    `rounds: ${settings.rounds.default}/${settings.rounds.limit}${roundsConfigured ? '（显式配置）' : '（默认）'}`,
    `permissionMode: ${settings.permissionMode}`,
    `disableExec: ${String(settings.disableExec)}`,
    `parallelReview: ${String(settings.parallelReview)}`,
    `severeOnly: ${String(settings.severeOnly)}`,
  ];
  if (settings.modelRef !== undefined) lines.push(`modelRef: ${settings.modelRef}`);
  if (settings.thinking !== undefined) lines.push(`thinking: ${settings.thinking}`);
  if (settings.contextTokenBudget !== undefined) {
    lines.push(`contextTokenBudget: ${String(settings.contextTokenBudget)}`);
  }
  lines.push(`memory.enabled: ${String(settings.memory.enabled)}`);
  lines.push(`compaction.threshold: ${String(settings.compaction.threshold)}`);
  lines.push(`command.timeoutMs: ${String(settings.command.timeoutMs)}`);
  return lines;
}

function parseSettingScalar(key: string, raw: string): unknown {
  const value = raw.trim();
  if (value === 'null') return null;
  if (key === 'disableExec' || key === 'parallelReview' || key === 'severeOnly') {
    return parseBooleanValue(value, key);
  }
  if (
    key === 'contextTokenBudget' ||
    key === 'rounds.default' ||
    key === 'rounds.limit' ||
    key === 'compaction.threshold'
  ) {
    if (key === 'compaction.threshold') {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) throw new CliUsageError(`${key} 必须是数字，收到 ${JSON.stringify(raw)}`);
      return parsed;
    }
    return parseIntegerOption(value, key);
  }
  if (key === 'command.timeoutMs') return parseIntegerOption(value, key);
  if (key === 'thinking') return parseThinkingFlag(value);
  if (key === 'permissionMode') return parsePermissionMode(value);
  if (key === 'modelRef') {
    if (value.length === 0) throw new CliUsageError('modelRef 不能为空');
    return value;
  }
  if (key === 'memory.enabled') return parseBooleanValue(value, key);
  throw new CliUsageError(`不支持的设置项：${key}`);
}

function applyPositionalSetting(
  patch: Record<string, unknown>,
  current: EffectiveSettings,
  positionals: readonly string[],
): void {
  if (positionals.length === 0) return;
  const key = positionals[0]!;
  if (key === 'rounds') {
    if (positionals.length === 3) {
      patch.rounds = {
        default: parseIntegerOption(positionals[1]!, 'rounds.default'),
        limit: parseIntegerOption(positionals[2]!, 'rounds.limit'),
      };
      return;
    }
    if (positionals.length === 2) {
      const raw = positionals[1]!;
      if (raw.trim().startsWith('{')) {
        try {
          patch.rounds = JSON.parse(raw) as unknown;
        } catch (error) {
          throw new CliUsageError(`rounds JSON 无效：${formatErrorMessage(error)}`);
        }
        return;
      }
      const match = /^(\d+)\s*[,/]\s*(\d+)$/.exec(raw.trim());
      if (match !== null) {
        patch.rounds = {
          default: Number.parseInt(match[1]!, 10),
          limit: Number.parseInt(match[2]!, 10),
        };
        return;
      }
      throw new CliUsageError('rounds 需要两个整数：crw2 config set rounds <default> <limit>');
    }
    throw new CliUsageError('rounds 需要两个整数：crw2 config set rounds <default> <limit>');
  }
  if (positionals.length !== 2) {
    throw new CliUsageError(`设置项 ${key} 需要一个值；例如：crw2 config set ${key} <value>`);
  }
  const raw = positionals[1]!;
  if (key === 'rounds.default' || key === 'rounds.limit') {
    const value = parseIntegerOption(raw, key);
    patch.rounds = {
      ...current.rounds,
      [key === 'rounds.default' ? 'default' : 'limit']: value,
    };
    return;
  }
  if (key === 'memory.enabled') {
    patch.memory = { enabled: parseBooleanValue(raw, key) };
    return;
  }
  if (key === 'compaction.threshold') {
    patch.compaction = { threshold: parseSettingScalar(key, raw) };
    return;
  }
  if (key === 'command.timeoutMs') {
    patch.command = { timeoutMs: parseSettingScalar(key, raw) };
    return;
  }
  const known = new Set([
    'modelRef',
    'thinking',
    'permissionMode',
    'disableExec',
    'parallelReview',
    'severeOnly',
    'contextTokenBudget',
  ]);
  if (!known.has(key)) {
    throw new CliUsageError(`不支持的设置项：${key}`);
  }
  patch[key] = parseSettingScalar(key, raw);
}

function applyFlagSettings(patch: Record<string, unknown>, parsed: ParsedArgs, current: EffectiveSettings): void {
  const modelRefOption = resolveModelRefOption({
    ...(optionValue(parsed, 'model-ref') !== undefined
      ? { modelRef: optionValue(parsed, 'model-ref')! }
      : {}),
    ...(optionValue(parsed, 'model') !== undefined ? { model: optionValue(parsed, 'model')! } : {}),
    ...(optionValue(parsed, 'provider') !== undefined
      ? { provider: optionValue(parsed, 'provider')! }
      : {}),
  });
  if (modelRefOption !== undefined) patch.modelRef = modelRefOption;
  const thinking = optionValue(parsed, 'thinking');
  if (thinking !== undefined) patch.thinking = parseThinkingFlag(thinking);
  const permissionMode = optionValue(parsed, 'permission-mode');
  if (permissionMode !== undefined) patch.permissionMode = parsePermissionMode(permissionMode);
  const roundsDefault = optionValue(parsed, 'rounds-default');
  const roundsLimit = optionValue(parsed, 'rounds-limit');
  if (roundsDefault !== undefined || roundsLimit !== undefined) {
    const base = isRecord(patch.rounds) ? (patch.rounds as { default?: unknown; limit?: unknown }) : current.rounds;
    const nextDefault =
      roundsDefault !== undefined
        ? parseIntegerOption(roundsDefault, '--rounds-default')
        : Number(base.default);
    const nextLimit =
      roundsLimit !== undefined
        ? parseIntegerOption(roundsLimit, '--rounds-limit')
        : Number(base.limit);
    patch.rounds = { default: nextDefault, limit: nextLimit };
  }
  for (const [flag, key] of [
    ['disable-exec', 'disableExec'],
    ['parallel-review', 'parallelReview'],
    ['severe-only', 'severeOnly'],
  ] as const) {
    const raw = optionValue(parsed, flag);
    if (raw !== undefined) patch[key] = parseBooleanValue(raw, `--${flag}`);
  }
  if (optionValue(parsed, 'context-token-budget') !== undefined) {
    patch.contextTokenBudget = parseIntegerOption(
      optionValue(parsed, 'context-token-budget')!,
      '--context-token-budget',
    );
  }
  if (optionValue(parsed, 'memory-enabled') !== undefined) {
    patch.memory = {
      enabled: parseBooleanValue(optionValue(parsed, 'memory-enabled')!, '--memory-enabled'),
    };
  }
  if (optionValue(parsed, 'compaction-threshold') !== undefined) {
    const parsedNumber = Number(optionValue(parsed, 'compaction-threshold'));
    if (!Number.isFinite(parsedNumber)) {
      throw new CliUsageError('--compaction-threshold 必须是数字');
    }
    patch.compaction = { threshold: parsedNumber };
  }
  if (optionValue(parsed, 'command-timeout-ms') !== undefined) {
    patch.command = {
      timeoutMs: parseIntegerOption(optionValue(parsed, 'command-timeout-ms')!, '--command-timeout-ms'),
    };
  }
}

function describeUnknownProbe(result: unknown): string {
  if (result === undefined) return 'undefined';
  if (result === null) return 'null';
  if (Array.isArray(result)) return 'array';
  try {
    const encoded = JSON.stringify(result);
    return encoded === undefined ? typeof result : encoded.slice(0, 120);
  } catch {
    return typeof result;
  }
}

function probeResultSummary(result: unknown): { ok: boolean; message: string; unknown?: boolean } {
  if (isRecord(result)) {
    if (typeof result.ok === 'boolean') {
      return {
        ok: result.ok,
        message:
          typeof result.message === 'string'
            ? result.message
            : typeof result.detail === 'string'
              ? result.detail
              : result.ok
                ? '模型连通性正常'
                : '连通性测试失败',
      };
    }
    if (typeof result.status === 'string') {
      const ok = result.status === 'ok';
      return {
        ok,
        message:
          typeof result.detail === 'string' && result.detail.length > 0
            ? result.detail
            : ok
              ? '模型连通性正常'
              : result.status,
      };
    }
  }
  // Fail closed: an unrecognized probe payload must never be reported as ok.
  return {
    ok: false,
    unknown: true,
    message: `无法识别的自检结果（fail-closed）：${describeUnknownProbe(result)}`,
  };
}

async function runConfigTest(
  argv: readonly string[],
  runtime: CliRuntime,
): Promise<number> {
  const io = runtime.io;
  const parsed = parseArgs(argv, CONFIG_TEST_FLAGS);
  if (flagSet(parsed, 'help')) {
    io.writeOut(`${CONFIG_HELP}\n`);
    return 0;
  }
  if (parsed.positionals.length > 0) {
    throw new CliUsageError(`config test 不接受位置参数：${parsed.positionals.join(' ')}`);
  }
  const store = createRuntimeSettings(runtime);
  const snapshot = store.snapshot();
  if (!snapshot.valid) {
    io.writeErr(
      `错误：settings.json 无效：${sanitizeCliText(snapshot.errors.join('; '), runtime)}\n`,
    );
    return 2;
  }
  const modelRef = optionValue(parsed, 'model-ref') ?? snapshot.settings.modelRef ?? 'default';
  const model = modelRef.includes('/') ? modelRef.slice(modelRef.indexOf('/') + 1) : modelRef;
  let core = runtime.options.core;
  let owned = false;
  if (core === undefined) {
    try {
      core = await createCoreRuntimePort({
        appHome: runtime.appHome,
        envPrefix: 'CRW2',
        env: io.env,
        clock: () => io.now(),
      });
      owned = true;
    } catch (error) {
      const message = sanitizeCliText(formatErrorMessage(error), runtime);
      if (flagSet(parsed, 'json')) {
        io.writeOut(`${JSON.stringify({ ok: false, modelRef, message }, null, 2)}\n`);
      } else {
        io.writeErr(`错误：核心运行时不可用：${message}\n`);
      }
      return 2;
    }
  }
  try {
    const result = await core.llm.probe({ modelRef, model });
    const summary = probeResultSummary(result);
    const message = sanitizeCliText(summary.message, runtime);
    if (flagSet(parsed, 'json')) {
      io.writeOut(`${JSON.stringify({ ok: summary.ok, modelRef, message }, null, 2)}\n`);
    } else if (summary.ok) {
      io.writeOut(`配置自检正常（modelRef=${modelRef}）：${message}\n`);
    } else {
      io.writeErr(`配置自检失败（modelRef=${modelRef}）：${message}\n`);
    }
    // Unrecognized probe results are configuration/protocol errors (exit 2).
    if (summary.unknown === true) return 2;
    return summary.ok ? 0 : 1;
  } catch (error) {
    const message = sanitizeCliText(formatErrorMessage(error), runtime);
    if (flagSet(parsed, 'json')) {
      io.writeOut(`${JSON.stringify({ ok: false, modelRef, message }, null, 2)}\n`);
    } else {
      io.writeErr(`配置自检失败（modelRef=${modelRef}）：${message}\n`);
    }
    return error instanceof CoreUnavailableError ? 2 : 1;
  } finally {
    if (owned) {
      try {
        await core.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

async function runConfigSet(
  argv: readonly string[],
  runtime: CliRuntime,
): Promise<number> {
  const io = runtime.io;
  const parsed = parseArgs(argv, CONFIG_SET_FLAGS);
  if (flagSet(parsed, 'help')) {
    io.writeOut(`${CONFIG_HELP}\n`);
    return 0;
  }
  const store = createRuntimeSettings(runtime);
  const before = store.snapshot();
  if (!before.valid) {
    throw new CliError(
      `settings.json 无效，拒绝静默覆盖：${sanitizeCliText(before.errors.join('; '), runtime)}`,
      2,
    );
  }
  const patch: Record<string, unknown> = {};
  applyPositionalSetting(patch, before.settings, parsed.positionals);
  applyFlagSettings(patch, parsed, before.settings);
  if (Object.keys(patch).length === 0) {
    throw new CliUsageError('config set 需要至少一个设置项（参见 crw2 config --help）');
  }
  let snapshot;
  try {
    snapshot = store.update(patch);
  } catch (error) {
    if (error instanceof SettingsValidationError) {
      throw new CliError(sanitizeCliText(error.message, runtime), 2);
    }
    throw new CliError(
      `更新配置失败：${sanitizeCliText(formatErrorMessage(error), runtime)}`,
      2,
    );
  }
  if (flagSet(parsed, 'json')) {
    io.writeOut(`${JSON.stringify(snapshot, null, 2)}\n`);
  } else {
    io.writeOut(`配置已更新：${sanitizeCliText(store.settingsPath, runtime)}\n`);
    for (const line of formatSettingsSummary(snapshot.settings, snapshot.roundsConfigured)) {
      io.writeOut(`  ${line}\n`);
    }
  }
  return 0;
}

async function runConfigImport(
  argv: readonly string[],
  runtime: CliRuntime,
): Promise<number> {
  const io = runtime.io;
  const parsed = parseArgs(argv, CONFIG_IMPORT_FLAGS);
  if (flagSet(parsed, 'help')) {
    io.writeOut(`${CONFIG_HELP}\n`);
    return 0;
  }
  if (parsed.positionals.length > 0) {
    throw new CliUsageError(`config import 不接受位置参数：${parsed.positionals.join(' ')}`);
  }
  const store = createRuntimeSettings(runtime);
  const result = store.importLegacy();
  if (flagSet(parsed, 'json')) {
    io.writeOut(`${JSON.stringify(sanitizeCliValue(result, runtime), null, 2)}\n`);
  } else {
    io.writeOut(`旧配置来源：${sanitizeCliText(runtime.legacyHome, runtime)}${result.sourceFound ? '' : '（未找到旧配置）'}\n`);
    io.writeOut(`models.json：${result.models.status}${result.models.conflicts.length > 0 ? `；冲突：${sanitizeCliText(result.models.conflicts.join('；'), runtime)}` : ''}\n`);
    io.writeOut(
      `settings.json：${result.settings.status}${result.settings.importedKeys.length > 0 ? `；导入项：${sanitizeCliText(result.settings.importedKeys.join(', '), runtime)}` : ''}${result.settings.conflicts.length > 0 ? `；冲突：${sanitizeCliText(result.settings.conflicts.join('；'), runtime)}` : ''}\n`,
    );
    io.writeOut('说明：旧 runs/sessions 不导入（schema 不兼容）；旧目录不复制；冲突项保留目标值。\n');
  }
  if (result.settings.status === 'invalid' || result.models.status === 'invalid') return 2;
  return 0;
}

export async function runConfigCommand(
  argv: readonly string[],
  runtime: CliRuntime,
): Promise<number> {
  const io = runtime.io;
  const first = argv[0];
  if (first === 'test') return runConfigTest(argv.slice(1), runtime);
  if (first === 'set') return runConfigSet(argv.slice(1), runtime);
  if (first === 'import') return runConfigImport(argv.slice(1), runtime);
  if (first === 'show') return showConfig(argv.slice(1), runtime);
  if (first === '--help' || first === '-h' || first === 'help') {
    io.writeOut(`${CONFIG_HELP}
`);
    return 0;
  }
  if (first !== undefined && first.startsWith('-') && first !== '--json' && first !== '-h') {
    throw new CliUsageError(`未知 config 子命令：${first}（支持 test/set/import/show）`);
  }
  return showConfig(argv, runtime);
}

function showConfig(argv: readonly string[], runtime: CliRuntime): number {
  const io = runtime.io;
  const parsed = parseArgs(argv, [{ name: 'json' }, { name: 'help', alias: 'h' }]);
  if (flagSet(parsed, 'help')) {
    io.writeOut(`${CONFIG_HELP}
`);
    return 0;
  }
  if (parsed.positionals.length > 0) {
    throw new CliUsageError(`未知 config 子命令：${parsed.positionals[0]}（支持 test/set/import/show）`);
  }
  const store = createRuntimeSettings(runtime);
  const snapshot = store.snapshot();
  if (flagSet(parsed, 'json')) {
    io.writeOut(`${JSON.stringify(snapshot, null, 2)}
`);
  } else if (!snapshot.valid) {
    io.writeErr(`错误：settings.json 无效：${sanitizeCliText(snapshot.errors.join('; '), runtime)}
`);
    return 2;
  } else {
    io.writeOut(`配置文件：${sanitizeCliText(store.settingsPath, runtime)}${snapshot.exists ? '' : '（尚未创建）'}
`);
    for (const line of formatSettingsSummary(snapshot.settings, snapshot.roundsConfigured)) {
      io.writeOut(`  ${line}
`);
    }
    io.writeOut(`可用 thinking 挡位：${snapshot.defaults.thinkingLevels.join(', ')}, budget:<n>
`);
  }
  return snapshot.valid ? 0 : 2;
}
