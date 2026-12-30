import path from 'node:path';
import {
  ConfigSnapshotSchema,
  ConfigWriteRequestSchema,
  ModelsConfigSchema,
  OnboardingRequestSchema,
  type ConfigSnapshot,
  type ModelsConfig,
  type ModelEntry,
  type ProviderConfig,
  type Settings,
  type OnboardingRequest,
  type ProviderPreset,
  type ProviderPresetModel,
} from '@cra2/protocol';
import { ConfigError } from './errors.js';
import { readJsonFile } from './file-io.js';
import {
  EnvVarNameSchema,
  loadEnvVars,
  saveEnvVars,
  type EnvVarEntry,
} from './env-vars.js';
import { importLegacyConfig, type LegacyImportResult } from './legacy.js';
import { loadModels, resolveModelsWrite, toModelsView, writeModels } from './models.js';
import {
  DEFAULT_ENV_PREFIX,
  envValue,
  isLegacyImportDisabled,
  legacyEnvPrefix,
  type ConfigPaths,
  type EnvRecord,
} from './paths.js';
import {
  PROVIDER_PRESETS,
  findPreset,
  findPresetModel,
  findUniquePresetModel,
  providerEnvVar,
  providerEnvVarChain,
} from './presets.js';
import { loadSettings, updateSettings, writeSettings } from './settings.js';
import { formatZodIssues } from './validation.js';

export const DEFAULT_MODEL_NAME = 'deepseek-flash';
export const DEFAULT_BASE_URL = 'https://api.deepseek.com';
export const DEFAULT_MAX_CONTEXT_TOKENS = 100_000;
/** Provider namespace used by `modelRef` values resolved from env fallback. */
export const ENV_FALLBACK_PROVIDER_NAME = 'Environment';
export const LEGACY_KEY_ENV = 'SE_CodeAgent';
export const LEGACY_DISABLE_IMPORT_ENV_SUFFIX = 'DISABLE_LEGACY_IMPORT';

/** Resolved connection parameters for one model call (contains the key; not for API responses). */
export interface ResolvedModel {
  provider: string | null;
  model: string;
  modelRef: string;
  baseUrl: string;
  apiKey: string;
  /** Effective thinking selector, or undefined when the model has no thinking config. */
  thinking?: string;
  /** Explicit per-model temperature override; undefined means apply default policy. */
  temperature?: number;
  /** Model metadata hints resolved from the model entry or matching preset. */
  contextWindow?: number;
  /** Optional default output-token cap passed to the model client. */
  maxOutputTokens?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
  /** Whether the model is reasoning/thinking-capable (affects default temperature). */
  reasoning: boolean;
  keySource: 'inline' | 'env' | 'legacy';
  envVar?: string;
}

export interface ApiKeyResolution {
  apiKey: string;
  source: 'inline' | 'env' | 'legacy';
  envVar?: string;
}

export interface ModelResolutionOptions {
  /** Explicit `Provider/model` reference. */
  modelRef?: string;
  /** Explicit `--provider` override. */
  provider?: string;
  /** Explicit `--model` override. */
  model?: string;
  /** Explicit thinking selector override. */
  thinking?: string;
}

export interface EnvVarWriterPort {
  set(name: string, value: string): void | Promise<void>;
  remove(name: string): void | Promise<void>;
}

export interface ConfigServiceOptions {
  /** Data root directory (already resolved from CRA2_HOME / ~/.cra2 by caller). */
  appHome: string;
  /** Prefix for config env vars (default `CRA2`). */
  envPrefix?: string;
  /** Injected environment (default empty). Never mutated from process.env. */
  env?: EnvRecord;
  /** Injected home directory used to locate legacy `~/.cra` when legacyHome is omitted. */
  homeDir?: string;
  /** Legacy data directory override (default `<homeDir>/.cra`). */
  legacyHome?: string;
  /** Optional data directory override (defaults to appHome). */
  dataDir?: string;
  /** Injected clock for timestamps (default system clock). */
  clock?: () => Date;
  /** Optional OS-level env persistence hooks for env-stored API keys. */
  envWriter?: EnvVarWriterPort;
}

export interface SetEnvApiKeyOptions {
  /** Defaults to the provider's canonical env var; validated as a shell identifier. */
  envVar?: string;
  /** Override protection: allow replacing a pre-existing non-registered env var. */
  overwrite?: boolean;
}

export interface SetEnvApiKeyResult {
  envVar: string;
  setAt: string;
  persisted: boolean;
}

