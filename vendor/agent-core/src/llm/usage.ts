import { CallUsageSchema, type CallUsage } from '@cra2/protocol';

type RecordLike = Record<string, unknown>;

function isRecord(value: unknown): value is RecordLike {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return value;
  }
  return undefined;
}

function readPath(source: unknown, keys: readonly string[]): unknown {
  let current: unknown = source;
  for (const key of keys) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[key];
  }
  return current;
}

function nonNegativeIntAt(source: unknown, keys: readonly string[]): number | undefined {
  return nonNegativeInt(readPath(source, keys));
}

function buildUsage(input: {
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  cachedTokens: number | undefined;
  reasoningTokens: number | undefined;
  raw: unknown;
}): CallUsage | undefined {
  if (input.inputTokens === undefined && input.outputTokens === undefined) {
    return undefined;
  }
  const inputTokens = input.inputTokens ?? 0;
  const outputTokens = input.outputTokens ?? 0;
  const cacheHitRate =
    input.cachedTokens !== undefined && inputTokens > 0
      ? Math.min(1, input.cachedTokens / inputTokens)
      : undefined;
  const usage: CallUsage = {
    inputTokens,
    outputTokens,
    ...(input.cachedTokens !== undefined ? { cachedTokens: input.cachedTokens } : {}),
    ...(input.reasoningTokens !== undefined ? { reasoningTokens: input.reasoningTokens } : {}),
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
    ...(isRecord(input.raw) ? { providerRaw: input.raw } : {}),
  };
  const parsed = CallUsageSchema.safeParse(usage);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Parses provider usage objects (OpenAI-compatible, DeepSeek, Kimi, ...).
 * Unknown cache fields stay undefined; they are never coerced to 0.
 */
export function parseCallUsage(rawUsage: unknown): CallUsage | undefined {
  if (!isRecord(rawUsage)) {
    return undefined;
  }
  const inputTokens = nonNegativeInt(rawUsage.prompt_tokens) ?? nonNegativeInt(rawUsage.input_tokens);
  const outputTokens =
    nonNegativeInt(rawUsage.completion_tokens) ?? nonNegativeInt(rawUsage.output_tokens);

  // Priority (Design §5.3): prompt_tokens_details.cached_tokens, then
  // DeepSeek prompt_cache_hit_tokens / prompt_cache_miss_tokens, then
  // optional provider adapters (top-level cached_tokens).
  let cachedTokens = nonNegativeIntAt(rawUsage, ['prompt_tokens_details', 'cached_tokens']);
  if (cachedTokens === undefined) {
    cachedTokens = nonNegativeInt(rawUsage.prompt_cache_hit_tokens);
  }
  if (cachedTokens === undefined) {
    const miss = nonNegativeInt(rawUsage.prompt_cache_miss_tokens);
    if (miss !== undefined && inputTokens !== undefined && inputTokens >= miss) {
      cachedTokens = inputTokens - miss;
    }
  }
  if (cachedTokens === undefined) {
    cachedTokens = nonNegativeInt(rawUsage.cached_tokens);
  }

  const reasoningTokens =
    nonNegativeIntAt(rawUsage, ['completion_tokens_details', 'reasoning_tokens']) ??
    nonNegativeIntAt(rawUsage, ['output_tokens_details', 'reasoning_tokens']) ??
    nonNegativeInt(rawUsage.reasoning_tokens);

  return buildUsage({
    inputTokens,
    outputTokens,
    cachedTokens,
    reasoningTokens,
    raw: rawUsage,
  });
}

/**
 * Parses LangChain `usage_metadata` (mapped shape) as a fallback when raw
 * provider usage is unavailable.
 */
export function parseUsageMetadata(usageMetadata: unknown): CallUsage | undefined {
  if (!isRecord(usageMetadata)) {
    return undefined;
  }
  return buildUsage({
    inputTokens: nonNegativeInt(usageMetadata.input_tokens),
    outputTokens: nonNegativeInt(usageMetadata.output_tokens),
    cachedTokens: nonNegativeIntAt(usageMetadata, ['input_token_details', 'cache_read']),
    reasoningTokens: nonNegativeIntAt(usageMetadata, ['output_token_details', 'reasoning']),
    raw: usageMetadata,
  });
}

/**
 * Extracts CallUsage from a LangChain AI message / chunk-like object.
 * Prefers raw provider usage (`response_metadata.usage`) because it retains
 * vendor-specific cache fields, and falls back to `usage_metadata`.
 */
export function parseMessageUsage(message: unknown): CallUsage | undefined {
  if (!isRecord(message)) {
    return undefined;
  }
  const rawUsage = readPath(message, ['response_metadata', 'usage']);
  const fromRaw = parseCallUsage(rawUsage);
  if (fromRaw !== undefined) {
    // Enrich missing cache/reasoning fields from LangChain's mapped metadata.
    const mapped = parseUsageMetadata(message.usage_metadata);
    if (mapped === undefined) {
      return fromRaw;
    }
    if (fromRaw.cachedTokens === undefined && mapped.cachedTokens !== undefined) {
      return buildUsage({
        inputTokens: fromRaw.inputTokens,
        outputTokens: fromRaw.outputTokens,
        cachedTokens: mapped.cachedTokens,
        reasoningTokens: fromRaw.reasoningTokens ?? mapped.reasoningTokens,
        raw: rawUsage,
      });
    }
    if (fromRaw.reasoningTokens === undefined && mapped.reasoningTokens !== undefined) {
      return buildUsage({
        inputTokens: fromRaw.inputTokens,
        outputTokens: fromRaw.outputTokens,
        cachedTokens: fromRaw.cachedTokens,
        reasoningTokens: mapped.reasoningTokens,
        raw: rawUsage,
      });
    }
    return fromRaw;
  }
  const mapped = parseUsageMetadata(message.usage_metadata);
  if (mapped !== undefined) {
    return mapped;
  }
  // Some streamed aggregation chunks only carry `response_metadata` directly.
  const directRaw = readPath(message, ['response_metadata']);
  return parseCallUsage(directRaw);
}
