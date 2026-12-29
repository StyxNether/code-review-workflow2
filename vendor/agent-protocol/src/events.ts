import { z } from 'zod';
import { IsoDateTimeSchema } from './common.js';
import { MemoryScopeSchema } from './memory.js';
import { MessageRoleSchema, ToolCallSchema } from './messages.js';
import {
  ApprovalDecisionSchema,
  ApprovalPreviewSchema,
  ApprovalRiskSchema,
  ApprovalStatusSchema,
  PermissionModeSchema,
} from './permissions.js';
import { PlanItemSchema, RunErrorSchema, RunKindSchema } from './session.js';
import { CallUsageSchema, UsageSummarySchema } from './usage.js';

/** Durable events persisted to `events` with a per-session monotonic `seq`. */
export const DURABLE_EVENT_TYPES = [
  'session.updated',
  'session.model_changed',
  'permission.mode_changed',
  'turn.started',
  'turn.undone',
  'run.started',
  'run.completed',
  'run.failed',
  'run.cancelled',
  'message.completed',
  'tool.started',
  'tool.completed',
  'approval.requested',
  'approval.resolved',
  'plan.updated',
  'status.updated',
  'memory.updated',
  'usage.updated',
  'context.compacted',
  'cache.prefix_changed',
  'error',
] as const;
export type DurableEventType = (typeof DURABLE_EVENT_TYPES)[number];

/** Ephemeral delta events: never persisted, never assigned a `seq`. */
export const EPHEMERAL_EVENT_TYPES = ['message.delta', 'reasoning.delta', 'tool.delta'] as const;
export type EphemeralEventType = (typeof EPHEMERAL_EVENT_TYPES)[number];

export const EVENT_TYPES = [...DURABLE_EVENT_TYPES, ...EPHEMERAL_EVENT_TYPES] as const;
export type EventType = DurableEventType | EphemeralEventType;

export const DurableEventTypeSchema = z.enum(DURABLE_EVENT_TYPES);
export const EphemeralEventTypeSchema = z.enum(EPHEMERAL_EVENT_TYPES);
export const EventTypeSchema = z.enum(EVENT_TYPES);

/** Server-to-client ordered durable event envelope (SSE payload and DB row). */
export interface EventEnvelope<T = unknown> {
  seq: number;
  ts: string;
  sessionId: string;
  runId?: string;
  type: DurableEventType;
  data: T;
}

/** Ephemeral event envelope (no `seq`, never replayed). */
export interface EphemeralEvent<T = unknown> {
  ts: string;
  sessionId: string;
  runId: string;
  type: EphemeralEventType;
  messageId?: string;
  toolCallId?: string;
  data: T;
}

export const EventEnvelopeBaseSchema = z.strictObject({
  seq: z.number().int().nonnegative(),
  ts: IsoDateTimeSchema,
  sessionId: z.string().min(1),
  runId: z.string().min(1).optional(),
  type: EventTypeSchema,
  data: z.unknown(),
});

export const DurableEventEnvelopeSchema = z.strictObject({
  seq: z.number().int().nonnegative(),
  ts: IsoDateTimeSchema,
  sessionId: z.string().min(1),
  runId: z.string().min(1).optional(),
  type: DurableEventTypeSchema,
  data: z.unknown(),
});

export const EphemeralEventSchema = z
  .strictObject({
    ts: IsoDateTimeSchema,
    sessionId: z.string().min(1),
    runId: z.string().min(1),
    type: EphemeralEventTypeSchema,
    messageId: z.string().min(1).optional(),
    toolCallId: z.string().min(1).optional(),
    data: z.unknown(),
  })
  .superRefine((event, ctx) => {
    if ((event.type === 'message.delta' || event.type === 'reasoning.delta') && event.messageId === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: `messageId is required for ${event.type}`,
        path: ['messageId'],
      });
    }
    if (event.type === 'tool.delta' && event.toolCallId === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'toolCallId is required for tool.delta',
        path: ['toolCallId'],
      });
    }
    if (event.type !== 'tool.delta' && event.toolCallId !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: `toolCallId is only valid for tool.delta`,
        path: ['toolCallId'],
      });
    }
  });

