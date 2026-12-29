import path from 'node:path';
import { ModelsConfigSchema, type ModelsConfig } from '@cra2/protocol';
import type { ConfigPaths } from './paths.js';
import { readJsonFile } from './file-io.js';
import { writeModels } from './models.js';
import { formatZodIssues } from './validation.js';

export interface LegacyReadResult {
  sourcePath: string;
  exists: boolean;
  models?: ModelsConfig;
  error?: string;
}

export interface LegacyImportResult extends LegacyReadResult {
  status: 'imported' | 'not_found' | 'exists' | 'invalid';
}

function sanitizeLegacyModelEntry(entry: unknown): unknown {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return entry;
  }
  const record = entry as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ['name', 'thinking', 'temperature']) {
    if (key in record) {
      out[key] = record[key];
    }
  }
  return out;
}

/** Keeps only fields understood by the current schema; unknown legacy fields are dropped. */
function sanitizeLegacyRaw(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return raw;
  }
  const record = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if ('default' in record) {
    out.default = record.default;
  }
  if (record.providers !== undefined) {
    out.providers = Array.isArray(record.providers)
      ? record.providers.map((provider) => {
          if (typeof provider !== 'object' || provider === null || Array.isArray(provider)) {
            return provider;
          }
          const providerRecord = provider as Record<string, unknown>;
          const providerOut: Record<string, unknown> = {};
          for (const key of ['name', 'base_url', 'api_key']) {
            if (key in providerRecord) {
              providerOut[key] = providerRecord[key];
            }
          }
          if (Array.isArray(providerRecord.models)) {
            providerOut.models = providerRecord.models.map(sanitizeLegacyModelEntry);
          } else if (providerRecord.models !== undefined) {
            providerOut.models = providerRecord.models;
          }
          return providerOut;
        })
      : record.providers;
  }
  return out;
}

/**
 * Reads the legacy `~/.cra/models.json` (read-only). Old files may omit
 * `default`; when absent we derive it from the first provider/first model so
 * the new strict schema can accept the migrated config.
 */
export function readLegacyModels(legacyHome: string | undefined): LegacyReadResult {
  if (legacyHome === undefined || legacyHome.trim() === '') {
    return { sourcePath: '', exists: false, error: '无法解析旧配置目录（~/.cra）' };
  }
  const sourcePath = path.join(legacyHome, 'models.json');
  const read = readJsonFile(sourcePath);
  if (!read.exists) {
    return { sourcePath, exists: false };
  }
  if (read.error !== undefined) {
    return { sourcePath, exists: true, error: read.error };
  }
  let raw = read.data;
  if (
    typeof raw === 'object' &&
    raw !== null &&
    !Array.isArray(raw) &&
    typeof (raw as Record<string, unknown>).default !== 'string'
  ) {
    const providers = (raw as Record<string, unknown>).providers;
    if (Array.isArray(providers) && providers.length > 0) {
      const firstProvider = providers[0] as Record<string, unknown> | undefined;
      const firstModels = firstProvider?.models;
      if (typeof firstProvider?.name === 'string' && Array.isArray(firstModels) && firstModels.length > 0) {
        const firstModel = firstModels[0];
        const modelName =
          typeof firstModel === 'string'
            ? firstModel
            : typeof firstModel === 'object' && firstModel !== null
              ? (firstModel as Record<string, unknown>).name
              : undefined;
        if (typeof modelName === 'string' && modelName !== '') {
          raw = { ...(raw as Record<string, unknown>), default: `${firstProvider.name}/${modelName}` };
        }
      }
    }
  }
  const parsed = ModelsConfigSchema.safeParse(sanitizeLegacyRaw(raw));
  if (!parsed.success) {
    return { sourcePath, exists: true, error: formatZodIssues(parsed.error) };
  }
  return { sourcePath, exists: true, models: parsed.data };
}

/**
 * Imports legacy `~/.cra/models.json` into the new data directory without
 * modifying the legacy directory. Existing new config is kept unless
 * `overwrite` is explicitly true (backup is still created before replace).
 */
export function importLegacyConfig(
  paths: ConfigPaths,
  options: { overwrite?: boolean } = {},
): LegacyImportResult {
  const read = readLegacyModels(paths.legacyHome);
  if (!read.exists) {
    return { ...read, status: 'not_found' };
  }
  if (read.error !== undefined || read.models === undefined) {
    return { ...read, status: 'invalid' };
  }
  if (options.overwrite !== true) {
    const existing = readJsonFile(paths.modelsPath);
    if (existing.exists) {
      return { ...read, status: 'exists' };
    }
  }
  try {
    writeModels(paths, read.models);
  } catch (error) {
    return {
      ...read,
      status: 'invalid',
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return { ...read, status: 'imported' };
}