export interface OnboardingResult {
  /** Masked configuration snapshot; never contains a plaintext API key. */
  config: ConfigSnapshot;
  envVar?: string;
  envPersisted?: boolean;
}

export interface ConfigService {
  readonly paths: ConfigPaths;
  readonly envPrefix: string;
  readonly presets: readonly ProviderPreset[];
  readSettings(): ReturnType<typeof loadSettings>;
  writeSettings(input: unknown): Settings;
  updateSettings(patch: unknown): Settings;
  readModels(): ReturnType<typeof loadModels>;
  writeModels(input: unknown): ModelsConfig;
  writeModelsWithKeySemantics(request: unknown): ModelsConfig;
  writeConfig(request: unknown): ConfigSnapshot;
  getSnapshot(): ConfigSnapshot;
  needsOnboarding(): boolean;
  resolveProviderApiKey(providerName: string, inlineKey?: string): ApiKeyResolution | undefined;
  resolveModel(options?: ModelResolutionOptions): ResolvedModel | null;
  setEnvApiKey(
    providerName: string,
    apiKey: string,
    options?: SetEnvApiKeyOptions,
  ): Promise<SetEnvApiKeyResult>;
  listEnvVarRegistrations(): EnvVarEntry[];
  readEnvVars(): ReturnType<typeof loadEnvVars>;
  removeRegisteredEnvVar(name: string): Promise<boolean>;
  completeOnboarding(
    input: unknown,
    options?: { overwriteEnvVar?: boolean },
  ): Promise<OnboardingResult>;
  importLegacy(options?: { overwrite?: boolean }): LegacyImportResult;
  /** `CRA2_EXEC_TIMEOUT` in seconds (legacy `CRA_EXEC_TIMEOUT` fallback), or undefined if unset. */
  getExecTimeoutSeconds(): number | undefined;
  /**
   * `settings.json` `command.timeoutMs` only when explicitly present in the
   * file (schema defaults must not mask `CRA2_EXEC_TIMEOUT`).
   */
  getExplicitCommandTimeoutMs(): number | undefined;
  /** `CRA2_MAX_CONTEXT_TOKENS` (default 100000) — legacy global fallback budget. */
  getMaxContextTokens(): number;
  /**
   * Explicit `CRA2_MAX_CONTEXT_TOKENS` (legacy fallback chain included), or
   * undefined when unset (lets model `context_window` metadata supply the default).
   */
  getExplicitMaxContextTokens(): number | undefined;
  /**
   * Context-window metadata for a `Provider/model` reference (object entry
   * field, or preset hint for legacy shorthand entries / env fallback);
   * undefined when unknown or invalid — never throws for budget resolution.
   */
  getModelContextWindow(modelRef: string): number | undefined;
  /**
   * Default session budget for a model: its `context_window`, capped by an
   * explicitly configured `CRA2_MAX_CONTEXT_TOKENS`; without model metadata it
   * falls back to the explicit env value or 100000. Explicit per-session
   * overrides (`sessions.max_context_tokens`) still take precedence upstream.
   */
  getModelBudget(modelRef: string): number;
  /** `CRA2_PORT` when set (1-65535), otherwise undefined for a random port. */
  getPort(): number | undefined;
}

const REASONING_MODEL_PATTERNS: readonly RegExp[] = [
  /^o[1-9]/i,
  /^gpt-[5-9]/i,
  /^deepseek-(flash|v[3-9]|r[1-9]|reasoner)/i,
  /^kimi-k[2-9]/i,
  /^qwen3/i,
  /^qwen-(plus|flash|max)/i,
  /^glm-[45]/i,
  /^glm-z1/i,
];

/** Name-based reasoning-family detection used for the default temperature policy. */
export function isReasoningModelName(modelName: string): boolean {
  return REASONING_MODEL_PATTERNS.some((pattern) => pattern.test(modelName));
}

const THINKING_DISABLED_LEVELS = new Set(['off', 'disabled', 'none', 'enable-off']);

function isExplicitThinkingEnabled(level: string | undefined): boolean {
  const trimmed = level?.trim();
  return trimmed !== undefined && trimmed !== '' && !THINKING_DISABLED_LEVELS.has(trimmed);
}

function modelEntryName(entry: string | { name: string }): string {
  return typeof entry === 'string' ? entry : entry.name;
}

function modelEntryObject(entry: ModelEntry): Exclude<ModelEntry, string> | undefined {
  return typeof entry === 'string' ? undefined : entry;
}

