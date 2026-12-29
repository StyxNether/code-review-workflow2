import {
  EnvVarEntrySchema,
  EnvVarNameSchema,
  EnvVarsFileSchema,
  type EnvVarEntry,
  type EnvVarsFile,
} from '@cra2/protocol';
import type { ConfigPaths } from './paths.js';
import { readJsonFile, writeJsonFileAtomic } from './file-io.js';
import { formatZodIssues } from './validation.js';

export { EnvVarEntrySchema, EnvVarNameSchema, EnvVarsFileSchema };
export type { EnvVarEntry, EnvVarsFile };

export interface EnvVarsLoadResult {
  entries: EnvVarEntry[];
  exists: boolean;
  valid: boolean;
  errors: string[];
}

/** Missing file = empty registry; corrupt/invalid file = empty registry + errors. */
export function loadEnvVars(paths: ConfigPaths): EnvVarsLoadResult {
  const read = readJsonFile(paths.envVarsPath);
  if (!read.exists) {
    return { entries: [], exists: false, valid: true, errors: [] };
  }
  if (read.error !== undefined) {
    return { entries: [], exists: true, valid: false, errors: [`${paths.envVarsPath}: ${read.error}`] };
  }
  const parsed = EnvVarsFileSchema.safeParse(read.data);
  if (!parsed.success) {
    return {
      entries: [],
      exists: true,
      valid: false,
      errors: [`${paths.envVarsPath}: ${formatZodIssues(parsed.error)}`],
    };
  }
  return { entries: parsed.data.env_vars, exists: true, valid: true, errors: [] };
}

export function saveEnvVars(paths: ConfigPaths, entries: readonly EnvVarEntry[]): void {
  const payload: EnvVarsFile = { env_vars: [...entries] };
  writeJsonFileAtomic(paths.envVarsPath, payload);
}