/** Payload of `session.updated` (Design §12.3). */
export const SessionUpdatedDataSchema = z
  .strictObject({
    title: z.string().optional(),
    archived: z.boolean().optional(),
    status: z.enum(['active', 'running', 'idle', 'error']).optional(),
    modelRef: z.string().min(1).optional(),
    permissionMode: PermissionModeSchema.optional(),
  })
  .refine(
    (data) =>
      data.title !== undefined ||
      data.archived !== undefined ||
      data.status !== undefined ||
      data.modelRef !== undefined ||
      data.permissionMode !== undefined,
    { message: 'session.updated requires at least one changed field' },
  );
export type SessionUpdatedData = z.infer<typeof SessionUpdatedDataSchema>;

/** Payload of `session.model_changed` (Design §12.3). */
export const SessionModelChangedDataSchema = z.strictObject({
  from: z.string().min(1),
  to: z.string().min(1),
  reEvaluatedBudget: z.boolean(),
});
export type SessionModelChangedData = z.infer<typeof SessionModelChangedDataSchema>;

/** Payload of `permission.mode_changed` (Design §12.3). */
export const PermissionModeChangedDataSchema = z.strictObject({
  from: PermissionModeSchema,
  to: PermissionModeSchema,
  changedBy: z.string().min(1),
});
export type PermissionModeChangedData = z.infer<typeof PermissionModeChangedDataSchema>;

export const TurnStartedDataSchema = z.strictObject({
  turnId: z.string().min(1),
  userMessageId: z.string().min(1),
  userMessageSeq: z.number().int().nonnegative(),
});
export type TurnStartedData = z.infer<typeof TurnStartedDataSchema>;

export const RestoredFileChangeSchema = z.strictObject({
  path: z.string().min(1),
  action: z.enum(['restored', 'deleted', 'failed', 'skipped']),
  reason: z.string().optional(),
});
export type RestoredFileChange = z.infer<typeof RestoredFileChangeSchema>;

export const TurnUndoneDataSchema = z.strictObject({
  turnId: z.string().min(1),
  restoredFileChanges: z.array(RestoredFileChangeSchema).optional(),
});
export type TurnUndoneData = z.infer<typeof TurnUndoneDataSchema>;

export const RunStartedDataSchema = z.strictObject({
  runId: z.string().min(1),
  kind: RunKindSchema,
  model: z.string().min(1),
  permissionMode: PermissionModeSchema,
});
export type RunStartedData = z.infer<typeof RunStartedDataSchema>;

export const RunCompletedDataSchema = z.strictObject({
  runId: z.string().min(1),
  finishReason: z.string().min(1),
  usageSummary: UsageSummarySchema.optional(),
});
export type RunCompletedData = z.infer<typeof RunCompletedDataSchema>;

export const RunFailedDataSchema = z.strictObject({
  runId: z.string().min(1),
  error: RunErrorSchema,
});
export type RunFailedData = z.infer<typeof RunFailedDataSchema>;

export const RunCancelledDataSchema = z.strictObject({
  runId: z.string().min(1),
  reason: z.string().optional(),
});
export type RunCancelledData = z.infer<typeof RunCancelledDataSchema>;

export const MessageCompletedDataSchema = z.strictObject({
  messageId: z.string().min(1),
  role: MessageRoleSchema,
  turnId: z.string().min(1).optional(),
  content: z.string(),
  toolCalls: z.array(ToolCallSchema).optional(),
  stopReason: z.string().optional(),
});
export type MessageCompletedData = z.infer<typeof MessageCompletedDataSchema>;

