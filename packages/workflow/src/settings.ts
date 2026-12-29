import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { KNOWN_THINKING_LEVELS, ModelsConfigSchema, type ModelsConfig } from '@cra2/protocol';
import { DEFAULT_ROUNDS_CONFIG, validateRoundsConfig, type RoundsConfig } from './rounds.js';
import { readJsonFileSafe, redactSecrets, writeJsonAtomic } from './records.js';

/**
 * H2 settings validation shared by Web and CLI (Design §14): thinking levels
 * inherit the vendored core table, rounds follow §6.3/§14 constraints
 * (0 ≤ default ≤ limit ≤ 20; absent uses built-in 3/10), permission modes are
 * ask/auto/full. Invalid config is rejected with a repair hint, never clamped.
 */

export const H2_PERMISSION_MODES = ['ask', 'auto', 'full'] as const;
export type H2PermissionMode = (typeof H2_PERMISSION_MODES)[number];

export const H2_THINKING_LEVELS = [...KNOWN_THINKING_LEVELS] as const;

const BUDGET_THINKING_PATTERN = /^budget:(\d+)$/;

/** Validates a thinking selector against the shared table (known levels or `budget:<n>`). */
export function validateThinkingSelector(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 64) {
    throw new SettingsValidationError(
      'invalid_thinking',
      `thinking 必须是非空挡位名；可用挡位：${KNOWN_THINKING_LEVELS.join(', ')}, budget:<n>`,
    );
  }
  const trimmed = value.trim();
  if ((KNOWN_THINKING_LEVELS as readonly string[]).includes(trimmed)) return trimmed;
  const budget = BUDGET_THINKING_PATTERN.exec(trimmed);
  if (budget !== null) {
    const amount = Number(budget[1]);
    if (Number.isSafeInteger(amount) && amount > 0) return trimmed;
  }
  throw new SettingsValidationError(
    'invalid_thinking',
    `未知 thinking 挡位 ${JSON.stringify(trimmed)}；可用挡位：${KNOWN_THINKING_LEVELS.join(', ')}, budget:<n>`,
  );
}

export type SettingsErrorCode =
  | 'invalid_settings'
  | 'invalid_rounds_config'
  | 'invalid_thinking'
  | 'corrupt_settings';

export class SettingsValidationError extends Error {
  readonly code: SettingsErrorCode;
  constructor(code: SettingsErrorCode, message: string) {
    super(message);
    this.name = 'SettingsValidationError';
    this.code = code;
  }
}

const SettingsFileSchema = z.strictObject({
  modelRef: z.string().trim().min(1).max(200).optional(),
  thinking: z.string().min(1).max(64).optional(),
  rounds: z.unknown().optional(),
  permissionMode: z.enum(H2_PERMISSION_MODES).optional(),
  disableExec: z.boolean().optional(),
  parallelReview: z.boolean().optional(),
  severeOnly: z.boolean().optional(),
  contextTokenBudget: z.number().int().min(1024).max(1_000_000).optional(),
  memory: z.strictObject({ enabled: z.boolean() }).optional(),
  compaction: z.strictObject({ threshold: z.number().gt(0).lte(1) }).optional(),
  command: z.strictObject({ timeoutMs: z.number().int().min(1).max(600_000) }).optional(),
});

export type StoredH2Settings = z.infer<typeof SettingsFileSchema>;

export interface EffectiveSettings {
  modelRef?: string;
  thinking?: string;
  rounds: RoundsConfig;
  permissionMode: H2PermissionMode;
  disableExec: boolean;
  parallelReview: boolean;
  severeOnly: boolean;
  contextTokenBudget?: number;
  memory: { enabled: boolean };
  compaction: { threshold: number };
  command: { timeoutMs: number };
}

export const DEFAULT_EFFECTIVE_SETTINGS: EffectiveSettings = {
  rounds: DEFAULT_ROUNDS_CONFIG,
  permissionMode: 'ask',
  disableExec: false,
  parallelReview: false,
  severeOnly: false,
  memory: { enabled: true },
  compaction: { threshold: 0.8 },
  command: { timeoutMs: 120_000 },
};

export interface SettingsSnapshot {
  readonly settings: EffectiveSettings;
  readonly roundsConfigured: boolean;
  readonly exists: boolean;
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly defaults: {
    readonly rounds: RoundsConfig;
    readonly permissionMode: H2PermissionMode;
    readonly permissionModes: readonly H2PermissionMode[];
    readonly thinkingLevels: readonly string[];
    readonly disableExec: boolean;
  };
}

