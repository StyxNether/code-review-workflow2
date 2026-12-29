import type { EventEnvelope } from '@cra2/protocol';

export const CORE_PACKAGE_NAME = '@cra2/core' as const;

export type CoreEventEnvelope = EventEnvelope<unknown>;
