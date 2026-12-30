import type { EventEnvelopeV1, RunDetailDto } from '@crw2/workflow/protocol';

export type Detail = RunDetailDto;
export type RunRecord = Detail['record'];
export type WorkLog = Detail['workLogs'][number];
export type PlanRecordDto = Detail['plans'][number];
export type FindingDto = Detail['findings'][number];
export type FixItemDto = Detail['fixes'][number];
export type ApprovalDto = Detail['approvals'][number];
export type NodeStatus = Detail['graph']['nodes'][number]['status'];
export type GraphDto = Detail['graph'];

/** One-line summary of a durable event's payload for the timeline header. */
export function detailSummaryText(event: EventEnvelopeV1): string {
  const data = event.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return String(data);
  const record = data as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of [
    'nodeId',
    'callId',
    'tool',
    'name',
    'status',
    'decision',
    'reason',
    'planRecordId',
    'revisionId',
    'approvalId',
  ]) {
    if (record[key] !== undefined) parts.push(`${key}=${String(record[key])}`);
  }
  return parts.join(' ');
}

/**
 * Extracts the file path from a finding location such as `src/a.ts:12` or
 * `src/a.ts:12-20`. Locations without a trailing line suffix are returned
 * trimmed as-is (e.g. a plain path or `requirement`).
 */
export function findingLocationPath(location: string): string | null {
  const trimmed = location.trim();
  if (trimmed.length === 0) return null;
  const match = /^(.*):(\d+)(?:-(\d+))?$/.exec(trimmed);
  if (match !== null && match[1] !== undefined && match[1].trim().length > 0) {
    return match[1].trim();
  }
  return trimmed;
}
