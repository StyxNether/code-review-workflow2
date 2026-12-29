import fs from 'node:fs';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import {
  MemoryCompactRequestSchema,
  MemoryCorrectRequestSchema,
  MemoryRollbackRequestSchema,
  ROLE_MEMORY_ROLE_PATTERN,
  RoleMemoryError,
  type RoleMemoryCompactionDto,
  type RoleMemoryDetailResponseDto,
  type RoleMemoryEntry,
  type RoleMemoryListResponseDto,
  type RoleMemoryRoleSummaryDto,
  type RoleMemoryScope,
} from '@crw2/workflow';
import type { ServerContext } from '../context.js';
import { parseWith, readJsonBody, requireParam } from '../http.js';

function assertRole(role: string): void {
  if (!ROLE_MEMORY_ROLE_PATTERN.test(role)) {
    throw new RoleMemoryError('invalid_role', `无效的角色 id：${role}`);
  }
}

function parseScope(value: string | undefined): RoleMemoryScope | undefined {
  if (value === undefined || value === '') return undefined;
  if (value !== 'session' && value !== 'project') {
    throw new RoleMemoryError('scope_mismatch', 'scope 只支持 session 或 project');
  }
  return value;
}

function listCompactions(ctx: ServerContext, role: string): RoleMemoryCompactionDto[] {
  const rows = ctx.owner
    .prepare(
      `SELECT batch_id, role, scope, scope_id, reason, created_at, rolled_back_at
       FROM role_memory_compactions WHERE role = ? ORDER BY created_at DESC, batch_id DESC`,
    )
    .all(role) as Array<{
    batch_id: string;
    role: string;
    scope: string;
    scope_id: string;
    reason: string | null;
    created_at: string;
    rolled_back_at: string | null;
  }>;
  return rows.map((row) => ({
    batchId: row.batch_id,
    role: row.role,
    scope: row.scope === 'session' ? 'session' : 'project',
    scopeId: row.scope_id,
    ...(row.reason !== null ? { reason: row.reason } : {}),
    createdAt: row.created_at,
    ...(row.rolled_back_at !== null ? { rolledBackAt: row.rolled_back_at } : {}),
  }));
}

function discoverRoles(ctx: ServerContext): string[] {
  const roles = new Set<string>();
  const rolesDir = path.join(ctx.appHome, 'memory', 'roles');
  if (fs.existsSync(rolesDir)) {
    try {
      for (const entry of fs.readdirSync(rolesDir, { withFileTypes: true })) {
        if (entry.isDirectory() && ROLE_MEMORY_ROLE_PATTERN.test(entry.name)) roles.add(entry.name);
      }
    } catch {
      // ignore unreadable roles directory; SQLite projection below still lists roles
    }
  }
  const rows = ctx.owner
    .prepare('SELECT DISTINCT role FROM role_memory_entries ORDER BY role ASC')
    .all() as Array<{ role: string }>;
  for (const row of rows) {
    if (ROLE_MEMORY_ROLE_PATTERN.test(row.role)) roles.add(row.role);
  }
  return [...roles].sort();
}

