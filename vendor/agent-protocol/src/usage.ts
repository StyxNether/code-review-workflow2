import { z } from 'zod';

/**
 * Normalized usage for one model call.
 * `cachedTokens` is optional on purpose: when the provider omits cache data it
 * stays undefined and is never coerced to 0.
 */
export const CallUsageSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cachedTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  cacheHitRate: z.number().min(0).max(1).optional(),
  providerRaw: z.record(z.string(), z.unknown()).optional(),
});
export type CallUsage = z.infer<typeof CallUsageSchema>;

export const ModelUsageSummarySchema = z.strictObject({
  calls: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cachedTokens: z.number().int().nonnegative().optional(),
  /**
   * Sum of inputTokens over calls that reported cachedTokens: the denominator
   * for cacheHitRate (unknown-cache calls never dilute the hit rate).
   */
  cachedInputTokens: z.number().int().nonnegative().optional(),
  cacheHitRate: z.number().min(0).max(1).optional(),
});
export type ModelUsageSummary = z.infer<typeof ModelUsageSummarySchema>;

export const UsageSummarySchema = z.strictObject({
  calls: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cachedTokens: z.number().int().nonnegative().optional(),
  /** Sum of inputTokens over calls that reported cachedTokens (rate denominator). */
  cachedInputTokens: z.number().int().nonnegative().optional(),
  cacheHitRate: z.number().min(0).max(1).optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  byModel: z.record(z.string(), ModelUsageSummarySchema).optional(),
});
export type UsageSummary = z.infer<typeof UsageSummarySchema>;
