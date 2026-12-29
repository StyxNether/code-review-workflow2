import path from 'node:path';
import { ConfigError } from './errors.js';

export const DEFAULT_ENV_PREFIX = 'CRA2';
export const DEFAULT_APP_HOME_NAME = '.cra2';

export type EnvRecord = Record<string, string | undefined>;

export interface ResolveConfigPathsOptions {
  /** Injected environment; core never reads `process.env` directly. */
  env?: EnvRecord;
  /** Prefix for all config env vars (default `CRA2`). */
  envPrefix?: string;
  /** Injected user home directory (used when `CRA2_HOME` is not set). */
  homeDir?: string;
  /** Legacy data directory (default `~/.cra`). */
  legacyHome?: string;
}

export interface ConfigPaths {
  appHome: string;
  dataDir: string;
  modelsPath: string;
  settingsPath: string;
  envVarsPath: string;
  legacyHome?: string;
}

/** Legacy env prefix used only for transitional fallbacks (`CRA2` -> `CRA`). */
export function legacyEnvPrefix(envPrefix: string): string {
  return envPrefix.length > 1 && envPrefix.endsWith('2') ? envPrefix.slice(0, -1) : envPrefix;
}

/** Reads a non-blank env value from an injected environment record. */
export function envValue(env: EnvRecord | undefined, name: string): string | undefined {
  const raw = env?.[name];
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

function envBool(env: EnvRecord | undefined, name: string): boolean {
  const raw = envValue(env, name)?.toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

/** Legacy `CRA_*` fallbacks and the shared key var can be explicitly disabled. */
export function isLegacyImportDisabled(env: EnvRecord | undefined, envPrefix: string): boolean {
  return envBool(env, `${envPrefix}_DISABLE_LEGACY_IMPORT`);
}

function resolveHomeDir(env: EnvRecord | undefined, homeDir: string | undefined): string | undefined {
  if (homeDir !== undefined && homeDir.trim() !== '') {
    return path.resolve(homeDir);
  }
  const fromEnv = envValue(env, 'HOME') ?? envValue(env, 'USERPROFILE');
  return fromEnv === undefined ? undefined : path.resolve(fromEnv);
}

/**
 * Resolves the data directory from injected `env`/`homeDir`.
 * `CRA2_HOME` (or `<envPrefix>_HOME`) wins over `<home>/.cra2`.
 */
export function resolveConfigPaths(options: ResolveConfigPathsOptions = {}): ConfigPaths {
  const envPrefix = options.envPrefix ?? DEFAULT_ENV_PREFIX;
  const homeOverride = envValue(options.env, `${envPrefix}_HOME`);
  const homeDir = resolveHomeDir(options.env, options.homeDir);
  const defaultHomeName =
    envPrefix === DEFAULT_ENV_PREFIX ? DEFAULT_APP_HOME_NAME : `.${envPrefix.toLowerCase()}`;
  const appHome =
    homeOverride !== undefined
      ? path.resolve(homeOverride)
      : homeDir !== undefined
        ? path.resolve(homeDir, defaultHomeName)
        : undefined;
  if (appHome === undefined) {
    throw new ConfigError(
      `无法解析数据目录：请设置 ${envPrefix}_HOME 或传入 homeDir。`,
      'invalid_env',
    );
  }

  let legacyHome: string | undefined;
  if (options.legacyHome !== undefined && options.legacyHome.trim() !== '') {
    legacyHome = path.resolve(options.legacyHome);
  } else if (homeDir !== undefined) {
    legacyHome = path.resolve(homeDir, '.cra');
  } else if (path.basename(appHome) === defaultHomeName) {
    legacyHome = path.resolve(path.dirname(appHome), '.cra');
  }

  return {
    appHome,
    dataDir: appHome,
    modelsPath: path.join(appHome, 'models.json'),
    settingsPath: path.join(appHome, 'settings.json'),
    envVarsPath: path.join(appHome, 'env-vars.json'),
    legacyHome,
  };
}