export const ToolStartedDataSchema = z.strictObject({
  toolCallId: z.string().min(1),
  tool: z.string().min(1),
  argsSummary: z.string(),
  purpose: z.string().optional(),
});
export type ToolStartedData = z.infer<typeof ToolStartedDataSchema>;

export const ToolCompletedDataSchema = z.strictObject({
  toolCallId: z.string().min(1),
  ok: z.boolean(),
  durationMs: z.number().nonnegative(),
  truncated: z.boolean().optional(),
  fullOutputPath: z.string().optional(),
  preview: z.string().optional(),
  error: z.string().optional(),
});
export type ToolCompletedData = z.infer<typeof ToolCompletedDataSchema>;

export const ApprovalRequestedDataSchema = z.strictObject({
  approvalId: z.string().min(1),
  toolCallId: z.string().min(1),
  tool: z.string().min(1),
  purpose: z.string().optional(),
  command: z.string().optional(),
  preview: ApprovalPreviewSchema.optional(),
  risk: ApprovalRiskSchema,
  timeoutMs: z.number().int().positive(),
});
export type ApprovalRequestedData = z.infer<typeof ApprovalRequestedDataSchema>;

export const ApprovalResolvedDataSchema = z.strictObject({
  approvalId: z.string().min(1),
  toolCallId: z.string().min(1),
  status: ApprovalStatusSchema,
  decision: ApprovalDecisionSchema.optional(),
});
export type ApprovalResolvedData = z.infer<typeof ApprovalResolvedDataSchema>;

export const PlanUpdatedDataSchema = z.strictObject({
  items: z.array(PlanItemSchema),
});
export type PlanUpdatedData = z.infer<typeof PlanUpdatedDataSchema>;

/** Loose status snapshot so runtime-specific fields can extend the bar. */
export const StatusSnapshotSchema = z.looseObject({
  cwd: z.string().optional(),
  shell: z.string().optional(),
  plan: z.array(PlanItemSchema).optional(),
  toolCallCount: z.number().int().nonnegative().optional(),
  round: z.number().int().nonnegative().optional(),
  maxRounds: z.number().int().positive().optional(),
  contextTokens: z.number().int().nonnegative().optional(),
  maxContextTokens: z.number().int().positive().optional(),
  pendingApprovals: z.number().int().nonnegative().optional(),
});
export type StatusSnapshot = z.infer<typeof StatusSnapshotSchema>;

export const StatusUpdatedDataSchema = z.strictObject({
  status: StatusSnapshotSchema,
  messageSeq: z.number().int().nonnegative().optional(),
});
export type StatusUpdatedData = z.infer<typeof StatusUpdatedDataSchema>;

export const MemoryUpdatedDataSchema = z.strictObject({
  action: z.string().min(1),
  memoryId: z.string().min(1),
  scope: MemoryScopeSchema,
  key: z.string().min(1).optional(),
  quarantined: z.boolean().optional(),
});
export type MemoryUpdatedData = z.infer<typeof MemoryUpdatedDataSchema>;

export const UsageUpdatedDataSchema = z.strictObject({
  runId: z.string().min(1),
  callIndex: z.number().int().nonnegative().optional(),
  usage: CallUsageSchema,
  sessionTotals: UsageSummarySchema.optional(),
});
export type UsageUpdatedData = z.infer<typeof UsageUpdatedDataSchema>;

export const SeqRangeSchema = z.strictObject({
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative(),
});
export type SeqRange = z.infer<typeof SeqRangeSchema>;

export const ContextCompactedDataSchema = z.strictObject({
  epoch: z.number().int().nonnegative(),
  coversSeq: SeqRangeSchema,
  tokensBefore: z.number().int().nonnegative(),
  tokensAfter: z.number().int().nonnegative(),
  summaryTokens: z.number().int().nonnegative(),
});
export type ContextCompactedData = z.infer<typeof ContextCompactedDataSchema>;

