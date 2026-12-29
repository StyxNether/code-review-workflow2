import { randomUUID } from 'node:crypto';

/** Creates a prefixed opaque identifier such as `mem_1a2b3c4d5e6f7a8b`. */
export function makeId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}
