import { timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import type { Context, Hono } from 'hono';
import {
  AuthSessionRequestSchema,
  ConfigTestRequestSchema,
  ConfigUpdateRequestSchema,
  CreateWorkspaceRequestSchema,
  type AuthSessionResponse,
  type BootstrapDto,
  type ConfigTestResponseDto,
  type HealthDto,
  type LegacyImportResponseDto,
  type SettingsSnapshotDto,
  type WorkspaceListResponseDto,
  type WorkspaceSummaryDto,
} from '@crw2/workflow';
import type { ServerContext } from '../context.js';
import { ApiError } from '../errors.js';
import {
  parseWith,
  readJsonBody,
  requireParam,
  setSessionCookie,
} from '../http.js';

const APP_NAME = 'code-review-workflow2';
const APP_VERSION = '0.0.0';

function dataDirLabel(appHome: string): string {
  const home = os.homedir();
  const toPosix = (value: string): string => value.split(String.fromCharCode(92)).join('/');
  const normalizedHome = toPosix(home).toLowerCase();
  const normalizedApp = toPosix(appHome);
  if (normalizedApp.toLowerCase().startsWith(`${normalizedHome}/`)) {
    return `~/${normalizedApp.slice(normalizedHome.length + 1)}`;
  }
  if (normalizedApp.toLowerCase() === normalizedHome) return '~';
  return '自定义数据目录';
}

function tokenMatches(candidate: string, expected: string): boolean {
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Extracts a readable probe outcome from either a fake object or real core result. */
function probeSummary(result: unknown): { ok: boolean; message: string } {
  if (result !== null && typeof result === 'object') {
    const record = result as Record<string, unknown>;
    const ok = typeof record.ok === 'boolean' ? record.ok : true;
    const error = typeof record.error === 'string' ? record.error : undefined;
    const message = typeof record.message === 'string' ? record.message : undefined;
    return { ok, message: ok ? (message ?? '模型连通性正常') : (error ?? message ?? '连通性测试失败') };
  }
  return { ok: true, message: '模型连通性正常' };
}

/** Health, auth, bootstrap, config and workspace routes. */
export function registerSystemRoutes(app: Hono, ctx: ServerContext): void {
  app.get('/api/health', (c: Context) => {
    const body: HealthDto = {
      status: 'ok',
      name: APP_NAME,
      version: APP_VERSION,
      coreAvailable: ctx.coreAvailable,
    };
    return c.json(body);
  });

  app.post('/api/auth/session', async (c: Context) => {
    const raw = await readJsonBody(c);
    const body = parseWith(AuthSessionRequestSchema, raw, '认证请求格式不正确');
    if (!tokenMatches(body.token, ctx.token)) {
      throw new ApiError(401, 'unauthorized', 'token 无效或已过期');
    }
    setSessionCookie(c, ctx.token);
    const response: AuthSessionResponse = { authenticated: true };
    return c.json(response);
  });

  app.get('/api/bootstrap', (c: Context) => {
    const workflows = ctx.listWorkflows().map((entry) => {
      const latest = ctx.specPatches.latestApproved(entry.id);
      const revisions = ctx.specPatches.list(entry.id);
      return {
        id: entry.id,
        name: entry.spec.name,
        ...(entry.spec.description !== undefined ? { description: entry.spec.description } : {}),
        tags: entry.spec.metadata?.tags ?? [],
        source: entry.source,
        specHash: latest?.specHash ?? entry.specHash,
        ...(latest !== undefined ? { latestRevisionId: latest.id } : {}),
        revisionCount: revisions.length,
        pendingPatches: revisions.filter((revision) => revision.status === 'proposed').length,
      };
    });
    const config = ctx.settingsSnapshot();
    const body: BootstrapDto = {
      app: {
        name: APP_NAME,
        version: APP_VERSION,
        coreAvailable: ctx.coreAvailable,
        dataDirLabel: dataDirLabel(ctx.appHome),
      },
      config,
      workspaces: ctx.listWorkspaces(),
      sessions: ctx.sessionService.listSessions(),
      workflows,
      approvals: { pending: ctx.listApprovals({ status: 'pending' }).length },
    };
    return c.json(body);
  });

  app.get('/api/config', (c: Context) => {
    const snapshot: SettingsSnapshotDto = ctx.settingsSnapshot();
    return c.json(snapshot);
  });

  app.put('/api/config', async (c: Context) => {
    const raw = await readJsonBody(c);
    const patch = parseWith(ConfigUpdateRequestSchema, raw, '配置更新校验失败');
    ctx.settings.update(patch);
    const snapshot: SettingsSnapshotDto = ctx.settingsSnapshot();
    return c.json(snapshot);
  });

  app.post('/api/config/test', async (c: Context) => {
    const raw = await readJsonBody(c, { allowEmpty: true });
    const body = parseWith(ConfigTestRequestSchema, raw, '连通性测试参数不正确');
    const settings = ctx.settingsSnapshot().settings;
    const modelRef = body.modelRef ?? settings.modelRef ?? 'default';
    if (!ctx.coreAvailable) {
      throw new ApiError(503, 'core_unavailable', '核心运行时不可用：请先同步并启用真实 core');
    }
    try {
      const result = await ctx.core.llm.probe({
        modelRef,
        model: modelRef.includes('/') ? modelRef.slice(modelRef.indexOf('/') + 1) : modelRef,
      });
      const summary = probeSummary(result);
      const response: ConfigTestResponseDto = {
        ok: summary.ok,
        modelRef,
        message: ctx.sanitize(summary.message),
      };
      return c.json(response);
    } catch (error) {
      const response: ConfigTestResponseDto = {
        ok: false,
        modelRef,
        message: ctx.sanitize(error instanceof Error ? error.message : String(error)),
      };
      return c.json(response);
    }
  });

  app.post('/api/config/import-legacy', (c: Context) => {
    const result = ctx.settings.importLegacy();
    const response: LegacyImportResponseDto = result;
    return c.json(response);
  });

  app.get('/api/workspaces', (c: Context) => {
    const response: WorkspaceListResponseDto = { workspaces: ctx.listWorkspaces() };
    return c.json(response);
  });

  app.post('/api/workspaces', async (c: Context) => {
    const raw = await readJsonBody(c);
    const body = parseWith(CreateWorkspaceRequestSchema, raw, '工作区参数不正确');
    const workspace: WorkspaceSummaryDto = ctx.addWorkspace({
      path: body.path,
      ...(body.name !== undefined ? { name: body.name } : {}),
    });
    return c.json(workspace, 201);
  });

  app.delete('/api/workspaces/:id', (c: Context) => {
    const id = requireParam(c, 'id');
    if (!/^ws_[a-f0-9]{8}$/.test(id)) {
      throw new ApiError(422, 'validation_failed', '无效的工作区 id');
    }
    const removed = ctx.removeWorkspace(id);
    if (!removed) throw new ApiError(404, 'not_found', `工作区不存在：${id}`);
    return c.json({ removed: true });
  });

  app.get('/api/workspaces/:id', (c: Context) => {
    const id = requireParam(c, 'id');
    const workspace = ctx.listWorkspaces().find((item) => item.id === id);
    if (workspace === undefined) throw new ApiError(404, 'not_found', `工作区不存在：${id}`);
    return c.json(workspace);
  });

}
