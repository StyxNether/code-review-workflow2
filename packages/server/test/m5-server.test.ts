import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeAllSqliteOwners } from '@crw2/workflow';
import {
  cleanupTestResources,
  makeTempDir,
  startTestServer,
  type TestServer,
} from './helpers.js';

afterEach(async () => {
  await cleanupTestResources();
  closeAllSqliteOwners();
});

function extractCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie');
  expect(setCookie).toBeTruthy();
  expect(setCookie).toContain('HttpOnly');
  expect(setCookie).toContain('SameSite=Strict');
  return setCookie!.split(';')[0]!;
}

describe('M5 server: security baseline, auth, error envelopes and config', () => {
  it('enforces loopback host/origin, token->cookie auth, CSP and error envelopes', async () => {
    const server = await startTestServer();
    const health = await server.json<{ status: string; coreAvailable: boolean }>('/api/health', {
      auth: false,
    });
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');
    expect(health.body.coreAvailable).toBe(true);

    const unauth = await server.json<{ error: { code: string; message: string } }>('/api/runs', {
      auth: false,
    });
    expect(unauth.status).toBe(401);
    expect(unauth.body.error.code).toBe('unauthorized');
    expect(unauth.body.error.message.length).toBeGreaterThan(0);

    const badToken = await server.json<{ error: { code: string } }>('/api/auth/session', {
      method: 'POST',
      body: { token: 'wrong-token' },
      auth: false,
    });
    expect(badToken.status).toBe(401);
    expect(badToken.body.error.code).toBe('unauthorized');

    const auth = await server.json<{ authenticated: boolean }>('/api/auth/session', {
      method: 'POST',
      body: { token: server.token },
      auth: false,
    });
    expect(auth.status).toBe(200);
    expect(auth.body.authenticated).toBe(true);
    const cookie = extractCookie(auth.res);

    const viaCookie = await server.json<{ app: { name: string } }>('/api/bootstrap', {
      auth: false,
      cookie,
    });
    expect(viaCookie.status).toBe(200);
    expect(viaCookie.body.app.name).toBe('code-review-workflow2');
    expect(JSON.stringify(viaCookie.body)).not.toContain(server.dir);
    expect(viaCookie.res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(viaCookie.res.headers.get('content-security-policy')).not.toContain('unsafe-inline');
    expect(viaCookie.res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(viaCookie.res.headers.get('x-frame-options')).toBe('DENY');

    const bearer = await server.json('/api/bootstrap', { auth: true });
    expect(bearer.status).toBe(200);

    const badOrigin = await server.json<{ error: { code: string } }>('/api/bootstrap', {
      headers: { origin: 'https://evil.example' },
    });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.body.error.code).toBe('forbidden');

    const badHost = await server.json<{ error: { code: string } }>('/api/bootstrap', {
      headers: { host: 'evil.example' },
    });
    expect(badHost.status).toBe(403);
    expect(badHost.body.error.code).toBe('forbidden');

    const missing = await server.json<{ error: { code: string } }>('/api/does-not-exist');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('not_found');
    for (const response of [unauth.res, badOrigin.res, missing.res]) {
      expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    }

    const badJson = await server.json<{ error: { code: string } }>('/api/runs', {
      method: 'POST',
      body: '{not-json',
    });
    expect(badJson.status).toBe(400);
    expect(badJson.body.error.code).toBe('bad_request');

    const unknownWorkflow = await server.json<{ error: { code: string } }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'no-such-workflow' },
    });
    expect(unknownWorkflow.status).toBe(404);
    expect(unknownWorkflow.body.error.code).toBe('not_found');

    const invalidBody = await server.json<{ error: { code: string; details?: unknown } }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'single-review', maxIterations: 99 },
    });
    expect(invalidBody.status).toBe(422);
    expect(invalidBody.body.error.code).toBe('validation_failed');

    for (const badInput of [
      { _nodeExecutions: ['x'] },
      { usage: { calls: 999 } },
      { maxIterations: 999 },
      { roundsMode: 'weird' },
      { severeOnly: 'yes' },
    ]) {
      const res = await server.json<{ error: { code: string; message: string } }>('/api/runs', {
        method: 'POST',
        body: { workflowId: 'single-review', input: badInput },
      });
      expect(res.status, JSON.stringify(badInput)).toBe(422);
      expect(res.body.error.code).toBe('validation_failed');
    }

    const traversal = await server.json<{ error: { code: string } }>(
      '/api/runs/..%2F..%2Fetc/events',
    );
    expect(traversal.status).toBe(404);
    expect(traversal.body.error.code).toBe('not_found');
    const traversalControl = await server.json<{ error: { code: string } }>(
      '/api/runs/..%2F..%2Fetc/restart',
      { method: 'POST', body: {} },
    );
    expect(traversalControl.status).toBe(404);
  });

  it('serves the SPA bundle with strict security headers and blocks traversal', async () => {
    const webDir = makeTempDir('crw2-webdist-');
    fs.writeFileSync(
      path.join(webDir, 'index.html'),
      '<!doctype html><html><body><div id="root"></div></body></html>',
    );
    fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(webDir, 'assets', 'app.js'), 'console.log("ok");');
    const server = await startTestServer({ webDistDir: webDir });
    const index = await server.request('/', { auth: false });
    expect(index.status).toBe(200);
    expect(index.headers.get('content-type')).toContain('text/html');
    expect(index.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(index.headers.get('x-frame-options')).toBe('DENY');
    expect(index.headers.get('referrer-policy')).toBe('no-referrer');
    const deepLink = await server.request('/runs/r-20260101-0001', { auth: false });
    expect(deepLink.status).toBe(200);
    expect(await deepLink.text()).toContain('<div id="root"></div>');
    const asset = await server.request('/assets/app.js', { auth: false });
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toContain('text/javascript');
    const traversal = await server.request('/..%2F..%2Fsecret.txt', { auth: false });
    expect(traversal.status).toBe(404);
    const apiMissing = await server.json<{ error: { code: string } }>('/api/nope');
    expect(apiMissing.status).toBe(404);
    expect(apiMissing.res.headers.get('content-security-policy')).toContain("default-src 'self'");
  });

  it('rejects config writes with 409 when the existing settings file is invalid', async () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ rounds: { default: 9, limit: 2 } }),
    );
    const server = await startTestServer({ dir });
    const res = await server.json<{ error: { code: string; message: string } }>('/api/config', {
      method: 'PUT',
      body: { permissionMode: 'auto' },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('conflict');
    expect(res.body.error.message).toContain('拒绝静默覆盖');
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) as {
      rounds: { default: number; limit: number };
    };
    expect(raw.rounds).toEqual({ default: 9, limit: 2 });
  });

  it('validates settings with shared semantics, rejects bad rounds/thinking and imports legacy config idempotently', async () => {
    const legacyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-legacy-'));
    fs.writeFileSync(
      path.join(legacyHome, 'models.json'),
      JSON.stringify({
        default: 'Provider/model-x',
        providers: [
          {
            name: 'Provider',
            base_url: 'https://example.invalid',
            api_key: 'sk-test-not-real',
            models: ['model-x'],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(legacyHome, 'settings.json'),
      JSON.stringify({ permissionMode: 'full', thinking: 'low', rounds: { default: 1, limit: 2 } }),
    );
    try {
      const server = await startTestServer({ legacyHome });
      const initial = await server.json<{
        settings: { rounds: { default: number; limit: number }; permissionMode: string };
        valid: boolean;
      }>('/api/config');
      expect(initial.status).toBe(200);
      expect(initial.body.valid).toBe(true);
      expect(initial.body.settings.rounds).toEqual({ default: 3, limit: 10 });
      expect(initial.body.settings.permissionMode).toBe('ask');

      const updated = await server.json<{
        settings: { rounds: { default: number; limit: number }; permissionMode: string; thinking: string };
      }>('/api/config', {
        method: 'PUT',
        body: { rounds: { default: 2, limit: 5 }, permissionMode: 'auto', thinking: 'high' },
      });
      expect(updated.status).toBe(200);
      expect(updated.body.settings.rounds).toEqual({ default: 2, limit: 5 });
      expect(updated.body.settings.permissionMode).toBe('auto');
      expect(updated.body.settings.thinking).toBe('high');
      const stored = JSON.parse(fs.readFileSync(path.join(server.dir, 'settings.json'), 'utf8')) as {
        rounds: { default: number; limit: number };
      };
      expect(stored.rounds).toEqual({ default: 2, limit: 5 });

      const badRounds = await server.json<{ error: { code: string; message: string } }>('/api/config', {
        method: 'PUT',
        body: { rounds: { default: 6, limit: 5 } },
      });
      expect(badRounds.status).toBe(422);
      expect(badRounds.body.error.code).toBe('validation_failed');
      expect(badRounds.body.error.message).toContain('0 ≤ default ≤ limit ≤ 20');

      const badThinking = await server.json<{ error: { code: string; message: string } }>('/api/config', {
        method: 'PUT',
        body: { thinking: 'ultra' },
      });
      expect(badThinking.status).toBe(422);
      expect(badThinking.body.error.message).toContain('可用挡位');

      const unknownKey = await server.json<{ error: { code: string } }>('/api/config', {
        method: 'PUT',
        body: { bogus: true },
      });
      expect(unknownKey.status).toBe(422);

      const probe = await server.json<{ ok: boolean; modelRef: string }>('/api/config/test', {
        method: 'POST',
        body: { modelRef: 'fake:scripted' },
      });
      expect(probe.status).toBe(200);
      expect(probe.body.ok).toBe(true);
      expect(probe.body.modelRef).toBe('fake:scripted');

      // Start legacy import from a clean target settings file so values are actually imported.
      fs.rmSync(path.join(server.dir, 'settings.json'), { force: true });
      const imported = await server.json<{
        sourceFound: boolean;
        models: { status: string };
        settings: { status: string; importedKeys: string[]; conflicts: string[] };
      }>('/api/config/import-legacy', { method: 'POST' });
      expect(imported.status).toBe(200);
      expect(imported.body.sourceFound).toBe(true);
      expect(imported.body.models.status).toBe('imported');
      expect(imported.body.settings.importedKeys).toEqual(
        expect.arrayContaining(['permissionMode', 'thinking', 'rounds']),
      );
      expect(imported.body.settings.conflicts).toEqual([]);
      expect(fs.existsSync(path.join(server.dir, 'models.json'))).toBe(true);

      const again = await server.json<{
        models: { status: string };
        settings: { status: string; importedKeys: string[] };
      }>('/api/config/import-legacy', { method: 'POST' });
      expect(again.body.models.status).toBe('already_imported');
      expect(again.body.settings.status).toBe('already_imported');
      expect(again.body.settings.importedKeys).toEqual([]);

      // Change a conflicting legacy value: target keeps its value and lists the conflict.
      fs.writeFileSync(
        path.join(legacyHome, 'settings.json'),
        JSON.stringify({ permissionMode: 'ask', thinking: 'low' }),
      );
      const conflict = await server.json<{
        settings: { status: string; conflicts: string[] };
      }>('/api/config/import-legacy', { method: 'POST' });
      expect(conflict.body.settings.status).toBe('conflict');
      expect(conflict.body.settings.conflicts.join(' ')).toContain('permissionMode');
      const afterConflict = await server.json<{ settings: { permissionMode: string } }>('/api/config');
      expect(afterConflict.body.settings.permissionMode).toBe('full');
    } finally {
      try {
        fs.rmSync(legacyHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 30 });
      } catch {
        // best-effort legacy fixture cleanup
      }
    }
  });

  it('manages workspaces and role memory browse/correct/compact/rollback', async () => {
    const server: TestServer = await startTestServer();
    const workspaceDir = makeTempDir('crw2-ws-');
    const created = await server.json<{ id: string; path: string; name: string }>('/api/workspaces', {
      method: 'POST',
      body: { path: workspaceDir, name: '演示工作区' },
    });
    expect(created.status).toBe(201);
    expect(created.body.id).toMatch(/^ws_[a-f0-9]{8}$/);
    expect(created.body.name).toBe('演示工作区');
    const dup = await server.json<{ id: string }>('/api/workspaces', {
      method: 'POST',
      body: { path: workspaceDir },
    });
    expect(dup.status).toBe(201);
    expect(dup.body.id).toBe(created.body.id);
    const list = await server.json<{ workspaces: unknown[] }>('/api/workspaces');
    expect(list.body.workspaces).toHaveLength(1);
    const rootRejected = await server.json<{ error: { code: string } }>('/api/workspaces', {
      method: 'POST',
      body: { path: path.parse(workspaceDir).root },
    });
    expect(rootRejected.status).toBe(400);

    // Seed role memory directly through the service, then exercise HTTP routes.
    const memory = server.handle.ctx.roleMemory;
    const seed = memory.rememberCandidate({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      candidate: {
        key: '边界检查',
        content: '审查时应重点检查空输入与边界条件',
        kind: 'semantic',
        importance: 0.8,
        evidence: [{ type: 'run', ref: 'r-20260406-0001' }],
      },
      actor: 'node',
      idempotencyKey: 'seed-1',
    });
    expect(seed.accepted).toBe(true);
    const entryId = seed.id!;
    const nowIso = new Date().toISOString();
    for (const [suffix, key] of [
      ['a', '分期修复'],
      ['b', 'staging 修复约定'],
    ] as const) {
      memory.appendEvent({
        type: 'add',
        role: 'reviewer',
        scope: 'project',
        projectId: 'proj-1',
        actor: 'node',
        ts: nowIso,
        idempotencyKey: `seed-compact-${suffix}`,
        entry: {
          id: `rm_seedcompact${suffix}`,
          role: 'reviewer',
          scope: 'project',
          projectId: 'proj-1',
          kind: 'semantic',
          key,
          content: `修复时只写 staging 并在说明中引用对应 finding 编号 ${suffix}`,
          evidence: [{ type: 'run', ref: `r-20260406-000${suffix === 'a' ? '2' : '3'}` }],
          status: 'active',
          importance: 0.6,
          authoredBy: 'node',
          createdAt: nowIso,
          updatedAt: nowIso,
          accessCount: 0,
        },
      });
    }

    const roles = await server.json<{
      roles: Array<{ role: string; entries: number; activeEntries: number; hasMarkdown: boolean }>;
    }>('/api/memory/roles');
    expect(roles.status).toBe(200);
    const reviewer = roles.body.roles.find((item) => item.role === 'reviewer');
    expect(reviewer).toBeDefined();
    expect(reviewer!.entries).toBeGreaterThanOrEqual(1);
    expect(reviewer!.hasMarkdown).toBe(true);

    const detail = await server.json<{
      entries: Array<{ id: string; content: string; authoredBy: string }>;
      events: unknown[];
      markdown: string;
    }>('/api/memory/roles/reviewer?scope=project&projectId=proj-1');
    expect(detail.status).toBe(200);
    expect(detail.body.entries.some((entry) => entry.id === entryId)).toBe(true);
    expect(detail.body.events.length).toBeGreaterThan(0);
    expect(detail.body.markdown).toContain('reviewer');

    const corrected = await server.json<{
      duplicate: boolean;
      entry: { content: string; authoredBy: string };
    }>(`/api/memory/roles/reviewer/entries/${entryId}/correct`, {
      method: 'POST',
      body: {
        scope: 'project',
        projectId: 'proj-1',
        content: '审查时优先检查空输入、边界与错误处理',
        reason: '用户修正',
      },
    });
    expect(corrected.status).toBe(200);
    expect(corrected.body.duplicate).toBe(false);
    expect(corrected.body.entry.content).toBe('审查时优先检查空输入、边界与错误处理');
    expect(corrected.body.entry.authoredBy).toBe('user');

    const compressed = await server.json<{
      batchId: string;
      merged: Array<{ representativeId: string; mergedIds: string[] }>;
      skippedUserIds: string[];
    }>('/api/memory/roles/reviewer/compact', {
      method: 'POST',
      body: { scope: 'project', projectId: 'proj-1', reason: 'manual' },
    });
    expect(compressed.status).toBe(200);
    expect(compressed.body.batchId).toMatch(/^cmp_/);
    expect(compressed.body.merged.length).toBeGreaterThanOrEqual(1);

    const detailAfter = await server.json<{
      compactions: Array<{ batchId: string }>;
      entries: Array<{ authoredBy: string }>;
    }>('/api/memory/roles/reviewer?scope=project&projectId=proj-1&includeInactive=1');
    expect(detailAfter.body.compactions.some((item) => item.batchId === compressed.body.batchId)).toBe(true);
    // User-authored corrected entry must survive compaction.
    expect(detailAfter.body.entries.some((entry) => entry.authoredBy === 'user')).toBe(true);

    const rolledBack = await server.json<{ rolledBack: boolean; alreadyRolledBack: boolean }>(
      '/api/memory/roles/reviewer/rollback',
      {
        method: 'POST',
        body: { batchId: compressed.body.batchId, reason: 'mistake' },
      },
    );
    expect(rolledBack.status).toBe(200);
    expect(rolledBack.body.rolledBack).toBe(true);
    const rolledAgain = await server.json<{ rolledBack: boolean; alreadyRolledBack: boolean }>(
      '/api/memory/roles/reviewer/rollback',
      {
        method: 'POST',
        body: { batchId: compressed.body.batchId },
      },
    );
    expect(rolledAgain.body.alreadyRolledBack).toBe(true);

    const removed = await server.json<{ removed: boolean }>(`/api/workspaces/${created.body.id}`, {
      method: 'DELETE',
    });
    expect(removed.status).toBe(200);
    expect(removed.body.removed).toBe(true);
    const removedAgain = await server.json<{ error: { code: string } }>(
      `/api/workspaces/${created.body.id}`,
      { method: 'DELETE' },
    );
    expect(removedAgain.status).toBe(404);
  });
});
