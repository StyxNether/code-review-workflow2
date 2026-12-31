import path from 'node:path';
import type { Context, Hono } from 'hono';
import {
  BUILTIN_STATE_KEYS,
  CancelRunRequestSchema,
  ContinueRunRequestSchema,
  CreateRunRequestSchema,
  RunRestartRequestSchema,
  VersionStore,
  createInitialState,
  normalizeVersionPath,
  resolveReplayCursor,
  resolveStateDeclarations,
  type CancelRunResponse,
  type ContinueRunResponse,
  type RunDetailDto,
  type RunDiffResponseDto,
  type RunEventsResponseDto,
  type RunListResponseDto,
  type RunRestartResponse,
  type RunStartResponse,
  type RunStatus,
} from '@crw2/workflow';
import type { ServerContext } from '../context.js';
import { ApiError } from '../errors.js';
import {
  SECURITY_HEADERS,
  parseQueryInt,
  parseWith,
  readJsonBody,
  requireParam,
} from '../http.js';
import { buildRunReportJson, buildRunReportMarkdown, diffRunVersions } from '../report.js';
import { createSseResponse } from '../sse.js';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const ALLOWED_CONTROL_INPUTS = new Set(['maxIterations', 'roundsMode', 'severeOnly']);

/**
 * Rejects caller input that tries to override engine control state keys
 * (execution counters, usage, status, error, ...) or bypasses range checks.
 */
function sanitizeRunInput(raw: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if ((BUILTIN_STATE_KEYS as readonly string[]).includes(key)) {
      if (!ALLOWED_CONTROL_INPUTS.has(key)) {
        throw new ApiError(422, 'validation_failed', `input 不能覆盖内置控制键：${key}`);
      }
      if (key === 'maxIterations') {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10) {
          throw new ApiError(422, 'validation_failed', 'input.maxIterations 必须是 0–10 的整数');
        }
      } else if (key === 'roundsMode') {
        if (value !== 'up-to' && value !== 'exact') {
          throw new ApiError(422, 'validation_failed', 'input.roundsMode 只支持 up-to 或 exact');
        }
      } else if (key === 'severeOnly' && typeof value !== 'boolean') {
        throw new ApiError(422, 'validation_failed', 'input.severeOnly 必须是布尔值');
      }
    }
    result[key] = value;
  }
  return result;
}

