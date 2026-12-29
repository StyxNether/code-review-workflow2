import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Resolves the H2 data directory: CRW2_HOME or ~/.crw2 (Design §14). */
export function resolveAppHome(env: Record<string, string | undefined>, cwd: string, homeDir: string): string {
  const raw = env.CRW2_HOME?.trim();
  if (raw !== undefined && raw.length > 0) {
    return path.resolve(cwd, raw);
  }
  return path.resolve(homeDir, '.crw2');
}

/** Resolves the legacy Python data directory (~/.crw); read-only import source. */
export function resolveLegacyHome(homeDir: string, override?: string): string {
  if (override !== undefined && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  return path.resolve(homeDir, '.crw');
}

/** Repository root resolved from this module (works from src and dist). */
export function resolveRepoRoot(): string {
  return path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
}

/** Default eval fixture directory: <repo>/eval/cases. */
export function defaultEvalCasesDir(): string {
  return path.join(resolveRepoRoot(), 'eval', 'cases');
}

/** Built web dist directory when present (server falls back to 503 otherwise). */
export function resolveWebDistDir(): string | undefined {
  const candidate = path.resolve(fileURLToPath(new URL('../../web/dist', import.meta.url)));
  return existsSync(path.join(candidate, 'index.html')) ? candidate : undefined;
}