/**
 * Preset context window for a bare model name (env-fallback refs lose the
 * provider). Unique preset matches win; when several presets share a model
 * name (e.g. glm-5.3 across Z.ai/BigModel presets), accept it only when every
 * match agrees on the window.
 */
function presetContextWindowByName(modelName: string): number | undefined {
  const unique = findUniquePresetModel(modelName);
  if (unique !== undefined) {
    return unique.model.context_window;
  }
  const windows: Array<number | undefined> = [];
  for (const preset of PROVIDER_PRESETS) {
    for (const model of preset.models) {
      if (model.name === modelName) {
        windows.push(model.context_window);
      }
    }
  }
  const first = windows[0];
  if (first === undefined) {
    return undefined;
  }
  return windows.every((window) => window === first) ? first : undefined;
}

class ConfigServiceImpl implements ConfigService {
  readonly paths: ConfigPaths;
  readonly envPrefix: string;
  readonly presets = PROVIDER_PRESETS;
  private readonly env: EnvRecord;
  private readonly clock: () => Date;
  private readonly envWriter?: EnvVarWriterPort;

  constructor(options: ConfigServiceOptions) {
    this.envPrefix = options.envPrefix ?? DEFAULT_ENV_PREFIX;
    const rawAppHome = options.appHome?.trim() ?? '';
    if (rawAppHome === '') {
      throw new ConfigError('appHome 不能为空；请先解析数据目录后再注入核心。', 'invalid_env');
    }
    if (!path.isAbsolute(rawAppHome)) {
      throw new ConfigError(`appHome 必须是绝对路径，得到：${rawAppHome}`, 'invalid_env');
    }
    const appHome = path.resolve(rawAppHome);
    let dataDir = appHome;
    if (options.dataDir !== undefined) {
      const rawDataDir = options.dataDir.trim();
      if (rawDataDir === '' || !path.isAbsolute(rawDataDir)) {
        throw new ConfigError(`dataDir 必须是非空绝对路径，得到：${options.dataDir}`, 'invalid_env');
      }
      dataDir = path.resolve(rawDataDir);
    }
    let legacyHome: string | undefined;
    if (options.legacyHome !== undefined && options.legacyHome.trim() !== '') {
      legacyHome = path.resolve(options.legacyHome.trim());
    } else {
      const rawHomeDir = options.homeDir?.trim();
      const homeDir =
        (rawHomeDir !== undefined && rawHomeDir !== '' ? rawHomeDir : undefined) ??
        envValue(options.env, 'HOME') ??
        envValue(options.env, 'USERPROFILE');
      const defaultHomeName =
        this.envPrefix === DEFAULT_ENV_PREFIX ? '.cra2' : `.${this.envPrefix.toLowerCase()}`;
      if (homeDir !== undefined) {
        legacyHome = path.resolve(homeDir, '.cra');
      } else if (path.basename(appHome) === defaultHomeName) {
        legacyHome = path.resolve(path.dirname(appHome), '.cra');
      }
    }
    this.paths = {
      appHome,
      dataDir,
      modelsPath: path.join(appHome, 'models.json'),
      settingsPath: path.join(appHome, 'settings.json'),
      envVarsPath: path.join(appHome, 'env-vars.json'),
      ...(legacyHome !== undefined ? { legacyHome } : {}),
    };
    this.env = { ...(options.env ?? {}) };
    this.clock = options.clock ?? (() => new Date());
    this.envWriter = options.envWriter;
  }

  private get legacyDisabled(): boolean {
    return isLegacyImportDisabled(this.env, this.envPrefix);
  }

  readSettings(): ReturnType<typeof loadSettings> {
    return loadSettings(this.paths);
  }

  writeSettings(input: unknown): Settings {
    return writeSettings(this.paths, input);
  }

  updateSettings(patch: unknown): Settings {
    return updateSettings(this.paths, patch);
  }

  readModels(): ReturnType<typeof loadModels> {
    return loadModels(this.paths);
  }

  writeModels(input: unknown): ModelsConfig {
    return writeModels(this.paths, input);
  }

  writeModelsWithKeySemantics(request: unknown): ModelsConfig {
    const current = loadModels(this.paths);
    if (current.exists && !current.valid) {
      throw new ConfigError(
        `当前 models.json 无法解析，请先修复或删除后重试：${current.errors.join('; ')}`,
        'invalid_models',
      );
    }
    const models = resolveModelsWrite(request, current.models);
    return writeModels(this.paths, models);
  }

