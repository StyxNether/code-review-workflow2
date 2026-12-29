import path from 'node:path';
import {
  createServerContext,
  type RunningServer,
  type ServerContext,
  type ServerOptions,
} from '@crw2/server';
import {
  SettingsStore,
  type CoreRuntimePort,
} from '@crw2/workflow';
import type { CliIo } from './io.js';
import { resolveAppHome, resolveLegacyHome, resolveWebDistDir } from './paths.js';

export interface CliRunOptions {
  /** Complete IO adapter (tests pass createMemoryIo().io; default uses process stdio). */
  readonly io?: CliIo;
  /** Injected CoreRuntimePort (tests/eval); production builds the real vendored core. */
  readonly core?: CoreRuntimePort;
  readonly legacyHome?: string;
  readonly webDistDir?: string;
  readonly signal?: AbortSignal;
  readonly onServerStarted?: (server: RunningServer) => void | Promise<void>;
  readonly evalCasesDir?: string;
  readonly silentLogger?: boolean;
}

export interface CliRuntime {
  readonly io: CliIo;
  readonly options: CliRunOptions;
  readonly appHome: string;
  readonly legacyHome: string;
  readonly webDistDir?: string;
}

/** Creates the shared CLI runtime (paths resolved once per invocation). */
export function createRuntime(io: CliIo, options: CliRunOptions): CliRuntime {
  const appHome = resolveAppHome(io.env, io.cwd, io.homeDir);
  const legacyHome = resolveLegacyHome(io.homeDir, options.legacyHome);
  const webDistDir = options.webDistDir ?? resolveWebDistDir();
  return {
    io,
    options,
    appHome,
    legacyHome,
    ...(webDistDir !== undefined ? { webDistDir } : {}),
  };
}

export function serverOptionsForRuntime(
  runtime: CliRuntime,
  interactionMode: 'interactive' | 'non_interactive' = 'non_interactive',
): ServerOptions {
  return {
    appHome: runtime.appHome,
    env: runtime.io.env,
    legacyHome: runtime.legacyHome,
    ...(runtime.options.core !== undefined ? { core: runtime.options.core } : {}),
    ...(runtime.webDistDir !== undefined ? { webDistDir: runtime.webDistDir } : {}),
    clock: () => runtime.io.now(),
    interactionMode,
    logger: { info: () => undefined, error: () => undefined },
  };
}

/** Opens the shared server/workflow context and always closes it afterwards. */
export async function withServerContext<T>(
  runtime: CliRuntime,
  fn: (ctx: ServerContext) => Promise<T> | T,
): Promise<T> {
  const ctx = await createServerContext(serverOptionsForRuntime(runtime));
  try {
    return await fn(ctx);
  } finally {
    await ctx.close();
  }
}

export function createRuntimeSettings(runtime: CliRuntime): SettingsStore {
  return new SettingsStore({ rootDir: runtime.appHome, legacyHome: runtime.legacyHome });
}

/** Joins paths for display relative to the repo/cwd when possible. */
export function displayPath(filePath: string, cwd: string): string {
  const relative = path.relative(cwd, filePath);
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative)
    ? relative
    : filePath;
}