export interface LegacyImportResult {
  readonly sourceFound: boolean;
  readonly models: {
    readonly status: 'not_found' | 'imported' | 'already_imported' | 'conflict' | 'invalid';
    readonly conflicts: readonly string[];
  };
  readonly settings: {
    readonly status:
      | 'not_found'
      | 'imported'
      | 'already_imported'
      | 'partial'
      | 'conflict'
      | 'invalid';
    readonly importedKeys: readonly string[];
    readonly conflicts: readonly string[];
  };
}

export interface SettingsStoreOptions {
  readonly rootDir: string;
  /** Legacy `~/.crw` directory (tests inject a temp directory). */
  readonly legacyHome?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

interface ParsedSettings {
  readonly raw: StoredH2Settings;
  readonly effective: EffectiveSettings;
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const where = issue.path.length > 0 ? `${issue.path.map(String).join('.')}: ` : '';
      return `${where}${issue.message}`;
    })
    .join('; ');
}

function parseSettingsCandidate(input: unknown): ParsedSettings {
  if (!isPlainObject(input)) {
    throw new SettingsValidationError('invalid_settings', 'settings 必须是 JSON 对象');
  }
  const parsed = SettingsFileSchema.safeParse(input);
  if (!parsed.success) {
    throw new SettingsValidationError(
      'invalid_settings',
      `settings 校验失败：${formatZodIssues(parsed.error)}`,
    );
  }
  const raw = parsed.data;
  let rounds: RoundsConfig = DEFAULT_ROUNDS_CONFIG;
  if (raw.rounds !== undefined) {
    try {
      rounds = validateRoundsConfig(raw.rounds);
    } catch (error) {
      throw new SettingsValidationError(
        'invalid_rounds_config',
        `${error instanceof Error ? error.message : String(error)}；请修正 settings.json 的 rounds（0 ≤ default ≤ limit ≤ 20，或删除该字段使用默认 3/10）`,
      );
    }
  }
  const thinking = raw.thinking === undefined ? undefined : validateThinkingSelector(raw.thinking);
  const normalizedRaw: StoredH2Settings = { ...raw };
  if (raw.rounds !== undefined) normalizedRaw.rounds = rounds;
  if (thinking !== undefined) normalizedRaw.thinking = thinking;
  const effective: EffectiveSettings = {
    ...DEFAULT_EFFECTIVE_SETTINGS,
    rounds,
    permissionMode: raw.permissionMode ?? DEFAULT_EFFECTIVE_SETTINGS.permissionMode,
    disableExec: raw.disableExec ?? DEFAULT_EFFECTIVE_SETTINGS.disableExec,
    parallelReview: raw.parallelReview ?? DEFAULT_EFFECTIVE_SETTINGS.parallelReview,
    severeOnly: raw.severeOnly ?? DEFAULT_EFFECTIVE_SETTINGS.severeOnly,
    memory: raw.memory ?? DEFAULT_EFFECTIVE_SETTINGS.memory,
    compaction: raw.compaction ?? DEFAULT_EFFECTIVE_SETTINGS.compaction,
    command: raw.command ?? DEFAULT_EFFECTIVE_SETTINGS.command,
    ...(raw.modelRef !== undefined ? { modelRef: raw.modelRef } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(raw.contextTokenBudget !== undefined
      ? { contextTokenBudget: raw.contextTokenBudget }
      : {}),
  };
  return { raw: normalizedRaw, effective };
}

function sanitizeLegacyModelEntry(entry: unknown): unknown {
  if (!isPlainObject(entry)) return entry;
  const out: Record<string, unknown> = {};
  for (const key of ['name', 'thinking', 'temperature']) {
    if (key in entry) out[key] = entry[key];
  }
  return out;
}

function sanitizeLegacyModelsRaw(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out: Record<string, unknown> = {};
  if ('default' in raw) out.default = raw.default;
  if (raw.providers !== undefined) {
    out.providers = Array.isArray(raw.providers)
      ? raw.providers.map((provider) => {
          if (!isPlainObject(provider)) return provider;
          const providerOut: Record<string, unknown> = {};
          for (const key of ['name', 'base_url', 'api_key']) {
            if (key in provider) providerOut[key] = provider[key];
          }
          if (Array.isArray(provider.models)) {
            providerOut.models = provider.models.map(sanitizeLegacyModelEntry);
          } else if (provider.models !== undefined) {
            providerOut.models = provider.models;
          }
          return providerOut;
        })
      : raw.providers;
  }
  return out;
}

function prepareLegacyModels(raw: unknown): { readonly ok: true; readonly value: ModelsConfig } | { readonly ok: false; readonly error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: '旧 models.json 必须是 JSON 对象' };
  }
  let candidate: Record<string, unknown> = { ...raw };
  if (typeof candidate.default !== 'string' || candidate.default.trim() === '') {
    const providers = candidate.providers;
    if (Array.isArray(providers) && providers.length > 0) {
      const first = providers[0];
      if (isPlainObject(first) && typeof first.name === 'string' && Array.isArray(first.models) && first.models.length > 0) {
        const firstModel = first.models[0];
        const modelName =
          typeof firstModel === 'string'
            ? firstModel
            : isPlainObject(firstModel) && typeof firstModel.name === 'string'
              ? firstModel.name
              : undefined;
        if (modelName !== undefined && modelName.length > 0) {
          candidate = { ...candidate, default: `${first.name}/${modelName}` };
        }
      }
    }
  }
  const sanitized = sanitizeLegacyModelsRaw(candidate);
  if (
    isPlainObject(sanitized) &&
    typeof sanitized.default === 'string' &&
    Array.isArray(sanitized.providers)
  ) {
    const separator = sanitized.default.indexOf('/');
    if (separator > 0 && separator < sanitized.default.length - 1) {
      const providerName = sanitized.default.slice(0, separator);
      const modelName = sanitized.default.slice(separator + 1);
      sanitized.providers = sanitized.providers.map((provider) => {
        if (
          isPlainObject(provider) &&
          provider.name === providerName &&
          (provider.models === undefined ||
            (Array.isArray(provider.models) && provider.models.length === 0))
        ) {
          return { ...provider, models: [modelName] };
        }
        return provider;
      });
    }
  }
  const parsed = ModelsConfigSchema.safeParse(sanitized);
  if (!parsed.success) {
    return { ok: false, error: `旧 models.json 校验失败：${redactSecrets(formatZodIssues(parsed.error))}` };
  }
  return { ok: true, value: parsed.data };
}

