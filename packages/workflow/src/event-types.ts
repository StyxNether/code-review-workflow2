import { z } from 'zod';

/** All workflow event types persisted/replayed by SSE (Design §12). */
export const WORKFLOW_EVENT_TYPES = [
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
] as const;
export type WorkflowEventType = (typeof WORKFLOW_EVENT_TYPES)[number];
export const WorkflowEventTypeSchema = z.enum(WORKFLOW_EVENT_TYPES);
