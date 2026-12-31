import { z } from 'zod';
import { IsoDateTimeSchema } from '@cra2/protocol';

// Kept local so the browser-facing protocol module stays free of Node-only
// imports (records/sqlite/fs). Values mirror state.ts and records.ts.
const RUN_ID_PATTERN = /^r-\d{8}-[a-f0-9]{4}$/;
const SESSION_ID_PATTERN = /^s-\d{8}-[a-f0-9]{4}$/;
const RUN_STATUSES = [
  'queued',
  'running',
  'cancelled',
  'failed',
  'budget_exhausted',
  'interrupted',
  'completed',
] as const;

/**
 * Versioned protocol DTOs shared by server/web/cli. Only schemas and types —
 * no server implementation, no LangChain/LangGraph types.
 */

export const EVENT_ENVELOPE_VERSION = 1 as const;

export * from './event-types.js';
import {
  EphemeralWorkflowEventTypeSchema,
  WorkflowEventTypeSchema,
} from './event-types.js';
import type { EphemeralWorkflowEventType, WorkflowEventType } from './event-types.js';

export const RunIdSchema = z.string().regex(RUN_ID_PATTERN, 'runId 格式必须为 r-YYYYMMDD-xxxx');
export const SessionIdSchema = z
  .string()
  .regex(SESSION_ID_PATTERN, 'sessionId 格式必须为 s-YYYYMMDD-xxxx');
export const RunStatusSchema = z.enum(RUN_STATUSES);

/** Versioned SSE event envelope (Design §12). Unknown versions are rejected. */
export const EventEnvelopeSchema = z
  .strictObject({
    version: z.literal(EVENT_ENVELOPE_VERSION, {
      error: `EventEnvelope.version 必须为 ${EVENT_ENVELOPE_VERSION}`,
    }),
    id: z.string().min(1),
    seq: z.number().int().nonnegative(),
    ts: IsoDateTimeSchema,
    runId: RunIdSchema.optional(),
    sessionId: SessionIdSchema.optional(),
    type: WorkflowEventTypeSchema,
    data: z.unknown(),
  })
  .superRefine((envelope, ctx) => {
    if (envelope.runId === undefined && envelope.sessionId === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['runId'],
        message: 'EventEnvelope 必须包含 runId 或 sessionId',
      });
      return;
    }
    const scopeId = envelope.runId ?? envelope.sessionId;
    const expectedId = `${scopeId}:${envelope.seq}`;
    if (envelope.id !== expectedId) {
      ctx.addIssue({
        code: 'custom',
        path: ['id'],
        message: `EventEnvelope.id 必须为 ${expectedId}（<scopeId>:<seq>）`,
      });
    }
  });
export type EventEnvelopeV1 = z.infer<typeof EventEnvelopeSchema>;

export interface CreateEventEnvelopeInput {
  readonly runId?: string;
  readonly sessionId?: string;
  readonly seq: number;
  readonly type: WorkflowEventType;
  readonly data?: unknown;
  readonly ts?: string;
  readonly id?: string;
}

/** Builds a v1 event envelope; default id is `<runId|sessionId>:<seq>`. */
export function createEventEnvelope(input: CreateEventEnvelopeInput): EventEnvelopeV1 {
  const scopeId = input.runId ?? input.sessionId;
  if (scopeId === undefined) throw new Error('createEventEnvelope 需要 runId 或 sessionId');
  const envelope: Record<string, unknown> = {
    version: EVENT_ENVELOPE_VERSION,
    id: input.id ?? `${scopeId}:${input.seq}`,
    seq: input.seq,
    ts: input.ts ?? new Date().toISOString(),
    type: input.type,
    data: input.data ?? null,
  };
  if (input.runId !== undefined) envelope.runId = input.runId;
  if (input.sessionId !== undefined) envelope.sessionId = input.sessionId;
  return EventEnvelopeSchema.parse(envelope) as EventEnvelopeV1;
}

/** Parses and validates an event envelope, rejecting unknown versions. */
export function parseEventEnvelope(input: unknown): EventEnvelopeV1 {
  return EventEnvelopeSchema.parse(input) as EventEnvelopeV1;
}

/**
 * Ephemeral live event envelope: same version tag and payload shape as durable
 * events but no `seq`/`id`, so clients never treat it as replayable state.
 */
export const EphemeralEventEnvelopeSchema = z.strictObject({
  version: z.literal(EVENT_ENVELOPE_VERSION, {
    error: `EphemeralEventEnvelope.version 必须为 ${EVENT_ENVELOPE_VERSION}`,
  }),
  ephemeral: z.literal(true),
  runId: RunIdSchema,
  sessionId: SessionIdSchema.optional(),
  ts: IsoDateTimeSchema,
  type: EphemeralWorkflowEventTypeSchema,
  data: z.unknown(),
});
export type EphemeralEventEnvelopeV1 = z.infer<typeof EphemeralEventEnvelopeSchema>;

