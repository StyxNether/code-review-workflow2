import { describe, expect, it } from 'vitest';
import {
  ApprovalDecisionBodySchema,
  ApprovalDecisionResponseSchema,
  CancelRunRequestSchema,
  CancelRunResponseSchema,
  ContinueRunRequestSchema,
  ContinueRunResponseSchema,
  EVENT_ENVELOPE_VERSION,
  EventEnvelopeSchema,
  ErrorEnvelopeSchema,
  FromVersionSchema,
  HealthResponseSchema,
  RestartRunRequestSchema,
  RestartRunResponseSchema,
  WORKFLOW_EVENT_TYPES,
  WorkflowEventTypeSchema,
  createErrorEnvelope,
  createEventEnvelope,
  isErrorEnvelope,
  parseEventEnvelope,
  parseLastEventId,
  resolveReplayCursor,
  validateApprovalDecisionBody,
} from '../src/index.js';

const RUN_ID = 'r-20260101-abcd';
const SESSION_ID = 's-20260101-abcd';

describe('EventEnvelope v1', () => {
  it('builds envelopes with version 1 and default persistent id <scope>:<seq>', () => {
    const envelope = createEventEnvelope({
      runId: RUN_ID,
      seq: 3,
      type: 'node.started',
      data: { nodeId: 'review' },
      ts: '2026-01-01T00:00:00.000Z',
    });
    expect(envelope).toEqual({
      version: 1,
      id: `${RUN_ID}:3`,
      seq: 3,
      ts: '2026-01-01T00:00:00.000Z',
      runId: RUN_ID,
      type: 'node.started',
      data: { nodeId: 'review' },
    });
    expect(EventEnvelopeSchema.parse(envelope)).toEqual(envelope);
    expect(parseEventEnvelope(envelope)).toEqual(envelope);
    expect(EVENT_ENVELOPE_VERSION).toBe(1);
  });

  it('supports session-scoped events and required scope', () => {
    const envelope = createEventEnvelope({
      sessionId: SESSION_ID,
      seq: 0,
      type: 'run.started',
      data: null,
    });
    expect(envelope.id).toBe(`${SESSION_ID}:0`);
    expect(envelope.sessionId).toBe(SESSION_ID);
    expect(() => createEventEnvelope({ seq: 1, type: 'error' })).toThrow(/runId 或 sessionId/);
    expect(() =>
      EventEnvelopeSchema.parse({
        version: 1,
        id: 'x',
        seq: 0,
        ts: '2026-01-01T00:00:00.000Z',
        type: 'error',
        data: null,
      }),
    ).toThrow();
  });

  it('rejects unknown versions, malformed ids, negative seq and unknown event types', () => {
    const base = {
      version: 1,
      id: `${RUN_ID}:1`,
      seq: 1,
      ts: '2026-01-01T00:00:00.000Z',
      runId: RUN_ID,
      type: 'error',
      data: null,
    };
    expect(() => EventEnvelopeSchema.parse({ ...base, version: 2 })).toThrow(/version 必须为 1/);
    expect(() => EventEnvelopeSchema.parse({ ...base, seq: -1 })).toThrow();
    expect(() => EventEnvelopeSchema.parse({ ...base, runId: '../evil' })).toThrow();
    expect(() => EventEnvelopeSchema.parse({ ...base, type: 'unknown.event' })).toThrow();
    expect(() => EventEnvelopeSchema.parse({ ...base, extra: true })).toThrow();
  });

  it('documents the full Design §12 event type set', () => {
    for (const type of [
      'run.started',
      'run.completed',
      'run.failed',
      'run.cancelled',
      'run.continued',
      'run.restarted',
      'run.interrupted',
      'node.started',
      'node.completed',
      'node.failed',
      'node.retried',
      'node.abandoned',
      'tool.started',
      'tool.completed',
      'message.delta',
      'message.completed',
      'approval.requested',
      'approval.resolved',
      'plan.proposed',
      'plan.recorded',
      'plan.rejected',
      'spec.patch_proposed',
      'spec.patch_approved',
      'spec.patch_rejected',
      'memory.updated',
      'usage.updated',
      'budget.updated',
      'context.compacted',
      'context.epoch_started',
      'artifact.updated',
      'error',
    ]) {
      expect(WORKFLOW_EVENT_TYPES, type).toContain(type);
      expect(WorkflowEventTypeSchema.parse(type)).toBe(type);
    }
  });
});

