import path from 'node:path';
import type { Context, Hono } from 'hono';
import {
  FindingSchema,
  FixItemSchema,
  readStateSnapshotSafe,
  type Finding,
  type FixItem,
  type ReviewSummaryDto,
  type ReviewsResponseDto,
  type UsageResponseDto,
  type UsageRunSummaryDto,
} from '@crw2/workflow';
import type { ServerContext } from '../context.js';
import { ApiError } from '../errors.js';
import { parseQueryInt } from '../http.js';

const DEFAULT_REVIEWS_LIMIT = 50;
const MAX_REVIEWS_LIMIT = 200;

function stateFindings(state: Record<string, unknown>): { findings: Finding[]; fixes: FixItem[] } {
  const review = state.review_result;
  const rawFindings =
    review !== null &&
    typeof review === 'object' &&
    !Array.isArray(review) &&
    Array.isArray((review as { findings?: unknown }).findings)
      ? ((review as { findings: unknown[] }).findings ?? [])
      : [];
  // Validate stored findings/fixes: malformed rows (e.g. non-string location)
  // must not crash sorting or leak unvalidated fields through the API.
  const findings: Finding[] = [];
  for (const item of rawFindings) {
    const parsed = FindingSchema.safeParse(item);
    if (parsed.success) findings.push(parsed.data);
  }
  const fixesState = state.fixes;
  const rawFixes =
    fixesState !== null &&
    typeof fixesState === 'object' &&
    !Array.isArray(fixesState) &&
    Array.isArray((fixesState as { fixes?: unknown }).fixes)
      ? ((fixesState as { fixes: unknown[] }).fixes ?? [])
      : [];
  const fixes: FixItem[] = [];
  for (const item of rawFixes) {
    const parsed = FixItemSchema.safeParse(item);
    if (parsed.success) fixes.push(parsed.data);
  }
  return { findings, fixes };
}

/** Review summary and usage aggregation routes. */
export function registerReviewsAndUsageRoutes(app: Hono, ctx: ServerContext): void {
  app.get('/api/reviews', (c: Context) => {
    const runIdFilter = c.req.query('runId');
    const limitRaw = parseQueryInt(c.req.query('limit'), 'limit');
    const offsetRaw = parseQueryInt(c.req.query('offset'), 'offset');
    const limit = limitRaw ?? DEFAULT_REVIEWS_LIMIT;
    const offset = offsetRaw ?? 0;
    if (limit < 1 || limit > MAX_REVIEWS_LIMIT) {
      throw new ApiError(
        422,
        'validation_failed',
        `limit 必须是 1–${MAX_REVIEWS_LIMIT} 的整数`,
      );
    }
    const summaries = ctx
      .listRunSummaries()
      .filter(
        (item) =>
          runIdFilter === undefined || runIdFilter === '' || item.record.id === runIdFilter,
      );
    const total = summaries.length;
    const page = summaries.slice(offset, offset + limit);
    const reviews: ReviewSummaryDto[] = [];
    for (const item of page) {
      const record = item.record;
      const snapshot = readStateSnapshotSafe(path.join(ctx.runsRoot, record.id));
      const state = snapshot.ok && snapshot.data !== undefined ? snapshot.data.state : {};
      const { findings, fixes } = stateFindings(state);
      const versionRows = ctx.owner
        .prepare('SELECT version_name FROM code_versions WHERE run_id = ? ORDER BY version_name ASC')
        .all(record.id) as Array<{ version_name: string }>;
      const severityOrder: Record<string, number> = { 严重: 0, 一般: 1, 建议: 2 };
      reviews.push({
        runId: record.id,
        ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
        specId: record.specId,
        status: record.status,
        startedAt: record.startedAt,
        findings: [...findings].sort(
          (left, right) =>
            (severityOrder[left.severity] ?? 9) - (severityOrder[right.severity] ?? 9) ||
            left.location.localeCompare(right.location),
        ),
        ...(typeof state.blockingCount === 'number' ? { blockingCount: state.blockingCount } : {}),
        ...(typeof state.severeOnly === 'boolean' ? { severeOnly: state.severeOnly } : {}),
        fixes,
        versions: versionRows.map((row) => row.version_name),
      });
    }
    const response: ReviewsResponseDto = { reviews, total, limit, offset };
    return c.json(response);
  });

  app.get('/api/usage', (c: Context) => {
    const sessionIdFilter = c.req.query('sessionId');
    const summaries = ctx.listRunSummaries();
    const runs: UsageRunSummaryDto[] = [];
    const totals = { runs: 0, calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
    // RunRecord.usage/cache and state.usage now cover the whole run tree, so
    // child subworkflow/plan runs must not be summed again at the top level.
    const TREE_CHILD_KINDS = new Set(['subworkflow', 'plan']);
    for (const item of summaries) {
      const record = item.record;
      if (
        sessionIdFilter !== undefined &&
        sessionIdFilter !== '' &&
        record.sessionId !== sessionIdFilter
      ) {
        continue;
      }
      if (TREE_CHILD_KINDS.has(record.kind)) continue;
      runs.push({
        runId: record.id,
        ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
        specId: record.specId,
        status: record.status,
        startedAt: record.startedAt,
        ...(record.finishedAt !== undefined ? { finishedAt: record.finishedAt } : {}),
        ...(record.usage !== undefined ? { usage: record.usage } : {}),
        ...(record.cache !== undefined ? { cache: record.cache } : {}),
        ...(record.budget !== undefined ? { budget: record.budget } : {}),
      });
      totals.runs += 1;
      totals.calls += record.usage?.calls ?? 0;
      totals.inputTokens += record.usage?.inputTokens ?? 0;
      totals.outputTokens += record.usage?.outputTokens ?? 0;
      totals.cachedTokens += record.usage?.cachedTokens ?? 0;
    }
    const response: UsageResponseDto = { totals, runs };
    return c.json(response);
  });
}
