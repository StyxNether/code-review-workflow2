import type { CoreEventEnvelope } from '@cra2/core';
import type { EventEnvelope } from '@cra2/protocol';

export const WORKFLOW_PACKAGE_NAME = '@crw2/workflow' as const;

export * from './spec.js';
export type * from './protocol.js';

export type WorkflowEventEnvelope = EventEnvelope<unknown>;
export type WorkflowCoreEventEnvelope = CoreEventEnvelope;