export const CachePrefixChangeReasonSchema = z.enum([
  'max_rounds_finalize',
  'compaction',
  'undo',
  'history_rewrite',
]);
export type CachePrefixChangeReason = z.infer<typeof CachePrefixChangeReasonSchema>;

export const CachePrefixChangedDataSchema = z.strictObject({
  reason: CachePrefixChangeReasonSchema,
  staticPrefixFingerprint: z.string().min(1),
  requestPrefixFingerprint: z.string().min(1),
  previousRequestPrefixFingerprint: z.string().min(1).optional(),
  epoch: z.number().int().nonnegative(),
});
export type CachePrefixChangedData = z.infer<typeof CachePrefixChangedDataSchema>;

export const ErrorEventDataSchema = z.strictObject({
  code: z.string().min(1),
  message: z.string().min(1),
  details: z.unknown().optional(),
  runId: z.string().min(1).optional(),
});
export type ErrorEventData = z.infer<typeof ErrorEventDataSchema>;

/** Ephemeral payloads (Design §12.3). */
export const MessageDeltaDataSchema = z.strictObject({ delta: z.string() });
export type MessageDeltaData = z.infer<typeof MessageDeltaDataSchema>;
export const ReasoningDeltaDataSchema = z.strictObject({ delta: z.string() });
export type ReasoningDeltaData = z.infer<typeof ReasoningDeltaDataSchema>;
export const ToolDeltaDataSchema = z.strictObject({
  stream: z.enum(['stdout', 'stderr']),
  delta: z.string(),
});
export type ToolDeltaData = z.infer<typeof ToolDeltaDataSchema>;

/** Payload schema per durable event type, used for validation at write/read time. */
export const DURABLE_EVENT_PAYLOAD_SCHEMAS: Record<DurableEventType, z.ZodType> = {
  'session.updated': SessionUpdatedDataSchema,
  'session.model_changed': SessionModelChangedDataSchema,
  'permission.mode_changed': PermissionModeChangedDataSchema,
  'turn.started': TurnStartedDataSchema,
  'turn.undone': TurnUndoneDataSchema,
  'run.started': RunStartedDataSchema,
  'run.completed': RunCompletedDataSchema,
  'run.failed': RunFailedDataSchema,
  'run.cancelled': RunCancelledDataSchema,
  'message.completed': MessageCompletedDataSchema,
  'tool.started': ToolStartedDataSchema,
  'tool.completed': ToolCompletedDataSchema,
  'approval.requested': ApprovalRequestedDataSchema,
  'approval.resolved': ApprovalResolvedDataSchema,
  'plan.updated': PlanUpdatedDataSchema,
  'status.updated': StatusUpdatedDataSchema,
  'memory.updated': MemoryUpdatedDataSchema,
  'usage.updated': UsageUpdatedDataSchema,
  'context.compacted': ContextCompactedDataSchema,
  'cache.prefix_changed': CachePrefixChangedDataSchema,
  error: ErrorEventDataSchema,
};

/** Payload schema per ephemeral event type. */
export const EPHEMERAL_EVENT_PAYLOAD_SCHEMAS: Record<EphemeralEventType, z.ZodType> = {
  'message.delta': MessageDeltaDataSchema,
  'reasoning.delta': ReasoningDeltaDataSchema,
  'tool.delta': ToolDeltaDataSchema,
};

/** Builds an envelope schema with a typed `data` payload. */
export function eventEnvelopeSchema<T>(dataSchema: z.ZodType<T>): z.ZodType<EventEnvelope<T>> {
  return z.strictObject({
    seq: z.number().int().nonnegative(),
    ts: IsoDateTimeSchema,
    sessionId: z.string().min(1),
    runId: z.string().min(1).optional(),
    type: EventTypeSchema,
    data: dataSchema,
  }) as unknown as z.ZodType<EventEnvelope<T>>;
}