function sameModelsConfig(left: ModelsConfig, right: ModelsConfig): boolean {
  return stableJson(left) === stableJson(right);
}

/**
 * Reads and validates `settings.json` under the data directory. Writes are
 * atomic; invalid existing files are reported but never silently overwritten.
 */
export class SettingsStore {
  readonly rootDir: string;
  readonly settingsPath: string;
  readonly modelsPath: string;
  private readonly legacyHome: string;

  constructor(options: SettingsStoreOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.settingsPath = path.join(this.rootDir, 'settings.json');
    this.modelsPath = path.join(this.rootDir, 'models.json');
    this.legacyHome = path.resolve(options.legacyHome ?? path.join(os.homedir(), '.crw'));
  }

  private readRawFile(): {
    readonly exists: boolean;
    readonly raw: unknown;
    readonly error?: string;
  } {
    const read = readJsonFileSafe<unknown>(this.settingsPath);
    if (read.ok) return { exists: true, raw: read.data };
    if (read.missing) return { exists: false, raw: {} };
    return { exists: true, raw: undefined, error: read.error ?? 'settings.json 无法解析' };
  }

  /** Returns the effective settings snapshot without throwing on invalid files. */
  snapshot(): SettingsSnapshot {
    const file = this.readRawFile();
    const base = {
      defaults: {
        rounds: DEFAULT_ROUNDS_CONFIG,
        permissionMode: 'ask' as const,
        permissionModes: H2_PERMISSION_MODES,
        thinkingLevels: H2_THINKING_LEVELS,
        disableExec: false,
      },
    };
    if (!file.exists) {
      return {
        ...base,
        settings: DEFAULT_EFFECTIVE_SETTINGS,
        roundsConfigured: false,
        exists: false,
        valid: true,
        errors: [],
      };
    }
    if (file.error !== undefined) {
      return {
        ...base,
        settings: DEFAULT_EFFECTIVE_SETTINGS,
        roundsConfigured: false,
        exists: true,
        valid: false,
        errors: [`settings.json 解析失败：${file.error}`],
      };
    }
    try {
      const parsed = parseSettingsCandidate(file.raw);
      return {
        ...base,
        settings: parsed.effective,
        roundsConfigured: parsed.raw.rounds !== undefined,
        exists: true,
        valid: true,
        errors: [],
      };
    } catch (error) {
      return {
        ...base,
        settings: DEFAULT_EFFECTIVE_SETTINGS,
        roundsConfigured: false,
        exists: true,
        valid: false,
        errors: [error instanceof Error ? error.message : String(error)],
      };
    }
  }

