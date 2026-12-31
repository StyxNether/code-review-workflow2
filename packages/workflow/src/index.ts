import type { CoreEventEnvelope } from '@cra2/core';
import type { EventEnvelope } from '@cra2/protocol';

export const WORKFLOW_PACKAGE_NAME = '@crw2/workflow' as const;

export * from './spec.js';
export * from './template-meta.js';
export * from './tools.js';
export * from './conditions.js';
export * from './state.js';
export * from './templates.js';
export * from './compiler.js';
export * from './sqlite.js';
export * from './checkpoint.js';
export * from './records.js';
export {
  redactSecretsWithStyle,
  sanitizePathText,
  type RedactedText,
  type SanitizePathOptions,
  type SecretRedactionStyle,
} from './redaction.js';
export * from './reconciler.js';
export * from './context.js';
export * from './fingerprints.js';
export * from './memory-schema.js';
export * from './memory.js';
export * from './core-port.js';
export * from './contracts.js';
export * from './persistence.js';
export * from './staging.js';
export * from './plans.js';
export * from './runtime.js';
export * from './engine.js';
export * from './rounds.js';
export * from './exit-codes.js';
export * from './json-patch.js';
export * from './spec-patches.js';
export * from './spec-overrides.js';
export * from './workflow-registry.js';
export * from './session.js';
export * from './settings.js';
export * from './api-dto.js';
export * from './protocol.js';

export type WorkflowEventEnvelope = EventEnvelope<unknown>;
export type WorkflowCoreEventEnvelope = CoreEventEnvelope;
