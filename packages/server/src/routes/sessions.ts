import type { Context, Hono } from 'hono';
import {
  CreateSessionRequestSchema,
  SessionMessageRequestSchema,
  type SessionDetailResponseDto,
  type SessionMessageResponse,
  type SessionRecord,
} from '@crw2/workflow';
import type { ServerContext } from '../context.js';
import { ApiError } from '../errors.js';
import { parseWith, readJsonBody, requireParam } from '../http.js';

function buildLightResume(
  ctx: ServerContext,
  session: NonNullable<ReturnType<ServerContext['sessionService']['readSession']>>,
): SessionDetailResponseDto['resume'] {
  const lastRound = session.rounds[session.rounds.length - 1];
  return {
    session,
    settings: session.settings,
    ...(session.latestVersion !== undefined ? { latestVersion: session.latestVersion } : {}),
    ...(lastRound !== undefined ? { lastRunId: lastRound.runId } : {}),
    rounds: session.rounds,
    memory: {
      sessionId: session.id,
      ...(session.settings.projectId !== undefined
        ? { projectId: session.settings.projectId }
        : {}),
      roleMemoryAttached: ctx.sessionRoleMemoryAttached(),
    },
    runs: session.rounds.map((round) => ({
      runId: round.runId,
      roundNo: round.roundNo,
      status: round.status,
      intent: round.intent,
      runDir: `runs/${round.runId}`,
    })),
  };
}

function sessionDetail(
  ctx: ServerContext,
  sessionId: string,
  validateResume = false,
): SessionDetailResponseDto {
  const session = ctx.sessionService.readSession(sessionId);
  if (session === undefined) {
    throw new ApiError(404, 'not_found', `会话不存在：${sessionId}`);
  }
  ctx.refreshSessionSettings();
  // GET polls metadata only; POST /resume performs the strict version-hash
  // verification (and a corrupt version does not make the session unreadable).
  const resume = validateResume
    ? (() => {
        const strict = ctx.sessionService.resumeSession(sessionId);
        return {
          ...strict,
          runs: strict.runs.map((run) => ({ ...run, runDir: `runs/${run.runId}` })),
        };
      })()
    : buildLightResume(ctx, session);
  const activeRunId = ctx.getActiveRunIdForSession(sessionId);
  return {
    session,
    resume,
    ...(activeRunId !== undefined ? { activeRunId } : {}),
  };
}

/** Session list/create/detail/message/resume/cancel routes (Design §11/§12). */
export function registerSessionRoutes(app: Hono, ctx: ServerContext): void {
  app.get('/api/sessions', (c: Context) => {
    return c.json({ sessions: ctx.sessionService.listSessions() });
  });

  app.post('/api/sessions', async (c: Context) => {
    const raw = await readJsonBody(c, { allowEmpty: true });
    const body = parseWith(CreateSessionRequestSchema, raw, '创建会话参数不正确');
    if (body.workspaceId !== undefined) {
      const workspace = ctx.listWorkspaces().find((item) => item.id === body.workspaceId);
      if (workspace === undefined) {
        throw new ApiError(404, 'not_found', `工作区不存在：${body.workspaceId}`);
      }
    }
    let created: SessionRecord = ctx.sessionService.createSession({
      ...(body.maxIterations !== undefined ? { maxIterations: body.maxIterations } : {}),
      ...(body.roundsMode !== undefined ? { roundsMode: body.roundsMode } : {}),
      ...(body.severeOnly !== undefined ? { severeOnly: body.severeOnly } : {}),
      ...(body.modelRef !== undefined ? { modelRef: body.modelRef } : {}),
      ...(body.disableExec !== undefined ? { disableExec: body.disableExec } : {}),
    });
    if (body.workspaceId !== undefined) {
      created = ctx.sessionService.saveSession({
        ...created,
        updatedAt: ctx.now().toISOString(),
        settings: { ...created.settings, projectId: body.workspaceId },
      });
    }
    const detail = sessionDetail(ctx, created.id);
    return c.json(detail, 201);
  });

  app.get('/api/sessions/:id', (c: Context) => {
    const sessionId = requireParam(c, 'id');
    return c.json(sessionDetail(ctx, sessionId));
  });

  app.post('/api/sessions/:id/resume', (c: Context) => {
    const sessionId = requireParam(c, 'id');
    return c.json(sessionDetail(ctx, sessionId, true));
  });

  app.post('/api/sessions/:id/messages', async (c: Context) => {
    const sessionId = requireParam(c, 'id');
    const raw = await readJsonBody(c);
    const body = parseWith(SessionMessageRequestSchema, raw, '会话消息参数不正确');
    const started = await ctx.startSessionRound({
      sessionId,
      message: body.message,
      ...(body.round !== undefined ? { cliRound: body.round } : {}),
      ...(body.roundsMode !== undefined ? { cliRoundsMode: body.roundsMode } : {}),
      ...(body.severeOnly !== undefined ? { severeOnly: body.severeOnly } : {}),
    });
    // The round runs in the background; subscribe to the run stream for progress.
    void started.promise.catch(() => undefined);
    const response: SessionMessageResponse = {
      sessionId,
      runId: started.runId,
      roundNo: started.roundNo,
      status: 'running',
    };
    return c.json(response, 202);
  });

  app.post('/api/sessions/:id/cancel', async (c: Context) => {
    const sessionId = requireParam(c, 'id');
    if (ctx.sessionService.readSession(sessionId) === undefined) {
      throw new ApiError(404, 'not_found', `会话不存在：${sessionId}`);
    }
    const activeRunId = ctx.getActiveRunIdForSession(sessionId);
    if (activeRunId === undefined) {
      return c.json({ sessionId, cancelled: false });
    }
    const outcome = await ctx.cancelRun(activeRunId);
    return c.json({
      sessionId,
      runId: activeRunId,
      cancelled: true,
      status: outcome.status,
    });
  });
}