/** Role memory browse, correct (append), compact and rollback routes. */
export function registerMemoryRoutes(app: Hono, ctx: ServerContext): void {
  app.get('/api/memory/roles', (c: Context) => {
    const roles: RoleMemoryRoleSummaryDto[] = discoverRoles(ctx).map((role) => {
      const allEntries = ctx.roleMemory.listEntries({ role, includeInactive: true });
      const activeEntries = allEntries.filter((entry) => entry.status === 'active').length;
      return {
        role,
        entries: allEntries.length,
        activeEntries,
        hasMarkdown: ctx.roleMemory.readMemoryMarkdown(role) !== undefined,
        eventCount: ctx.roleMemory.listEvents(role).length,
      };
    });
    const response: RoleMemoryListResponseDto = { roles };
    return c.json(response);
  });

  app.get('/api/memory/roles/:role', (c: Context) => {
    const role = requireParam(c, 'role');
    assertRole(role);
    const scope = parseScope(c.req.query('scope'));
    const sessionId = c.req.query('sessionId');
    const projectId = c.req.query('projectId');
    const statusRaw = c.req.query('status');
    const includeInactive =
      c.req.query('includeInactive') === '1' || c.req.query('includeInactive') === 'true';
    const search = c.req.query('search')?.trim().toLowerCase();
    if (scope === 'session' && (sessionId === undefined || sessionId === '')) {
      throw new RoleMemoryError('scope_required', 'scope=session 需要 sessionId');
    }
    if (scope === 'project' && (projectId === undefined || projectId === '')) {
      throw new RoleMemoryError('scope_required', 'scope=project 需要 projectId');
    }
    const validStatuses = new Set(['active', 'superseded', 'expired']);
    if (statusRaw !== undefined && statusRaw !== '' && !validStatuses.has(statusRaw)) {
      throw new RoleMemoryError('invalid_event', 'status 只支持 active/superseded/expired');
    }
    let entries: RoleMemoryEntry[] = ctx.roleMemory.listEntries({
      role,
      ...(scope !== undefined ? { scope } : {}),
      ...(sessionId !== undefined && sessionId !== '' ? { sessionId } : {}),
      ...(projectId !== undefined && projectId !== '' ? { projectId } : {}),
      ...(statusRaw !== undefined && statusRaw !== '' && validStatuses.has(statusRaw)
        ? { status: statusRaw as RoleMemoryEntry['status'] }
        : {}),
      ...(includeInactive || (statusRaw !== undefined && statusRaw !== '') ? { includeInactive: true } : {}),
    });
    if (search !== undefined && search.length > 0) {
      entries = entries.filter(
        (entry) =>
          entry.content.toLowerCase().includes(search) ||
          entry.key.toLowerCase().includes(search) ||
          entry.id.toLowerCase().includes(search),
      );
    }
    const response: RoleMemoryDetailResponseDto = {
      role,
      entries,
      events: ctx.roleMemory.listEvents(role),
      ...(ctx.roleMemory.readMemoryMarkdown(role) !== undefined
        ? { markdown: ctx.roleMemory.readMemoryMarkdown(role) }
        : {}),
      compactions: listCompactions(ctx, role),
    };
    return c.json(response);
  });

  app.post('/api/memory/roles/:role/entries/:entryId/correct', async (c: Context) => {
    const role = requireParam(c, 'role');
    const entryId = requireParam(c, 'entryId');
    assertRole(role);
    const raw = await readJsonBody(c);
    const body = parseWith(MemoryCorrectRequestSchema, raw, '记忆修正参数不正确');
    const result = ctx.roleMemory.correctEntry({
      role,
      scope: body.scope,
      ...(body.sessionId !== undefined ? { sessionId: body.sessionId } : {}),
      ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
      targetId: entryId,
      ...(body.content !== undefined ? { content: body.content } : {}),
      ...(body.key !== undefined ? { key: body.key } : {}),
      ...(body.kind !== undefined ? { kind: body.kind } : {}),
      ...(body.importance !== undefined ? { importance: body.importance } : {}),
      ...(body.validUntil !== undefined ? { validUntil: body.validUntil } : {}),
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });
    return c.json(result);
  });

  app.post('/api/memory/roles/:role/compact', async (c: Context) => {
    const role = requireParam(c, 'role');
    assertRole(role);
    const raw = await readJsonBody(c);
    const body = parseWith(MemoryCompactRequestSchema, raw, '记忆整理参数不正确');
    const result = ctx.roleMemory.compact({
      role,
      scope: body.scope,
      ...(body.sessionId !== undefined ? { sessionId: body.sessionId } : {}),
      ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });
    return c.json(result);
  });

  app.post('/api/memory/roles/:role/rollback', async (c: Context) => {
    const role = requireParam(c, 'role');
    assertRole(role);
    const raw = await readJsonBody(c);
    const body = parseWith(MemoryRollbackRequestSchema, raw, '记忆回滚参数不正确');
    const result = ctx.roleMemory.rollbackBatch({
      role,
      batchId: body.batchId,
      actor: 'user',
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });
    return c.json(result);
  });
}
