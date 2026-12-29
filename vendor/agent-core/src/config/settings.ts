import { SettingsSchema, type Settings } from '@cra2/protocol';
import { ConfigError } from './errors.js';
import { readJsonFile, writeJsonFileAtomic } from './file-io.js';
import type { ConfigPaths } from './paths.js';
import { formatZodIssues } from './validation.js';

export interface SettingsLoadResult {
  settings: Settings;
  exists: boolean;
  valid: boolean;
  errors: string[];
}

/**
 * Loads `settings.json`. Missing or invalid files fall back to schema defaults
 * and report the error; they are never silently overwritten on read.
 */
export function loadSettings(paths: ConfigPaths): SettingsLoadResult {
  const read = readJsonFile(paths.settingsPath);
  if (!read.exists) {
    return { settings: SettingsSchema.parse({}), exists: false, valid: true, errors: [] };
  }
  if (read.error !== undefined) {
    return {
      settings: SettingsSchema.parse({}),
      exists: true,
      valid: false,
      errors: [`${paths.settingsPath}: ${read.error}`],
    };
  }
  const parsed = SettingsSchema.safeParse(read.data);
  if (!parsed.success) {
    return {
      settings: SettingsSchema.parse({}),
      exists: true,
      valid: false,
      errors: [`${paths.settingsPath}: ${formatZodIssues(parsed.error)}`],
    };
  }
  return { settings: parsed.data, exists: true, valid: true, errors: [] };
}

function parseSettingsOrThrow(input: unknown): Settings {
  const parsed = SettingsSchema.safeParse(input);
  if (!parsed.success) {
    throw new ConfigError(`settings.json 校验失败：${formatZodIssues(parsed.error)}`, 'invalid_settings');
  }
  return parsed.data;
}

/**
 * Validates and atomically writes `settings.json` (previous file kept as
 * `.bak`). Only explicitly provided fields are persisted so schema defaults do
 * not mask environment fallbacks (e.g. `CRA2_EXEC_TIMEOUT`).
 */
export function writeSettings(paths: ConfigPaths, input: unknown): Settings {
  const settings = parseSettingsOrThrow(input);
  if (!isPlainObject(input)) {
    throw new ConfigError('settings 写入必须是对象', 'invalid_settings');
  }
  writeJsonFileAtomic(paths.settingsPath, input);
  return settings;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Deep-merges a partial settings patch onto the current valid raw file (or an
 * empty object when missing), then validates and writes.
 */
export function updateSettings(paths: ConfigPaths, patch: unknown): Settings {
  if (!isPlainObject(patch)) {
    throw new ConfigError('settings 更新必须是对象', 'invalid_settings');
  }
  const loaded = loadSettings(paths);
  if (loaded.exists && !loaded.valid) {
    throw new ConfigError(
      `settings.json 已损坏且无法解析，拒绝静默覆盖（请先修复）：${loaded.errors.join('; ')}`,
      'invalid_settings',
    );
  }
  const raw = readJsonFile(paths.settingsPath);
  const current: Record<string, unknown> =
    raw.exists && raw.error === undefined && isPlainObject(raw.data) ? { ...raw.data } : {};
  const candidate: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    const existing = candidate[key];
    candidate[key] = isPlainObject(existing) && isPlainObject(value) ? { ...existing, ...value } : value;
  }
  return writeSettings(paths, candidate);
}
