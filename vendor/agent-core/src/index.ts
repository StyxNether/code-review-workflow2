import type { EventEnvelope } from '@cra2/protocol';

export * from './command/index.js';
export * from './config/index.js';
export * from './files/index.js';
export * from './llm/index.js';
export * from './permissions/index.js';
export * from './search/index.js';
export * from './storage/index.js';
export * from './tools/index.js';
export * from './util/fs.js';
export * from './workspace/index.js';

export const CORE_PACKAGE_NAME = '@cra2/core' as const;

export type CoreEventEnvelope = EventEnvelope<unknown>;