  /** Returns effective settings, throwing when the stored file is corrupt/invalid. */
  readStrict(): EffectiveSettings {
    const snapshot = this.snapshot();
    if (!snapshot.valid) {
      throw new SettingsValidationError(
        'corrupt_settings',
        `settings.json 无效，拒绝静默覆盖（请修复后重试）：${snapshot.errors.join('; ')}`,
      );
    }
    return snapshot.settings;
  }

  /**
   * Applies a partial settings patch (`null` clears an optional key), validates
   * with the shared semantics and atomically writes the result.
   */
  update(patch: unknown): SettingsSnapshot {
    if (!isPlainObject(patch)) {
      throw new SettingsValidationError('invalid_settings', 'settings 更新必须是 JSON 对象');
    }
    const file = this.readRawFile();
    if (file.error !== undefined) {
      throw new SettingsValidationError(
        'corrupt_settings',
        `settings.json 无法解析，拒绝静默覆盖（请先修复）：${file.error}`,
      );
    }
    if (file.exists) {
      const existing = this.snapshot();
      if (!existing.valid) {
        throw new SettingsValidationError(
          'corrupt_settings',
          `settings.json 无效，拒绝静默覆盖（请先修复）：${existing.errors.join('; ')}`,
        );
      }
    }
    const current = isPlainObject(file.raw) ? { ...file.raw } : {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) {
        delete current[key];
      } else {
        current[key] = value;
      }
    }
    const parsed = parseSettingsCandidate(current);
    fs.mkdirSync(this.rootDir, { recursive: true });
    writeJsonAtomic(this.settingsPath, parsed.raw);
    return this.snapshot();
  }

  /**
   * Idempotently imports legacy `~/.crw/models.json` and `settings.json`.
   * Existing target values win and conflicts are listed; runs/sessions are
   * never copied and secret values never appear in the result.
   */
  importLegacy(): LegacyImportResult {
    const legacyModels = path.join(this.legacyHome, 'models.json');
    const legacySettings = path.join(this.legacyHome, 'settings.json');
    const sourceFound = fs.existsSync(legacyModels) || fs.existsSync(legacySettings);
    const targetSnapshot = this.snapshot();
    if (targetSnapshot.exists && !targetSnapshot.valid) {
      // Never partially import into a corrupt target: refuse the whole import
      // before any file write so models/settings stay consistent.
      return {
        sourceFound,
        models: fs.existsSync(legacyModels)
          ? { status: 'conflict', conflicts: ['目标 settings.json 无效，未导入 models.json'] }
          : { status: 'not_found', conflicts: [] },
        settings: fs.existsSync(legacySettings)
          ? { status: 'invalid', importedKeys: [], conflicts: ['目标 settings.json 无效，拒绝合并'] }
          : { status: 'not_found', importedKeys: [], conflicts: [] },
      };
    }

    let models: LegacyImportResult['models'];
    if (!fs.existsSync(legacyModels)) {
      models = { status: 'not_found', conflicts: [] };
    } else {
      const legacyRead = readJsonFileSafe<unknown>(legacyModels);
      const targetRead = readJsonFileSafe<unknown>(this.modelsPath);
      const targetExists = !targetRead.missing;
      const targetParsed =
        targetRead.ok ? ModelsConfigSchema.safeParse(targetRead.data) : undefined;
      const legacyPrepared = legacyRead.ok
        ? prepareLegacyModels(legacyRead.data)
        : ({ ok: false, error: `旧 models.json 无法解析：${redactSecrets(legacyRead.error ?? '解析失败')}` } as const);
      if (!legacyPrepared.ok) {
        models = {
          status: targetExists ? 'conflict' : 'invalid',
          conflicts: [
            targetExists
              ? `${legacyPrepared.error}；已保留目标值（未覆盖）`
              : legacyPrepared.error,
          ],
        };
      } else if (!targetExists) {
        fs.mkdirSync(this.rootDir, { recursive: true });
        writeJsonAtomic(this.modelsPath, legacyPrepared.value);
        try {
          fs.chmodSync(this.modelsPath, 0o600);
        } catch {
          // Best-effort permission tightening on platforms without chmod.
        }
        models = { status: 'imported', conflicts: [] };
      } else if (targetParsed === undefined || !targetParsed.success) {
        models = {
          status: 'conflict',
          conflicts: ['目标 models.json 无效或无法解析，已保留目标文件（未覆盖）'],
        };
      } else if (sameModelsConfig(targetParsed.data, legacyPrepared.value)) {
        models = { status: 'already_imported', conflicts: [] };
      } else {
        const target = targetParsed.data;
        const legacy = legacyPrepared.value;
        const conflicts: string[] = [];
        if (target.default !== legacy.default) {
          conflicts.push('default: 与目标 models.json 不同，保留目标值');
        }
        const targetNames = new Set(target.providers.map((provider) => provider.name));
        const addedProviders = [];
        for (const provider of legacy.providers) {
          const existing = target.providers.find((item) => item.name === provider.name);
          if (existing !== undefined) {
            if (stableJson(existing) !== stableJson(provider)) {
              conflicts.push(`providers.${provider.name}: 与目标 models.json 同名供应商配置不同，保留目标值`);
            }
            continue;
          }
          if (targetNames.has(provider.name)) {
            conflicts.push(`providers.${provider.name}: 名称冲突，保留目标值`);
            continue;
          }
          addedProviders.push(provider);
        }
        let merged = false;
        if (addedProviders.length > 0) {
          const candidate = {
            default: target.default,
            providers: [...target.providers, ...addedProviders],
          };
          const mergedParsed = ModelsConfigSchema.safeParse(candidate);
          if (mergedParsed.success) {
            writeJsonAtomic(this.modelsPath, mergedParsed.data);
            try {
              fs.chmodSync(this.modelsPath, 0o600);
            } catch {
              // Best-effort permission tightening on platforms without chmod.
            }
            merged = true;
          } else {
            conflicts.push(`models.json 合并校验失败：${redactSecrets(formatZodIssues(mergedParsed.error))}`);
          }
        }
        models =
          conflicts.length > 0
            ? { status: 'conflict', conflicts }
            : merged
              ? { status: 'imported', conflicts: [] }
              : { status: 'already_imported', conflicts: [] };
      }
    }

    let settings: LegacyImportResult['settings'];
    if (!fs.existsSync(legacySettings)) {
      settings = { status: 'not_found', importedKeys: [], conflicts: [] };
    } else {
      const legacyRead = readJsonFileSafe<unknown>(legacySettings);
      if (!legacyRead.ok || !isPlainObject(legacyRead.data)) {
        settings = { status: 'invalid', importedKeys: [], conflicts: ['旧 settings.json 无法解析，已跳过'] };
      } else {
        const targetFile = this.readRawFile();
        const conflicts: string[] = [];
        const importedKeys: string[] = [];
        const candidate: Record<string, unknown> = {};
        if (targetFile.error !== undefined) {
          settings = {
            status: 'invalid',
            importedKeys: [],
            conflicts: ['目标 settings.json 无法解析，拒绝合并'],
          };
        } else {
          if (isPlainObject(targetFile.raw)) Object.assign(candidate, targetFile.raw);
          const knownKeys = Object.keys(SettingsFileSchema.shape);
          for (const [key, rawValue] of Object.entries(legacyRead.data)) {
            if (!knownKeys.includes(key)) {
              conflicts.push(`${key}: 不支持的旧设置项，已忽略`);
              continue;
            }
            if (key === 'modelRef' && typeof rawValue === 'string' && rawValue.trim().length === 0) {
              continue;
            }
            try {
              parseSettingsCandidate({ [key]: rawValue });
            } catch (error) {
              conflicts.push(
                `${key}: 旧值不合法（${redactSecrets(error instanceof Error ? error.message : String(error))}）`,
              );
              continue;
            }
            if (key in candidate) {
              if (stableJson(candidate[key]) !== stableJson(rawValue)) {
                conflicts.push(`${key}: 目标已有不同值，保留目标值`);
              }
              continue;
            }
            candidate[key] = rawValue;
            importedKeys.push(key);
          }
          if (importedKeys.length > 0) {
            const parsed = parseSettingsCandidate(candidate);
            fs.mkdirSync(this.rootDir, { recursive: true });
            writeJsonAtomic(this.settingsPath, parsed.raw);
          }
          const status: LegacyImportResult['settings']['status'] =
            importedKeys.length > 0 && conflicts.length > 0
              ? 'partial'
              : importedKeys.length > 0
                ? 'imported'
                : conflicts.length > 0
                  ? 'conflict'
                  : 'already_imported';
          settings = { status, importedKeys, conflicts };
        }
      }
    }

    return { sourceFound, models, settings };
  }
}

/** Convenience helper for creating a `SettingsStore` rooted at the data directory. */
export function createSettingsStore(options: SettingsStoreOptions): SettingsStore {
  return new SettingsStore(options);
}
