import {
  ModelsConfigSchema,
  ModelsConfigWriteSchema,
  type ModelsConfig,
  type ModelsConfigView,
  type ModelsConfigWrite,
  type ProviderConfig,
  type ProviderConfigView,
} from '@cra2/protocol';
import { ConfigError } from './errors.js';
import { readJsonFile, writeJsonFileAtomic } from './file-io.js';
import { maskApiKey } from './key-mask.js';
import type { ConfigPaths } from './paths.js';
import { formatZodIssues } from './validation.js';

export interface ModelsLoadResult {
  models: ModelsConfig | null;
  exists: boolean;
  valid: boolean;
  errors: string[];
}

/** Loads and validates `models.json`; invalid/missing returns null + errors. */
export function loadModels(paths: ConfigPaths): ModelsLoadResult {
  const read = readJsonFile(paths.modelsPath);
  if (!read.exists) {
    return { models: null, exists: false, valid: true, errors: [] };
  }
  if (read.error !== undefined) {
    return { models: null, exists: true, valid: false, errors: [`${paths.modelsPath}: ${read.error}`] };
  }
  const parsed = ModelsConfigSchema.safeParse(read.data);
  if (!parsed.success) {
    return {
      models: null,
      exists: true,
      valid: false,
      errors: [`${paths.modelsPath}: ${formatZodIssues(parsed.error)}`],
    };
  }
  return { models: parsed.data, exists: true, valid: true, errors: [] };
}

/** Validates and atomically writes `models.json` (previous file kept as `.bak`). */
export function writeModels(paths: ConfigPaths, input: unknown): ModelsConfig {
  const parsed = ModelsConfigSchema.safeParse(input);
  if (!parsed.success) {
    throw new ConfigError(`models.json 校验失败：${formatZodIssues(parsed.error)}`, 'invalid_models');
  }
  writeJsonFileAtomic(paths.modelsPath, parsed.data);
  return parsed.data;
}

/**
 * Applies Design §12.2 key-write semantics onto the current models config:
 * `api_key` omitted keeps the stored key, `null` clears it, a non-empty string
 * replaces it. Providers not mentioned keep their existing keys when absent.
 */
export function applyModelsWrite(
  request: ModelsConfigWrite,
  current: ModelsConfig | null,
): ModelsConfig {
  const providers: ProviderConfig[] = request.providers.map((provider) => {
    const existing = current?.providers.find((candidate) => candidate.name === provider.name);
    let apiKey: string | undefined;
    if (provider.api_key === null) {
      apiKey = undefined;
    } else if (typeof provider.api_key === 'string') {
      const trimmed = provider.api_key.trim();
      apiKey = trimmed === '' ? undefined : trimmed;
    } else {
      const existingKey = existing?.api_key?.trim();
      apiKey = existingKey === '' ? undefined : existingKey;
    }
    return {
      name: provider.name,
      base_url: provider.base_url,
      ...(apiKey !== undefined && apiKey !== '' ? { api_key: apiKey } : {}),
      models: provider.models,
    };
  });
  const parsed = ModelsConfigSchema.safeParse({ default: request.default, providers });
  if (!parsed.success) {
    throw new ConfigError(`models.json 校验失败：${formatZodIssues(parsed.error)}`, 'invalid_models');
  }
  return parsed.data;
}

/** Parses an untrusted write request and merges it with the current config. */
export function resolveModelsWrite(request: unknown, current: ModelsConfig | null): ModelsConfig {
  const parsed = ModelsConfigWriteSchema.safeParse(request);
  if (!parsed.success) {
    throw new ConfigError(`配置写入校验失败：${formatZodIssues(parsed.error)}`, 'invalid_config_write');
  }
  return applyModelsWrite(parsed.data, current);
}

export interface ResolvedKeyInfo {
  apiKey: string;
}

/**
 * Public view: never exposes plaintext API keys, only mask + presence flag.
 * An optional resolver lets the config service reflect env-provided keys too.
 */
export function toModelsView(
  models: ModelsConfig,
  resolveKey?: (provider: ProviderConfig) => ResolvedKeyInfo | undefined,
): ModelsConfigView {
  const providers: ProviderConfigView[] = models.providers.map((provider) => {
    const resolved = resolveKey
      ? resolveKey(provider)
      : typeof provider.api_key === 'string' && provider.api_key.trim() !== ''
        ? { apiKey: provider.api_key.trim() }
        : undefined;
    const apiKey = resolved?.apiKey.trim() ?? '';
    const masked = apiKey === '' ? '' : maskApiKey(apiKey);
    return {
      name: provider.name,
      base_url: provider.base_url,
      models: provider.models,
      has_api_key: masked !== '',
      ...(masked !== '' ? { api_key_masked: masked } : {}),
    };
  });
  return { default: models.default, providers };
}