describe('SSE replay cursor (Last-Event-ID / after)', () => {
  it('parses persistent event ids and bare sequence numbers', () => {
    expect(parseLastEventId(`${RUN_ID}:42`)).toEqual({ after: 42, scopeId: RUN_ID });
    expect(parseLastEventId('7')).toEqual({ after: 7 });
    expect(() => parseLastEventId('bad')).toThrow();
    expect(() => parseLastEventId('scope:-1')).toThrow();
    expect(() => parseLastEventId(':3')).toThrow();
  });

  it('prefers Last-Event-ID over after and falls back to 0', () => {
    expect(resolveReplayCursor({ lastEventId: `${RUN_ID}:10`, after: 3 })).toEqual({
      after: 10,
      source: 'last-event-id',
      scopeId: RUN_ID,
    });
    expect(resolveReplayCursor({ after: '5' })).toEqual({ after: 5, source: 'after' });
    expect(resolveReplayCursor({ after: 0 })).toEqual({ after: 0, source: 'after' });
    expect(resolveReplayCursor({})).toEqual({ after: 0, source: 'none' });
    expect(resolveReplayCursor({ lastEventId: '', after: 4 }).after).toBe(4);
    expect(() => resolveReplayCursor({ after: '-2' })).toThrow();
    expect(() => resolveReplayCursor({ after: 1.5 })).toThrow();
  });
});

describe('error envelope and approval decision DTOs', () => {
  it('builds and validates {error:{code,message,details?}} envelopes', () => {
    const envelope = createErrorEnvelope('validation_failed', '字段无效', { field: 'name' });
    expect(envelope).toEqual({
      error: { code: 'validation_failed', message: '字段无效', details: { field: 'name' } },
    });
    expect(ErrorEnvelopeSchema.parse(envelope)).toEqual(envelope);
    expect(isErrorEnvelope(envelope)).toBe(true);
    expect(isErrorEnvelope({ error: { code: 'nope', message: 'x' } })).toBe(false);
    expect(isErrorEnvelope(envelope)).toBe(true);
    expect(ErrorEnvelopeSchema.safeParse({ error: { code: 'validation_failed', message: '' } }).success).toBe(false);
    expect(ErrorEnvelopeSchema.safeParse({ error: { code: 'conflict', message: 'x', extra: 1 } }).success).toBe(false);
  });

  it('validates approval decision bodies and response shape', () => {
    expect(ApprovalDecisionBodySchema.parse({ decision: 'approve' })).toEqual({ decision: 'approve' });
    expect(ApprovalDecisionBodySchema.parse({ decision: 'deny', reason: '风险太高' })).toEqual({
      decision: 'deny',
      reason: '风险太高',
    });
    expect(ApprovalDecisionBodySchema.safeParse({ decision: 'maybe' }).success).toBe(false);
    expect(ApprovalDecisionBodySchema.safeParse({ decision: 'approve', extra: 1 }).success).toBe(false);
    expect(ApprovalDecisionBodySchema.safeParse({ decision: 'approve', reason: '' }).success).toBe(false);

    const result = validateApprovalDecisionBody({ decision: 'nope' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.error.code).toBe('validation_failed');
    }
    expect(validateApprovalDecisionBody({ decision: 'approve' }).ok).toBe(true);

    const response = {
      approvalId: 'apr-1',
      decision: 'deny' as const,
      status: 'denied' as const,
      consumed: true,
      decidedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(ApprovalDecisionResponseSchema.parse(response)).toEqual(response);
  });
});

describe('run control DTOs', () => {
  it('validates cancel request/response', () => {
    expect(CancelRunRequestSchema.parse({})).toEqual({});
    expect(CancelRunRequestSchema.parse({ reason: '用户取消' })).toEqual({ reason: '用户取消' });
    expect(CancelRunRequestSchema.safeParse({ force: true }).success).toBe(false);
    const response = { runId: RUN_ID, status: 'cancelled' as const, alreadyTerminal: false };
    expect(CancelRunResponseSchema.parse(response)).toEqual(response);
    expect(CancelRunResponseSchema.safeParse({ ...response, status: 'unknown' }).success).toBe(false);
  });

  it('validates continue request/response', () => {
    expect(ContinueRunRequestSchema.parse({})).toEqual({});
    const response = { runId: RUN_ID, status: 'running' as const, resumed: true, interrupted: false };
    expect(ContinueRunResponseSchema.parse(response)).toEqual(response);
    expect(ContinueRunResponseSchema.safeParse({ runId: 'bad', status: 'running', resumed: true }).success).toBe(false);
  });

  it('validates restart request/response and fromVersion formats', () => {
    expect(RestartRunRequestSchema.parse({})).toEqual({});
    expect(RestartRunRequestSchema.parse({ fromVersion: 'code_v2' })).toEqual({ fromVersion: 'code_v2' });
    expect(RestartRunRequestSchema.parse({ fromVersion: 'v3' })).toEqual({ fromVersion: 'v3' });
    expect(RestartRunRequestSchema.parse({ fromVersion: '4' })).toEqual({ fromVersion: '4' });
    for (const bad of ['', 'abc', 'code_v', 'code_2', 'v-1', '../2']) {
      expect(FromVersionSchema.safeParse(bad).success, bad).toBe(false);
    }
    const response = {
      runId: RUN_ID,
      parentRunId: 'r-20251231-0001',
      fromVersion: 'code_v2',
      status: 'queued' as const,
    };
    expect(RestartRunResponseSchema.parse(response)).toEqual(response);
  });

  it('validates health response', () => {
    expect(HealthResponseSchema.parse({ status: 'ok', version: '1.0.0' })).toEqual({
      status: 'ok',
      version: '1.0.0',
    });
  });
});