export interface CreateEphemeralEventEnvelopeInput {
  readonly runId: string;
  readonly sessionId?: string;
  readonly type: EphemeralWorkflowEventType;
  readonly data?: unknown;
  readonly ts?: string;
}

/** Builds a live-only event envelope (no seq/id; never persisted). */
export function createEphemeralEventEnvelope(
  input: CreateEphemeralEventEnvelopeInput,
): EphemeralEventEnvelopeV1 {
  const envelope: Record<string, unknown> = {
    version: EVENT_ENVELOPE_VERSION,
    ephemeral: true,
    runId: input.runId,
    ts: input.ts ?? new Date().toISOString(),
    type: input.type,
    data: input.data ?? null,
  };
  if (input.sessionId !== undefined) envelope.sessionId = input.sessionId;
  return EphemeralEventEnvelopeSchema.parse(envelope) as EphemeralEventEnvelopeV1;
}

/** Parses and validates an ephemeral event envelope. */
export function parseEphemeralEventEnvelope(input: unknown): EphemeralEventEnvelopeV1 {
  return EphemeralEventEnvelopeSchema.parse(input) as EphemeralEventEnvelopeV1;
}

// ---------------------------------------------------------------------------
// Replay cursor (Last-Event-ID / ?after)
// ---------------------------------------------------------------------------

/** Parsed `Last-Event-ID` value: persistent event id `<scopeId>:<seq>` or bare seq. */
export const LastEventIdSchema = z
  .string()
  .min(1)
  .refine((value) => {
    const separator = value.lastIndexOf(':');
    if (separator < 0) {
      return /^\d+$/.test(value);
    }
    const seqPart = value.slice(separator + 1);
    const scopePart = value.slice(0, separator);
    return scopePart.length > 0 && /^\d+$/.test(seqPart);
  }, 'Last-Event-ID 必须为 <scopeId>:<seq> 或非负整数 seq');

/** Strict `?after=<seq>` cursor: non-negative safe integer string or number. */
export function parseAfterCursor(value: unknown): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`无效的 after 游标：${JSON.stringify(value)}`);
    }
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(`无效的 after 游标：${JSON.stringify(value)}`);
    }
    return parsed;
  }
  throw new Error(`无效的 after 游标：${JSON.stringify(value)}`);
}

export const ReplayQuerySchema = z.strictObject({
  lastEventId: LastEventIdSchema.optional(),
  after: z
    .union([
      z.number(),
      z.string().regex(/^\d+$/, 'after 必须为非负整数'),
    ])
    .refine((value) => {
      try {
        parseAfterCursor(value);
        return true;
      } catch {
        return false;
      }
    }, 'after 必须为非负安全整数')
    .optional(),
});
export type ReplayQueryInput = z.input<typeof ReplayQuerySchema>;

export interface ReplayCursor {
  readonly after: number;
  readonly source: 'last-event-id' | 'after' | 'none';
  readonly scopeId?: string;
}

/** Parses a Last-Event-ID header value into a sequence number (+ optional scope). */
export function parseLastEventId(value: string): { after: number; scopeId?: string } {
  const trimmed = value.trim();
  const toSafeSeq = (part: string): number => {
    const parsed = Number(part);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new Error(`无效的 Last-Event-ID：${JSON.stringify(value)}`);
    }
    return parsed;
  };
  if (!/^\d+$/.test(trimmed)) {
    const separator = trimmed.lastIndexOf(':');
    if (separator > 0) {
      const scopeId = trimmed.slice(0, separator);
      const seqPart = trimmed.slice(separator + 1);
      if (/^\d+$/.test(seqPart)) {
        return { after: toSafeSeq(seqPart), scopeId };
      }
    }
    throw new Error(`无效的 Last-Event-ID：${JSON.stringify(value)}`);
  }
  return { after: toSafeSeq(trimmed) };
}

/**
 * Resolves the SSE replay cursor: `Last-Event-ID` takes precedence over
 * `?after=<seq>`; when neither is present the cursor starts at 0.
 */
export function resolveReplayCursor(input: {
  readonly lastEventId?: string | undefined;
  readonly after?: number | string | undefined;
  /** Expected runId/sessionId for Last-Event-ID scope validation. */
  readonly expectedScopeId?: string | undefined;
}): ReplayCursor {
  if (input.lastEventId !== undefined && input.lastEventId.length > 0) {
    const parsed = parseLastEventId(input.lastEventId);
    if (
      input.expectedScopeId !== undefined &&
      parsed.scopeId !== undefined &&
      parsed.scopeId !== input.expectedScopeId
    ) {
      throw new Error(
        `Last-Event-ID 作用域 ${JSON.stringify(parsed.scopeId)} 与当前流 ${JSON.stringify(
          input.expectedScopeId,
        )} 不一致`,
      );
    }
    return {
      after: parsed.after,
      source: 'last-event-id',
      ...(parsed.scopeId !== undefined ? { scopeId: parsed.scopeId } : {}),
    };
  }
  if (input.after !== undefined && input.after !== '') {
    return { after: parseAfterCursor(input.after), source: 'after' };
  }
  return { after: 0, source: 'none' };
}