  writeConfig(request: unknown): ConfigSnapshot {
    const parsed = ConfigWriteRequestSchema.safeParse(request);
    if (!parsed.success) {
      throw new ConfigError(`配置写入校验失败：${formatZodIssues(parsed.error)}`, 'invalid_config_write');
    }
    // Validate everything before touching disk so a bad request never partially writes.
    let nextModels: ModelsConfig | null = null;
    if (parsed.data.models !== undefined) {
      const currentModels = loadModels(this.paths);
      if (currentModels.exists && !currentModels.valid) {
        throw new ConfigError(
          `当前 models.json 无法解析，请先修复后再写入：${currentModels.errors.join('; ')}`,
          'invalid_models',
        );
      }
      nextModels = resolveModelsWrite(parsed.data.models, currentModels.models);
    }
    if (parsed.data.settings !== undefined) {
      // Merge the raw patch with existing settings so partial PUT payloads do
      // not silently reset unspecified fields back to schema defaults.
      const rawSettings =
        typeof request === 'object' && request !== null
          ? (request as Record<string, unknown>).settings
          : undefined;
      this.updateSettings(rawSettings);
    }
    if (parsed.data.models !== undefined && nextModels !== null) {
      writeModels(this.paths, nextModels);
    }
    return this.getSnapshot();
  }

  resolveProviderApiKey(providerName: string, inlineKey?: string): ApiKeyResolution | undefined {
    const inline = inlineKey?.trim();
    if (inline !== undefined && inline !== '') {
      return { apiKey: inline, source: 'inline' };
    }
    const chain = providerEnvVarChain(providerName, this.envPrefix);
    const primary = chain[0];
    if (primary !== undefined) {
      const value = envValue(this.env, primary);
      if (value !== undefined) {
        return { apiKey: value, source: 'env', envVar: primary };
      }
    }
    if (this.legacyDisabled) {
      return undefined;
    }
    for (const legacyVar of chain.slice(1)) {
      const value = envValue(this.env, legacyVar);
      if (value !== undefined) {
        return { apiKey: value, source: 'legacy', envVar: legacyVar };
      }
    }
    const shared = envValue(this.env, LEGACY_KEY_ENV);
    if (shared !== undefined) {
      return { apiKey: shared, source: 'legacy', envVar: LEGACY_KEY_ENV };
    }
    return undefined;
  }

