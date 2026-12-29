import { z } from 'zod';
import { IsoDateTimeSchema } from './common.js';
import { PermissionModeSchema } from './permissions.js';
import { UsageSummarySchema } from './usage.js';

export const SessionStatusSchema = z.enum(['active', 'running', 'idle', 'error']);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const TurnStatusSchema = z.enum(['running', 'completed', 'failed', 'cancelled', 'undone']);
export type TurnStatus = z.infer<typeof TurnStatusSchema>;

export const RunKindSchema = z.enum(['chat', 'review']);
export type RunKind = z.infer<typeof RunKindSchema>;

export const RunStatusSchema = z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted']);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const PlanItemStatusSchema = z.enum(['pending', 'in_progress', 'completed', 'cancelled']);
export type PlanItemStatus = z.infer<typeof PlanItemStatusSchema>;

export const PlanItemSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  status: PlanItemStatusSchema,
});
export type PlanItem = z.infer<typeof PlanItemSchema>;

export const SessionSchema = z.strictObject({
  id: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  title: z.string(),
  modelRef: z.string().min(1),
  permissionMode: PermissionModeSchema,
  status: SessionStatusSchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
  archived: z.boolean(),
  staticPrefixFingerprint: z.string().min(1).optional(),
  contextEpoch: z.number().int().nonnegative(),
});
export type SessionDto = z.infer<typeof SessionSchema>;

export const TurnSchema = z.strictObject({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().min(1).optional(),
  userMessageId: z.string().min(1).optional(),
  clientMessageId: z.string().min(1).optional(),
  status: TurnStatusSchema,
  createdAt: IsoDateTimeSchema,
  finishedAt: IsoDateTimeSchema.optional(),
});
export type TurnDto = z.infer<typeof TurnSchema>;

export const RunErrorSchema = z.strictObject({
  code: z.string().min(1),
  message: z.string().min(1),
  retryable: z.boolean().optional(),
});
export type RunError = z.infer<typeof RunErrorSchema>;

export const RunSchema = z.strictObject({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  kind: RunKindSchema,
  status: RunStatusSchema,
  model: z.string().min(1),
  startedAt: IsoDateTimeSchema,
  finishedAt: IsoDateTimeSchema.optional(),
  usageSummary: UsageSummarySchema.optional(),
  error: RunErrorSchema.optional(),
  permissionMode: PermissionModeSchema,
});
export type RunDto = z.infer<typeof RunSchema>;

/** Per-call usage row (Design §8.3 / §11.1). */
export const CallUsageRecordSchema = z.strictObject({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().min(1).optional(),
  callIndex: z.number().int().nonnegative(),
  model: z.string().min(1),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cachedTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  cacheHitRate: z.number().min(0).max(1).optional(),
  staticPrefixFingerprint: z.string().min(1).optional(),
  requestPrefixFingerprint: z.string().min(1).optional(),
  contextEpoch: z.number().int().nonnegative().optional(),
  durationMs: z.number().nonnegative().optional(),
  finishReason: z.string().min(1).optional(),
  toolCallCount: z.number().int().nonnegative().optional(),
  createdAt: IsoDateTimeSchema,
});
export type CallUsageRecord = z.infer<typeof CallUsageRecordSchema>;

export const ContextSnapshotSchema = z.strictObject({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  epoch: z.number().int().nonnegative(),
  summaryMessageId: z.string().min(1).optional(),
  retainedFromSeq: z.number().int().nonnegative().optional(),
  coversSeqStart: z.number().int().nonnegative(),
  coversSeqEnd: z.number().int().nonnegative(),
  tokensBefore: z.number().int().nonnegative(),
  tokensAfter: z.number().int().nonnegative(),
  summaryTokens: z.number().int().nonnegative(),
  createdAt: IsoDateTimeSchema,
});
export type ContextSnapshotDto = z.infer<typeof ContextSnapshotSchema>;