// ---------------------------------------------------------------------------
// Error envelope
// ---------------------------------------------------------------------------

export const API_ERROR_CODES = [
  'validation_failed',
  'not_found',
  'conflict',
  'approval_pending',
  'budget_exhausted',
  'core_unavailable',
  'internal',
  'unauthorized',
  'forbidden',
  'bad_request',
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export const ErrorEnvelopeSchema = z.strictObject({
  error: z.strictObject({
    code: z.enum(API_ERROR_CODES),
    message: z.string().min(1),
    details: z.unknown().optional(),
  }),
});
export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;

/** Builds a standard API error envelope `{error:{code,message,details?}}`. */
export function createErrorEnvelope(
  code: ApiErrorCode,
  message: string,
  details?: unknown,
): ErrorEnvelope {
  const envelope: Record<string, unknown> = { error: { code, message } };
  if (details !== undefined) {
    (envelope.error as Record<string, unknown>).details = details;
  }
  return ErrorEnvelopeSchema.parse(envelope) as ErrorEnvelope;
}

/** Type guard for standard API error envelopes. */
export function isErrorEnvelope(value: unknown): value is ErrorEnvelope {
  return ErrorEnvelopeSchema.safeParse(value).success;
}

// ---------------------------------------------------------------------------
// Approval decisions
// ---------------------------------------------------------------------------

/** Body for `POST /api/approvals/:id/decision` (Design §12). */
export const ApprovalDecisionBodySchema = z.strictObject({
  decision: z.enum(['approve', 'deny']),
  reason: z.string().min(1).max(2000).optional(),
});
export type ApprovalDecisionBody = z.infer<typeof ApprovalDecisionBodySchema>;

export const ApprovalDecisionResponseSchema = z.strictObject({
  approvalId: z.string().min(1),
  decision: z.enum(['approve', 'deny']),
  status: z.enum(['approved', 'denied']),
  consumed: z.boolean(),
  decidedAt: IsoDateTimeSchema.optional(),
});
export type ApprovalDecisionResponse = z.infer<typeof ApprovalDecisionResponseSchema>;

// ---------------------------------------------------------------------------
// Run control DTOs (cancel / continue / restart)
// ---------------------------------------------------------------------------

export const CancelRunRequestSchema = z.strictObject({
  reason: z.string().min(1).max(500).optional(),
});
export type CancelRunRequest = z.infer<typeof CancelRunRequestSchema>;

export const CancelRunResponseSchema = z.strictObject({
  runId: RunIdSchema,
  status: RunStatusSchema,
  alreadyTerminal: z.boolean(),
});
export type CancelRunResponse = z.infer<typeof CancelRunResponseSchema>;

export const ContinueRunRequestSchema = z.strictObject({
  reason: z.string().min(1).max(500).optional(),
});
export type ContinueRunRequest = z.infer<typeof ContinueRunRequestSchema>;

export const ContinueRunResponseSchema = z.strictObject({
  runId: RunIdSchema,
  status: RunStatusSchema,
  resumed: z.boolean(),
  interrupted: z.boolean().optional(),
});
export type ContinueRunResponse = z.infer<typeof ContinueRunResponseSchema>;

export const FromVersionSchema = z
  .string()
  .min(1)
  .regex(/^(?:code_v|v)?\d+$/, 'fromVersion 必须形如 code_v2 / v2 / 2');

export const RestartRunRequestSchema = z.strictObject({
  fromVersion: FromVersionSchema.optional(),
});
export type RestartRunRequest = z.infer<typeof RestartRunRequestSchema>;

export const RestartRunResponseSchema = z.strictObject({
  runId: RunIdSchema,
  parentRunId: RunIdSchema,
  fromVersion: z.string().optional(),
  status: RunStatusSchema,
});
export type RestartRunResponse = z.infer<typeof RestartRunResponseSchema>;

// ---------------------------------------------------------------------------
// Misc shared DTO shapes
// ---------------------------------------------------------------------------

export const HealthResponseSchema = z.strictObject({
  status: z.literal('ok'),
  version: z.string().min(1),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/** Validates an approval decision body, returning a readable error message on failure. */
export function validateApprovalDecisionBody(input: unknown):
  | { ok: true; value: ApprovalDecisionBody }
  | { ok: false; error: ErrorEnvelope } {
  const parsed = ApprovalDecisionBodySchema.safeParse(input);
  if (parsed.success) return { ok: true, value: parsed.data };
  return {
    ok: false,
    error: createErrorEnvelope('validation_failed', parsed.error.issues.map((issue) => issue.message).join('; ')),
  };
}