  private resolveFromProvider(
    providers: readonly ProviderConfig[],
    providerName: string,
    requestedModel: string | undefined,
    overrides: { thinking?: string },
  ): ResolvedModel {
    const provider = providers.find((candidate) => candidate.name === providerName);
    if (provider === undefined) {
      const available = providers.map((candidate) => candidate.name).join(', ');
      throw new ConfigError(
        `供应商 "${providerName}" 未配置${available ? `（可用：${available}）` : ''}。`,
        'unknown_provider',
      );
    }
    const modelNames = provider.models.map(modelEntryName);
    let modelName = requestedModel;
    if (modelName === undefined) {
      modelName = modelNames[0];
    }
    if (modelName === undefined) {
      throw new ConfigError(`供应商 "${providerName}" 的模型清单为空。`, 'unknown_model');
    }
    if (!modelNames.includes(modelName)) {
      throw new ConfigError(
        `模型 "${modelName}" 不在供应商 "${providerName}" 的清单内（${modelNames.join(', ')}）。`,
        'unknown_model',
      );
    }
    const entry = provider.models.find((model) => modelEntryName(model) === modelName);
    if (entry === undefined) {
      throw new ConfigError(`供应商 "${providerName}" 缺少模型 "${modelName}"。`, 'unknown_model');
    }
    const key = this.resolveProviderApiKey(providerName, provider.api_key);
    if (key === undefined) {
      const primary = providerEnvVar(providerName, this.envPrefix);
      throw new ConfigError(
        `供应商 "${providerName}" 未配置 API key：models.json 无 api_key，环境变量 ${primary} 也未设置。`,
        'missing_key',
      );
    }
    const entryObject = modelEntryObject(entry);
    const presetModel = findPresetModel(providerName, modelName);
    // Preset hints only fill fields for legacy shorthand string entries; an
    // object entry is explicit, so clearing thinking/max_output_tokens in the
    // UI is not silently overridden by the preset.
    const presetDefaults = typeof entry === 'string' ? presetModel : undefined;
    const thinking =
      overrides.thinking?.trim() ||
      entryObject?.thinking?.selected ||
      presetDefaults?.thinking?.selected;
    const reasoning =
      entryObject?.thinking !== undefined ||
      presetDefaults?.thinking !== undefined ||
      isReasoningModelName(modelName) ||
      isExplicitThinkingEnabled(overrides.thinking);
    const temperature = entryObject?.temperature ?? presetDefaults?.temperature;
    const contextWindow = entryObject?.context_window ?? presetDefaults?.context_window;
    const maxOutputTokens = entryObject?.max_output_tokens ?? presetDefaults?.max_output_tokens;
    const supportsTools = entryObject?.supports_tools ?? presetDefaults?.supports_tools;
    const supportsVision = entryObject?.supports_vision ?? presetDefaults?.supports_vision;
    return {
      provider: provider.name,
      model: modelName,
      modelRef: `${provider.name}/${modelName}`,
      baseUrl: provider.base_url,
      apiKey: key.apiKey,
      ...(thinking !== undefined && thinking !== '' ? { thinking } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(supportsTools !== undefined ? { supportsTools } : {}),
      ...(supportsVision !== undefined ? { supportsVision } : {}),
      reasoning,
      keySource: key.source,
      ...(key.envVar !== undefined ? { envVar: key.envVar } : {}),
    };
  }

  resolveModel(options: ModelResolutionOptions = {}): ResolvedModel | null {
    const loaded = loadModels(this.paths);
    if (loaded.exists && !loaded.valid) {
      throw new ConfigError(
        `models.json 无法解析：${loaded.errors.join('; ')}`,
        'invalid_models',
      );
    }
    const models = loaded.models;
    const overrides = { thinking: options.thinking };

    if (models !== null) {
      if (options.modelRef !== undefined) {
        const slash = options.modelRef.indexOf('/');
        if (slash <= 0 || slash === options.modelRef.length - 1) {
          throw new ConfigError(
            `modelRef 必须为 "Provider/model" 格式，得到 "${options.modelRef}"。`,
            'unknown_model',
          );
        }
        const providerName = options.modelRef.slice(0, slash);
        const modelName = options.modelRef.slice(slash + 1);
        return this.resolveFromProvider(models.providers, providerName, modelName, overrides);
      }
      if (options.provider !== undefined) {
        return this.resolveFromProvider(models.providers, options.provider, options.model, overrides);
      }
      if (options.model !== undefined) {
        const owners = models.providers
          .filter((provider) => provider.models.some((model) => modelEntryName(model) === options.model))
          .map((provider) => provider.name);
        if (owners.length > 1) {
          throw new ConfigError(
            `模型 "${options.model}" 存在于多个供应商（${owners.join(', ')}），请同时指定 provider。`,
            'ambiguous_model',
          );
        }
        const owner = owners[0];
        if (owner === undefined) {
          throw new ConfigError(
            `模型 "${options.model}" 不在任何已配置供应商的清单内。`,
            'unknown_model',
          );
        }
        return this.resolveFromProvider(models.providers, owner, options.model, overrides);
      }
      const slash = models.default.indexOf('/');
      if (slash <= 0 || slash === models.default.length - 1) {
        throw new ConfigError(
          `models.json 的 default 必须为 "Provider/model" 格式，得到 "${models.default}"。`,
          'invalid_models',
        );
      }
      return this.resolveFromProvider(
        models.providers,
        models.default.slice(0, slash),
        models.default.slice(slash + 1),
        overrides,
      );
    }

    return this.resolveEnvFallback(options);
  }

  /**
   * Env fallback path (no models.json): CRA2_MODEL / CRA2_BASE_URL /
   * CRA2_<PROVIDER>_API_KEY. The provider is inferred from a unique preset
   * model name (e.g. gpt-5 -> OpenAI) or from an explicit provider/modelRef;
   * unknown models default to the DeepSeek env chain and base URL.
   */
  private resolveEnvFallback(options: ModelResolutionOptions): ResolvedModel | null {
    const overrides = { thinking: options.thinking };
    let requestedProvider: string | undefined;
    let requestedModel = options.model;
    if (options.modelRef !== undefined) {
      const slash = options.modelRef.indexOf('/');
      if (slash <= 0 || slash === options.modelRef.length - 1) {
        throw new ConfigError(
          `modelRef 必须为 "Provider/model" 格式，得到 "${options.modelRef}"。`,
          'unknown_model',
        );
      }
      requestedProvider = options.modelRef.slice(0, slash);
      requestedModel = options.modelRef.slice(slash + 1);
    } else if (options.provider !== undefined) {
      requestedProvider = options.provider;
    }

    let providerName: string;
    let modelName: string;
    let defaultBaseUrl: string;
    let presetModel: ProviderPresetModel | undefined;

    if (requestedProvider !== undefined) {
      const preset = findPreset(requestedProvider);
      if (preset === undefined) {
        throw new ConfigError(
          `models.json 不存在，且 "${requestedProvider}" 不是内置预设；请先完成配置引导。`,
          'unknown_provider',
        );
      }
      providerName = preset.name;
      modelName = requestedModel ?? preset.models[0]?.name ?? DEFAULT_MODEL_NAME;
      defaultBaseUrl = preset.base_url;
      presetModel = preset.models.find((model) => model.name === modelName);
    } else {
      const legacyPrefix = legacyEnvPrefix(this.envPrefix);
      const envModel =
        envValue(this.env, `${this.envPrefix}_MODEL`) ??
        (this.legacyDisabled ? undefined : envValue(this.env, `${legacyPrefix}_MODEL`));
      modelName = requestedModel ?? envModel ?? DEFAULT_MODEL_NAME;
      const unique = findUniquePresetModel(modelName);
      providerName = unique?.preset.name ?? 'DeepSeek';
      defaultBaseUrl = unique?.preset.base_url ?? DEFAULT_BASE_URL;
      presetModel = unique?.model;
    }

    const key = this.resolveProviderApiKey(providerName);
    if (key === undefined) {
      return null;
    }
    const legacyPrefix = legacyEnvPrefix(this.envPrefix);
    const envBaseUrl =
      envValue(this.env, `${this.envPrefix}_BASE_URL`) ??
      (this.legacyDisabled ? undefined : envValue(this.env, `${legacyPrefix}_BASE_URL`));
    const baseUrl = envBaseUrl ?? defaultBaseUrl;
    const thinking = overrides.thinking?.trim() || presetModel?.thinking?.selected;
    const reasoning =
      presetModel?.thinking !== undefined ||
      isReasoningModelName(modelName) ||
      isExplicitThinkingEnabled(overrides.thinking);
    return {
      provider: null,
      model: modelName,
      modelRef: `${ENV_FALLBACK_PROVIDER_NAME}/${modelName}`,
      baseUrl,
      apiKey: key.apiKey,
      ...(thinking !== undefined && thinking !== '' ? { thinking } : {}),
      ...(presetModel?.temperature !== undefined ? { temperature: presetModel.temperature } : {}),
      ...(presetModel?.context_window !== undefined
        ? { contextWindow: presetModel.context_window }
        : {}),
      ...(presetModel?.max_output_tokens !== undefined
        ? { maxOutputTokens: presetModel.max_output_tokens }
        : {}),
      ...(presetModel?.supports_tools !== undefined
        ? { supportsTools: presetModel.supports_tools }
        : {}),
      ...(presetModel?.supports_vision !== undefined
        ? { supportsVision: presetModel.supports_vision }
        : {}),
      reasoning,
      keySource: key.source,
      ...(key.envVar !== undefined ? { envVar: key.envVar } : {}),
    };
  }

  needsOnboarding(): boolean {
    const loaded = loadModels(this.paths);
    if (!loaded.exists || !loaded.valid || loaded.models === null) {
      return true;
    }
    try {
      return this.resolveModel() === null;
    } catch {
      return true;
    }
  }

  getSnapshot(): ConfigSnapshot {
    const settingsResult = loadSettings(this.paths);
    const modelsResult = loadModels(this.paths);
    const errors = [...settingsResult.errors, ...modelsResult.errors];
    let needs = modelsResult.models === null;
    if (modelsResult.models !== null) {
      try {
        needs = this.resolveModel() === null;
      } catch (error) {
        needs = true;
        if (error instanceof ConfigError && !errors.includes(error.message)) {
          errors.push(error.message);
        }
      }
    }
    const snapshot: ConfigSnapshot = {
      settings: settingsResult.settings,
      models:
        modelsResult.models === null
          ? null
          : toModelsView(modelsResult.models, (provider) =>
              this.resolveProviderApiKey(provider.name, provider.api_key),
            ),
      needs_onboarding: needs,
      data_dir: this.paths.dataDir,
      config_errors: errors,
    };
    return ConfigSnapshotSchema.parse(snapshot);
  }

  readEnvVars(): ReturnType<typeof loadEnvVars> {
    return loadEnvVars(this.paths);
  }

  listEnvVarRegistrations(): EnvVarEntry[] {
    return this.readEnvVars().entries;
  }

  private timestamp(): string {
    return this.clock().toISOString();
  }

  async setEnvApiKey(
    providerName: string,
    apiKey: string,
    options: SetEnvApiKeyOptions = {},
  ): Promise<SetEnvApiKeyResult> {
    const trimmedKey = apiKey.trim();
    if (trimmedKey === '') {
      throw new ConfigError('API key 不能为空。', 'invalid_env');
    }
    const envVar = options.envVar ?? providerEnvVar(providerName, this.envPrefix);
    if (!EnvVarNameSchema.safeParse(envVar).success) {
      throw new ConfigError(`环境变量名 "${envVar}" 不合法。`, 'env_var_invalid');
    }
    if (this.envWriter === undefined) {
      throw new ConfigError(
        '未注入环境变量写入器，无法将 key 持久化到环境变量；请改用明文存储或由调用方提供 envWriter。',
        'env_var_invalid',
      );
    }
    const registry = loadEnvVars(this.paths);
    if (registry.exists && !registry.valid) {
      throw new ConfigError(
        `env-vars.json 无法解析，拒绝继续以避免覆盖未知变量：${registry.errors.join('; ')}`,
        'env_var_invalid',
      );
    }
    const registered = registry.entries.some((entry) => entry.name === envVar);
    const existing = envValue(this.env, envVar);
    if (
      !registered &&
      existing !== undefined &&
      existing !== trimmedKey &&
      options.overwrite !== true
    ) {
      throw new ConfigError(
        `环境变量 ${envVar} 已存在且不是本程序写入的；默认不覆盖。请显式允许覆盖或改用明文存储。`,
        'env_var_exists',
      );
    }
    const previousValue = this.env[envVar];
    await this.envWriter.set(envVar, trimmedKey);
    this.env[envVar] = trimmedKey;
    const setAt = this.timestamp();
    const nextEntries = registry.entries.filter((entry) => entry.name !== envVar);
    nextEntries.push({ name: envVar, set_at: setAt });
    try {
      saveEnvVars(this.paths, nextEntries);
    } catch (error) {
      if (previousValue === undefined) {
        delete this.env[envVar];
      } else {
        this.env[envVar] = previousValue;
      }
      try {
        await this.envWriter.remove(envVar);
      } catch {
        // Best-effort rollback; surface the original registry write error.
      }
      throw error;
    }
    return { envVar, setAt, persisted: true };
  }

  async removeRegisteredEnvVar(name: string): Promise<boolean> {
    if (!EnvVarNameSchema.safeParse(name).success) {
      throw new ConfigError(`环境变量名 "${name}" 不合法。`, 'env_var_invalid');
    }
    const registry = loadEnvVars(this.paths);
    if (registry.exists && !registry.valid) {
      throw new ConfigError(
        `env-vars.json 无法解析，无法确认登记项：${registry.errors.join('; ')}`,
        'env_var_invalid',
      );
    }
    const entries = registry.entries;
    if (!entries.some((entry) => entry.name === name)) {
      return false;
    }
    if (this.envWriter === undefined) {
      throw new ConfigError(
        '未注入环境变量清理器，无法清除已登记的环境变量。',
        'env_var_invalid',
      );
    }
    await this.envWriter.remove(name);
    delete this.env[name];
    saveEnvVars(
      this.paths,
      entries.filter((entry) => entry.name !== name),
    );
    return true;
  }

  async completeOnboarding(
    input: unknown,
    options: { overwriteEnvVar?: boolean } = {},
  ): Promise<OnboardingResult> {
    const parsed = OnboardingRequestSchema.safeParse(input);
    if (!parsed.success) {
      throw new ConfigError(
        `引导配置校验失败：${formatZodIssues(parsed.error)}`,
        'invalid_onboarding',
      );
    }
    const request: OnboardingRequest = parsed.data;
    const envStorage = request.api_key_storage === 'env';
    const provider: ProviderConfig = {
      name: request.provider.name,
      base_url: request.provider.base_url,
      ...(envStorage ? {} : { api_key: request.provider.api_key }),
      models: request.provider.models,
    };
    const models = ModelsConfigSchema.parse({
      default: request.default,
      providers: [provider],
    });

    let envVar: string | undefined;
    let envPersisted: boolean | undefined;
    if (envStorage) {
      const stored = await this.setEnvApiKey(request.provider.name, request.provider.api_key, {
        overwrite: options.overwriteEnvVar === true,
      });
      envVar = stored.envVar;
      envPersisted = stored.persisted;
    }
    writeModels(this.paths, models);
    if (request.permission_mode !== undefined) {
      updateSettings(this.paths, { permissionMode: request.permission_mode });
    }
    return {
      config: this.getSnapshot(),
      ...(envVar !== undefined ? { envVar, envPersisted } : {}),
    };
  }

  importLegacy(options?: { overwrite?: boolean }): LegacyImportResult {
    return importLegacyConfig(this.paths, options);
  }

  private envInt(suffix: string, min: number, max?: number): number | undefined {
    const names = [
      `${this.envPrefix}_${suffix}`,
      ...(this.legacyDisabled ? [] : [`${legacyEnvPrefix(this.envPrefix)}_${suffix}`]),
    ];
    for (const name of names) {
      const raw = envValue(this.env, name);
      if (raw === undefined) {
        continue;
      }
      if (!/^-?[0-9]+$/.test(raw)) {
        throw new ConfigError(
          `环境变量 ${name} 必须是整数，当前值：${JSON.stringify(raw)}。`,
          'invalid_env',
        );
      }
      const value = Number.parseInt(raw, 10);
      if (value < min || (max !== undefined && value > max)) {
        const range = max !== undefined ? `${min}–${max}` : `>= ${min}`;
        throw new ConfigError(
          `环境变量 ${name} 超出允许范围（${range}），当前值：${value}。`,
          'invalid_env',
        );
      }
      return value;
    }
    return undefined;
  }

  getExecTimeoutSeconds(): number | undefined {
    return this.envInt('EXEC_TIMEOUT', 1);
  }

  getExplicitCommandTimeoutMs(): number | undefined {
    const read = readJsonFile(this.paths.settingsPath);
    if (!read.exists || read.error !== undefined) {
      return undefined;
    }
    const data = read.data;
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return undefined;
    }
    const command = (data as Record<string, unknown>).command;
    if (typeof command !== 'object' || command === null || Array.isArray(command)) {
      return undefined;
    }
    const timeoutMs = (command as Record<string, unknown>).timeoutMs;
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      return Math.floor(timeoutMs);
    }
    return undefined;
  }

  getMaxContextTokens(): number {
    return this.getExplicitMaxContextTokens() ?? DEFAULT_MAX_CONTEXT_TOKENS;
  }

  getExplicitMaxContextTokens(): number | undefined {
    return this.envInt('MAX_CONTEXT_TOKENS', 1);
  }

  getModelContextWindow(modelRef: string): number | undefined {
    const slash = modelRef.indexOf('/');
    if (slash <= 0 || slash === modelRef.length - 1) {
      return undefined;
    }
    const providerName = modelRef.slice(0, slash);
    const modelName = modelRef.slice(slash + 1);
    const loaded = loadModels(this.paths);
    // Corrupt models.json cannot back a budget: mirror resolveModel's rejection
    // by treating it as unknown instead of silently falling back to presets.
    if (loaded.exists && !loaded.valid) {
      return undefined;
    }
    if (loaded.models !== null) {
      const provider = loaded.models.providers.find((candidate) => candidate.name === providerName);
      if (provider !== undefined) {
        const entry = provider.models.find((model) => modelEntryName(model) === modelName);
        if (entry === undefined) {
          return undefined;
        }
        const entryObject = modelEntryObject(entry);
        // Mirror resolveModel: only legacy shorthand string entries inherit
        // preset metadata; an object entry is explicit (missing means none).
        const presetModel =
          typeof entry === 'string' ? findPresetModel(providerName, modelName) : undefined;
        return entryObject?.context_window ?? presetModel?.context_window;
      }
    } else {
      const preset = findPreset(providerName);
      if (preset !== undefined) {
        return preset.models.find((model) => model.name === modelName)?.context_window;
      }
    }
    // Env-fallback sessions use the `Environment/<model>` namespace; derive
    // preset hints from the model name so their budget honors metadata too.
    if (providerName === ENV_FALLBACK_PROVIDER_NAME) {
      return presetContextWindowByName(modelName);
    }
    return undefined;
  }

  getModelBudget(modelRef: string): number {
    const explicit = this.getExplicitMaxContextTokens();
    const contextWindow = this.getModelContextWindow(modelRef);
    if (contextWindow !== undefined) {
      return explicit !== undefined ? Math.min(contextWindow, explicit) : contextWindow;
    }
    return explicit ?? DEFAULT_MAX_CONTEXT_TOKENS;
  }

  getPort(): number | undefined {
    return this.envInt('PORT', 1, 65_535);
  }
}

/** Creates the configuration service bound to injected paths/env (no global reads). */
export function createConfigService(options: ConfigServiceOptions): ConfigService {
  return new ConfigServiceImpl(options);
}
