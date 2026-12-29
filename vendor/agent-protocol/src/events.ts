import { z } from 'zod';
import { IsoDateTimeSchema } from './common.js';

export const EVENT_TYPES = [
  'session.updated',
  'session.model_changed',
  'permission.mode_changed',
  'turn.started',
  'turn.undone',
  'run.started',
  'run.completed',
  'run.failed',
  'run.cancelled',
  'message.delta',
  'message.completed',
  'reasoning.delta',
  'tool.started',
  'tool.delta',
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

export const EventTypeSchema = z.enum(EVENT_TYPES);
export type EventType = z.infer<typeof EventTypeSchema>;

/** Server-to-client ordered event envelope (SSE payload and persisted event row). */
export interface EventEnvelope<T = unknown> {
  seq: number;
  ts: string;
  sessionId: string;
  runId?: string;
  type: EventType;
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