/** Run listing, creation, detail, events/SSE, control and artifacts endpoints. */
export function registerRunRoutes(app: Hono, ctx: ServerContext): void {
  app.get('/api/runs', (c: Context) => {
    const search = c.req.query('search');
    const status = c.req.query('status');
    const sessionId = c.req.query('sessionId');
    const limitRaw = c.req.query('limit');
    const limit = parseQueryInt(limitRaw, 'limit');
    let runs = ctx.listRunSummaries({
      ...(search !== undefined && search.trim().length > 0 ? { search } : {}),
      ...(status !== undefined && status.trim().length > 0 ? { status } : {}),
      ...(sessionId !== undefined && sessionId.trim().length > 0 ? { sessionId } : {}),
    });
    if (limit !== undefined) runs = runs.slice(0, limit);
    const response: RunListResponseDto = { runs };
    return c.json(response);
  });

  app.post('/api/runs', async (c: Context) => {
    const raw = await readJsonBody(c);
    const body = parseWith(CreateRunRequestSchema, raw, '运行请求参数不正确');
    const settings = ctx.settings.readStrict();
    const defaultParallel =
      body.parallelReview === undefined ? settings.parallelReview : body.parallelReview;
    const requestedId =
      body.workflowId ??
      body.template ??
      (defaultParallel === true ? 'parallel-review' : 'review-fix-loop');
    const effective = ctx.getEffectiveWorkflowSpec(requestedId);
    if (effective === undefined) {
      throw new ApiError(404, 'not_found', `工作流不存在：${requestedId}`);
    }
    let spec = effective.spec;
    let specHash = effective.specHash;
    let specRevision = effective.revisionId;
    if (body.specRevision !== undefined) {
      const revision = ctx.specPatches.get(body.specRevision);
      if (revision === undefined) {
        throw new ApiError(404, 'not_found', `Spec 修订不存在：${body.specRevision}`);
      }
      if (revision.workflowId !== requestedId) {
        throw new ApiError(409, 'conflict', 'Spec 修订不属于该工作流');
      }
      if (revision.status !== 'approved') {
        throw new ApiError(409, 'conflict', `Spec 修订状态为 ${revision.status}，只能使用 approved 修订`);
      }
      spec = revision.spec;
      specHash = revision.specHash;
      specRevision = revision.id;
    }
    const input: Record<string, unknown> = sanitizeRunInput({ ...(body.input ?? {}) });
    if (body.requirement !== undefined) {
      if (!resolveStateDeclarations(spec).has('requirement')) {
        throw new ApiError(422, 'validation_failed', '该工作流不接受 requirement 输入');
      }
      input.requirement = body.requirement;
    }
    if (body.maxIterations !== undefined) input.maxIterations = body.maxIterations;
    if (body.roundsMode !== undefined) input.roundsMode = body.roundsMode;
    if (body.severeOnly !== undefined) {
      input.severeOnly = body.severeOnly;
    } else if (settings.severeOnly === true) {
      input.severeOnly = true;
    }
    try {
      createInitialState(spec, input);
    } catch (error) {
      throw new ApiError(422, 'validation_failed', `运行输入无效：${errorMessage(error)}`);
    }
    const started = await ctx.startRun({
      spec,
      ...(specRevision !== undefined ? { specRevision } : {}),
      input,
      kind: 'run',
      ...(body.modelRef !== undefined ? { modelRef: body.modelRef } : {}),
      ...(body.disableExec !== undefined ? { disableExec: body.disableExec } : {}),
    });
    const response: RunStartResponse = {
      runId: started.runId,
      status: 'running',
      kind: 'run',
      specId: spec.id,
      specHash,
      ...(specRevision !== undefined ? { specRevision } : {}),
    };
    return c.json(response, 202);
  });

  app.get('/api/runs/:id', (c: Context) => {
    const runId = requireParam(c, 'id');
    const detail: RunDetailDto = ctx.getRunDetail(runId);
    return c.json(detail);
  });

  /**
   * Canonical, strictly validated WorkLogRecord JSON for one node attempt.
   * `?download=1` adds Content-Disposition so the Web can offer a JSON file.
   */
  app.get('/api/runs/:id/worklogs/:recordId', (c: Context) => {
    const runId = requireParam(c, 'id');
    const recordId = requireParam(c, 'recordId');
    const detail: RunDetailDto = ctx.getRunDetail(runId);
    const log = detail.workLogs.find((entry) => entry.recordId === recordId);
    if (log === undefined) {
      throw new ApiError(404, 'not_found', `工作日志不存在：${recordId}`);
    }
    const body = `${JSON.stringify(log, null, 2)}\n`;
    const filename = `worklog-${runId}-${log.nodeId}-${log.attemptKey}.json`.replace(
      /[^A-Za-z0-9._-]/g,
      '_',
    );
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    };
    if (c.req.query('download') === '1') {
      headers['Content-Disposition'] = `attachment; filename="${filename}"`;
    }
    return c.body(body, 200, headers);
  });

  app.get('/api/runs/:id/events', (c: Context) => {
    const runId = requireParam(c, 'id');
    if (ctx.readRunRecord(runId) === undefined) {
      throw new ApiError(404, 'not_found', `运行不存在：${runId}`);
    }
    // `-1` (the cursor returned for an empty run) means "from seq 0"; accept
    // it so callers can feed back the previous `lastSeq` unchanged.
    const after = parseQueryInt(c.req.query('after'), 'after', { min: -1 }) ?? -1;
    const limitRaw = parseQueryInt(c.req.query('limit'), 'limit');
    const limit = limitRaw ?? 1000;
    if (limit < 1 || limit > 5000) {
      throw new ApiError(422, 'validation_failed', 'limit 必须是 1–5000 的整数');
    }
    const rows = ctx.listRunEvents(runId, after, limit + 1);
    const hasMore = rows.length > limit;
    const events = hasMore ? rows.slice(0, limit) : rows;
    const lastEvent = events[events.length - 1];
    const response: RunEventsResponseDto = {
      events,
      // No events yet: keep the caller's cursor (including -1 when no ?after),
      // so polling does not skip seq 0 on the next request.
      lastSeq: lastEvent !== undefined ? lastEvent.seq : after,
      hasMore,
      limit,
    };
    return c.json(response);
  });

  app.get('/api/runs/:id/stream', (c: Context) => {
    const runId = requireParam(c, 'id');
    if (ctx.readRunRecord(runId) === undefined) {
      throw new ApiError(404, 'not_found', `运行不存在：${runId}`);
    }
    let cursor;
    try {
      cursor = resolveReplayCursor({
        lastEventId: c.req.header('last-event-id'),
        after: c.req.query('after'),
        expectedScopeId: runId,
      });
    } catch (error) {
      throw new ApiError(400, 'bad_request', errorMessage(error));
    }
    // No cursor (`source: 'none'`) replays from the first event (seq 0);
    // Last-Event-ID / ?after=<seq> resume with seq > cursor.
    const initialAfter = cursor.source === 'none' ? -1 : cursor.after;
    const tracker: { untrack?: () => void; closed: boolean } = { closed: false };
    const handle = createSseResponse({
      runId,
      initialAfter,
      heartbeatMs: ctx.heartbeatMs,
      bufferLimit: ctx.sseBufferLimit,
      subscribe: (listener) => ctx.broker.subscribe(runId, listener),
      subscribeEphemeral: (listener) => ctx.broker.subscribeEphemeral(runId, listener),
      replay: () => ctx.listRunEvents(runId, initialAfter),
      signal: c.req.raw.signal,
      extraHeaders: SECURITY_HEADERS,
      onClose: () => {
        tracker.closed = true;
        tracker.untrack?.();
      },
    });
    // An already-aborted signal closes the stream synchronously during
    // createSseResponse (onClose already ran), so do not register a stale
    // closer that would never be untracked.
    if (!tracker.closed) {
      tracker.untrack = ctx.trackSse(handle.close);
    }
    return handle.response;
  });

  app.post('/api/runs/:id/cancel', async (c: Context) => {
    const runId = requireParam(c, 'id');
    const raw = await readJsonBody(c, { allowEmpty: true });
    parseWith(CancelRunRequestSchema, raw, '取消请求参数不正确');
    const outcome = await ctx.cancelRun(runId);
    const response: CancelRunResponse = {
      runId,
      status: outcome.status as RunStatus,
      alreadyTerminal: outcome.alreadyTerminal,
    };
    return c.json(response);
  });

  app.post('/api/runs/:id/continue', async (c: Context) => {
    const runId = requireParam(c, 'id');
    const raw = await readJsonBody(c, { allowEmpty: true });
    parseWith(ContinueRunRequestSchema, raw, '续跑请求参数不正确');
    const result = await ctx.continueRun(runId);
    const response: ContinueRunResponse = {
      runId: result.runId,
      status: result.status,
      resumed: result.resumed,
      interrupted: result.interrupted,
    };
    return c.json(response);
  });

  app.post('/api/runs/:id/restart', async (c: Context) => {
    const runId = requireParam(c, 'id');
    const raw = await readJsonBody(c, { allowEmpty: true });
    const body = parseWith(RunRestartRequestSchema, raw, '重启请求参数不正确');
    const sanitized =
      body.input !== undefined
        ? { ...body, input: sanitizeRunInput({ ...body.input }) }
        : body;
    const result = await ctx.restartRun(runId, sanitized);
    const response: RunRestartResponse = {
      runId: result.newRunId,
      parentRunId: result.parentRunId,
      ...(result.fromVersion !== undefined ? { fromVersion: result.fromVersion } : {}),
      status: result.run.status,
    };
    return c.json(response, 201);
  });

  app.get('/api/runs/:id/spec', (c: Context) => {
    const runId = requireParam(c, 'id');
    return c.json(ctx.readRunSpec(runId));
  });

  app.get('/api/runs/:id/diff', (c: Context) => {
    const runId = requireParam(c, 'id');
    if (ctx.readRunRecord(runId) === undefined) {
      throw new ApiError(404, 'not_found', `运行不存在：${runId}`);
    }
    const from = c.req.query('from');
    const to = c.req.query('to');
    if (from === undefined || from === '' || to === undefined || to === '') {
      throw new ApiError(400, 'bad_request', '需要提供 from 与 to 版本参数');
    }
    const response: RunDiffResponseDto = diffRunVersions({
      runDir: path.join(ctx.runsRoot, runId),
      runId,
      owner: ctx.owner,
      from,
      to,
    });
    return c.json(response);
  });

  app.get('/api/runs/:id/versions/:versionName/file', (c: Context) => {
    const runId = requireParam(c, 'id');
    const versionName = requireParam(c, 'versionName');
    if (ctx.readRunRecord(runId) === undefined) {
      throw new ApiError(404, 'not_found', `运行不存在：${runId}`);
    }
    const rawPath = c.req.query('path');
    if (rawPath === undefined || rawPath === '') {
      throw new ApiError(400, 'bad_request', '需要提供 path 查询参数');
    }
    const normalized = normalizeVersionPath(rawPath);
    const store = new VersionStore({
      runDir: path.join(ctx.runsRoot, runId),
      runId,
      owner: ctx.owner,
      now: ctx.now,
    });
    const version = store.readVersion(versionName);
    if (version === undefined) {
      throw new ApiError(404, 'not_found', `版本不存在：${versionName}`);
    }
    const buffer = version.files.get(normalized);
    if (buffer === undefined) {
      throw new ApiError(404, 'not_found', `文件不存在：${normalized}`);
    }
    const entry = version.manifest.files.find((file) => file.path === normalized);
    return c.json({
      versionName,
      path: normalized,
      content: buffer.toString('utf8'),
      bytes: buffer.length,
      sha256: entry?.sha256 ?? '',
    });
  });

  app.get('/api/runs/:id/report', (c: Context) => {
    const runId = requireParam(c, 'id');
    const format = c.req.query('format') ?? 'md';
    if (format !== 'md' && format !== 'json') {
      throw new ApiError(400, 'bad_request', 'format 只支持 md 或 json');
    }
    const detail = ctx.getRunDetail(runId);
    const reportInput = {
      record: detail.record,
      state: detail.state,
      spec: detail.spec,
      workLogs: detail.workLogs,
      versions: detail.versions,
      approvals: [...detail.approvals, ...detail.deletionApprovals],
      plans: detail.plans,
      children: detail.children,
      generatedAt: ctx.now().toISOString(),
      sanitize: ctx.sanitize,
    };
    const content =
      format === 'md'
        ? buildRunReportMarkdown(reportInput)
        : buildRunReportJson(reportInput);
    const extension = format === 'md' ? 'md' : 'json';
    return c.body(content, 200, {
      'Content-Type':
        format === 'md' ? 'text/markdown; charset=utf-8' : 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="report-${runId}.${extension}"`,
    });
  });
}
