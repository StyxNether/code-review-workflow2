import { type CallUsage } from '@cra2/protocol';
import type { CoreOptions, CoreRuntime, CoreRuntimePort } from './core-port-types.js';

/**
 * CoreRuntimePort v1 (Design §9.1/§19): the only boundary through which the
 * workflow package uses the Agent core. LangChain/LangGraph types never cross
 * this interface. H2 owns node orchestration, staging, contracts, persistence
 * and budgets; core owns configuration, LLM access, tools and the single-task
 * agent loop. The fake implementation below is a test double only.
 */

export * from './core-port-types.js';
export * from './fake-core-port.js';

export class CoreUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CoreUnavailableError';
  }
}

const REAL_CORE_REQUIRED_EXPORTS = [
  'createConfigService',
  'createModel',
  'probe',
  'createTaskRuntime',
  'createWorkspace',
] as const;

/**
 * Checks whether the vendored `@cra2/core` exposes the building blocks needed
 * to assemble the v1 runtime (H1 M2–M5). Used by cross-repo contract tests to
 * switch between the fake port and the real core.
 */
export async function probeRealCore(): Promise<{
  readonly available: boolean;
  readonly reason?: string;
  readonly exports: readonly string[];
}> {
  try {
    const mod = (await import('@cra2/core')) as Record<string, unknown>;
    const exports = Object.keys(mod).sort();
    const missing = REAL_CORE_REQUIRED_EXPORTS.filter((name) => typeof mod[name] !== 'function');
    if (missing.length > 0) {
      return {
        available: false,
        reason: `@cra2/core 缺少真实 core 入口（createCore/createConfigService/createTaskRuntime 等）：${missing.join(', ')}；请先同步 H1 里程碑并重跑契约测试`,
        exports,
      };
    }
    return { available: true, exports };
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : String(error),
      exports: [],
    };
  }
}

/**
 * Builds the CoreRuntimePort over the vendored real core (H1 M5): config,
 * LLM, canonical H2 context/permission semantics and an adapted TaskRuntime
 * that plugs H2 tools/permissions/approvals into H1's agent loop without
 * touching H1's storage database (H2 keeps its own SQLite authority).
 */
export async function createCoreRuntimePort(options: CoreOptions): Promise<CoreRuntimePort> {
  const probe = await probeRealCore();
  if (!probe.available) {
    throw new CoreUnavailableError(probe.reason ?? '@cra2/core 真实 core 不可用');
  }
  const { createRealCoreRuntimePort } = await import('./real-core-adapter.js');
  return createRealCoreRuntimePort(options);
}

/** Validates the structural surface of a real core runtime and returns it as a port. */
export function adaptCoreRuntime(core: CoreRuntime): CoreRuntimePort {
  const candidate = core as unknown as Record<string, unknown>;
  for (const key of ['llm', 'tools', 'permission', 'context', 'createTaskRuntime', 'close']) {
    if (candidate[key] === undefined) {
      throw new CoreUnavailableError(`核心运行时缺少端口字段 "${key}"`);
    }
  }
  if (typeof candidate.createTaskRuntime !== 'function') {
    throw new CoreUnavailableError('核心运行时 createTaskRuntime 不是函数');
  }
  return core;
}

/**
 * Parses provider usage objects (snake_case or camelCase) into the protocol
 * `CallUsage` shape via the port boundary. Cache hit rate is derived from
 * cachedTokens / inputTokens when the provider omits it (Design §8.1/§9.1).
 */
export function normalizeCallUsage(raw: unknown): CallUsage {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { inputTokens: 0, outputTokens: 0 };
  }
  const record = raw as Record<string, unknown>;
  const pickNumber = (keys: readonly string[]): number | undefined => {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === 'number' && Number.isFinite(value)) {
        return Math.max(0, Math.trunc(value));
      }
    }
    return undefined;
  };
  const inputTokens =
    pickNumber(['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens']) ?? 0;
  const outputTokens =
    pickNumber(['outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens']) ?? 0;
  const cachedTokens = pickNumber([
    'cachedTokens',
    'cached_tokens',
    'cacheReadInputTokens',
    'cache_read_input_tokens',
    'prompt_cache_hit_tokens',
  ]);
  const reasoningTokens = pickNumber(['reasoningTokens', 'reasoning_tokens']);
  const rawRate = record.cacheHitRate ?? record.cache_hit_rate;
  let cacheHitRate =
    typeof rawRate === 'number' && Number.isFinite(rawRate) && rawRate >= 0 && rawRate <= 1
      ? rawRate
      : undefined;
  if (cacheHitRate === undefined && cachedTokens !== undefined && inputTokens > 0) {
    cacheHitRate = Math.min(1, cachedTokens / inputTokens);
  }
  return {
    inputTokens,
    outputTokens,
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
  };
}
