import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ROLE_MEMORY_ACCESS_CAP,
  type ROLE_MEMORY_LIMITS,
  ROLE_MEMORY_RECENCY_HALF_LIFE_DAYS,
  ROLE_MEMORY_SCORE_WEIGHTS,
  RoleMemoryEntrySchema,
  RoleMemoryError,
  RoleMemoryEventSchema,
  RoleMemoryService,
  bm25ToRelevance,
  closeAllSqliteOwners,
  getSqliteOwner,
  migrateSqliteSchema,
  type RoleMemoryEntry,
  type RoleMemoryEvidence,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

type MemoryOwner = ReturnType<typeof getSqliteOwner>;

function wrapOwner(
  owner: MemoryOwner,
  hooks: {
    readonly blockPrepare?: (sql: string) => boolean;
    readonly afterTransaction?: (callIndex: number) => void;
  },
): MemoryOwner {
  const originalPrepare = owner.prepare.bind(owner);
  const originalTransaction = owner.transaction.bind(owner);
  let transactionCount = 0;
  return new Proxy(owner, {
    get(target, prop, receiver) {
      if (prop === 'prepare') {
        return (sql: string) => {
          if (hooks.blockPrepare?.(sql) === true) {
            throw new Error(`injected prepare failure: ${sql.slice(0, 60)}`);
          }
          return originalPrepare(sql);
        };
      }
      if (prop === 'transaction') {
        return <T>(fn: () => T, options?: Parameters<MemoryOwner['transaction']>[1]): T => {
          const result = originalTransaction(fn, options);
          transactionCount += 1;
          hooks.afterTransaction?.(transactionCount);
          return result;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function setupMemory(options: {
  readonly limits?: Partial<Record<keyof typeof ROLE_MEMORY_LIMITS, number>>;
  readonly clock?: { current: string };
  readonly lockStaleMs?: number;
  readonly wrapOwner?: (owner: MemoryOwner) => MemoryOwner;
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-m3-memory-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
  migrateSqliteSchema(owner);
  const clock = options.clock ?? { current: '2026-03-01T00:00:00.000Z' };
  const serviceOwner = options.wrapOwner?.(owner) ?? owner;
  const service = new RoleMemoryService({
    rootDir: dir,
    owner: serviceOwner,
    now: () => new Date(clock.current),
    ...(options.limits !== undefined ? { limits: options.limits } : {}),
    ...(options.lockStaleMs !== undefined ? { lockStaleMs: options.lockStaleMs } : {}),
  });
  return { dir, owner, service, clock };
}

function evidence(ref: string, type: RoleMemoryEvidence['type'] = 'run'): RoleMemoryEvidence[] {
  return [{ type, ref }];
}

function directEntry(overrides: Partial<RoleMemoryEntry> & { id: string; key: string; content: string }): RoleMemoryEntry {
  const base: Record<string, unknown> = {
    role: 'reviewer',
    scope: 'project',
    projectId: 'proj-1',
    kind: 'semantic',
    evidence: evidence('r-20260301-0001'),
    status: 'active',
    importance: 0.5,
    authoredBy: 'node',
    createdAt: '2026-03-01T00:00:00.000Z',
    updatedAt: '2026-03-01T00:00:00.000Z',
    accessCount: 0,
    ...overrides,
  };
  if (base.scope === 'session') delete base.projectId;
  return RoleMemoryEntrySchema.parse(base);
}

function remember(
  service: RoleMemoryService,
  key: string,
  content: string,
  extra: {
    readonly role?: string;
    readonly projectId?: string;
    readonly sessionId?: string;
    readonly scope?: 'project' | 'session';
    readonly idempotencyKey?: string;
    readonly actor?: 'user' | 'system' | 'node';
    readonly kind?: 'semantic' | 'episodic' | 'procedural';
    readonly importance?: number;
    readonly validUntil?: string;
    readonly ttlSeconds?: number;
    readonly ref?: string;
  } = {},
) {
  return service.rememberCandidate({
    role: extra.role ?? 'reviewer',
    scope: extra.scope ?? 'project',
    ...(extra.scope === 'session'
      ? { sessionId: extra.sessionId ?? 's-20260301-0001' }
      : { projectId: extra.projectId ?? 'proj-1' }),
    actor: extra.actor ?? 'node',
    ...(extra.idempotencyKey !== undefined ? { idempotencyKey: extra.idempotencyKey } : {}),
    candidate: {
      key,
      content,
      ...(extra.kind !== undefined ? { kind: extra.kind } : {}),
      ...(extra.importance !== undefined ? { importance: extra.importance } : {}),
      ...(extra.validUntil !== undefined ? { validUntil: extra.validUntil } : {}),
      ...(extra.ttlSeconds !== undefined ? { ttlSeconds: extra.ttlSeconds } : {}),
      evidence: evidence(extra.ref ?? 'r-20260301-0001'),
    },
  });
}

describe('M3 RoleMemoryService: canonical events, projection, write pipeline', () => {
  it('validates event schema strictly', () => {
    expect(
      RoleMemoryEventSchema.safeParse({
        eventId: 'me_1234',
        type: 'add',
        role: 'reviewer',
        scope: 'project',
        actor: 'user',
        ts: '2026-03-01T00:00:00.000Z',
        idempotencyKey: 'k1',
      }).success,
    ).toBe(false);
    expect(
      RoleMemoryEventSchema.safeParse({
        eventId: 'me_1234',
        type: 'add',
        role: 'reviewer',
        scope: 'session',
        sessionId: 's-1',
        projectId: 'p-1',
        actor: 'user',
        ts: '2026-03-01T00:00:00.000Z',
        idempotencyKey: 'k1',
      }).success,
    ).toBe(false);
    expect(
      RoleMemoryEventSchema.safeParse({
        eventId: 'me_1234',
        type: 'expire',
        role: 'reviewer',
        scope: 'project',
        projectId: 'p-1',
        actor: 'user',
        ts: '2026-03-01T00:00:00.000Z',
        idempotencyKey: 'k1',
      }).success,
    ).toBe(false);
  });

  it('appends canonical events.jsonl, updates projections and renders MEMORY.md', () => {
    const { service } = setupMemory();
    const first = remember(service, 'Avoid Zero', '审查时注意除零边界', {
      idempotencyKey: 'idem-1',
      importance: 0.7,
    });
    expect(first).toMatchObject({ accepted: true, action: 'added' });
    expect(first.id).toMatch(/^rm_/);
    const eventsPath = service.eventsPath('reviewer');
    expect(fs.existsSync(eventsPath)).toBe(true);
    const lines = fs.readFileSync(eventsPath, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const event = RoleMemoryEventSchema.parse(JSON.parse(lines[0]!));
    expect(event).toMatchObject({
      type: 'add',
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      actor: 'node',
      idempotencyKey: 'idem-1',
    });
    expect(event.entry?.key).toBe('avoid zero');
    expect(event.entry?.authoredBy).toBe('node');
    expect(service.verifyProjection('reviewer').ok).toBe(true);
    const entries = service.listEntries({ role: 'reviewer' });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ id: first.id, status: 'active', accessCount: 0 });
    const md = service.readMemoryMarkdown('reviewer') ?? '';
    expect(md).toContain('# Role Memory — reviewer');
    expect(md).toContain('只读投影');
    expect(md).toContain('avoid zero');
    expect(md).toContain('审查时注意除零边界');
    const projection = service.owner
      .prepare('SELECT * FROM role_memory_projection WHERE role = ?')
      .get('reviewer') as { byte_offset: number; line_count: number };
    expect(projection.byte_offset).toBeGreaterThan(0);
    expect(projection.line_count).toBe(1);
  });

  it('dedupes idempotency keys, treats equivalent candidates as use and conflicts as supersede', () => {
    const { service } = setupMemory();
    const first = remember(service, 'naming', '函数使用驼峰命名', { idempotencyKey: 'idem-a' });
    expect(first.action).toBe('added');
    const duplicate = remember(service, 'naming', '函数使用驼峰命名', { idempotencyKey: 'idem-a' });
    expect(duplicate).toMatchObject({ accepted: true, action: 'duplicate', duplicate: true });
    expect(service.listEvents('reviewer')).toHaveLength(1);

    const equivalent = remember(service, 'naming', '函数使用驼峰命名', { idempotencyKey: 'idem-b' });
    expect(equivalent).toMatchObject({ accepted: true, action: 'equivalent', id: first.id });
    const afterEquivalent = service.listEntries({ role: 'reviewer' });
    expect(afterEquivalent).toHaveLength(1);
    expect(afterEquivalent[0]).toMatchObject({ id: first.id, accessCount: 1 });
    expect(afterEquivalent[0]?.lastUsedAt).toBe('2026-03-01T00:00:00.000Z');

    const conflict = remember(service, 'naming', '函数使用蛇形命名', { idempotencyKey: 'idem-c' });
    expect(conflict).toMatchObject({ accepted: true, action: 'superseded' });
    expect(conflict.id).not.toBe(first.id);
    const all = service.listEntries({ role: 'reviewer', includeInactive: true });
    expect(all).toHaveLength(2);
    const old = all.find((entry) => entry.id === first.id)!;
    const current = all.find((entry) => entry.id === conflict.id)!;
    expect(old.status).toBe('superseded');
    expect(current.status).toBe('active');
    expect(current.supersedes).toBe(first.id);
    expect(service.listEvents('reviewer').map((event) => event.type)).toEqual(['add', 'use', 'supersede']);
    expect(service.readMemoryMarkdown('reviewer')).toContain('函数使用蛇形命名');
    expect(service.readMemoryMarkdown('reviewer')).not.toContain('函数使用驼峰命名');
  });

  it('protects user-authored entries from automatic supersede/expire', () => {
    const { service } = setupMemory();
    const userEntry = remember(service, 'lang', '回复统一使用中文', {
      actor: 'user',
      idempotencyKey: 'user-1',
    });
    expect(userEntry.accepted).toBe(true);
    const blocked = remember(service, 'lang', '回复统一使用英文', {
      actor: 'node',
      idempotencyKey: 'node-1',
    });
    expect(blocked).toMatchObject({ accepted: false, action: 'rejected' });
    expect(blocked.reason).toContain('protected_user_entry');
    const entries = service.listEntries({ role: 'reviewer' });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ authoredBy: 'user', content: '回复统一使用中文' });
    expect(() =>
      service.appendEvent({
        type: 'expire',
        role: 'reviewer',
        scope: 'project',
        projectId: 'proj-1',
        targetId: userEntry.id!,
        actor: 'node',
        idempotencyKey: 'expire-user-1',
      }),
    ).toThrow(/protected_user_entry|用户创建/);
    // User-initiated correction is allowed and appends a correct event.
    const corrected = service.correctEntry({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      targetId: userEntry.id!,
      content: '回复统一使用简体中文',
      idempotencyKey: 'correct-1',
    });
    expect(corrected.event.type).toBe('correct');
    expect(corrected.event.actor).toBe('user');
    expect(corrected.entry).toMatchObject({ authoredBy: 'user', content: '回复统一使用简体中文' });
    const updated = service.listEntries({ role: 'reviewer', includeInactive: true });
    expect(updated.map((entry) => `${entry.id}:${entry.status}`).sort()).toEqual(
      [userEntry.id!, corrected.entry!.id].map((id) => (id === userEntry.id ? `${id}:superseded` : `${id}:active`)).sort(),
    );
  });

  it('sanitizes secrets and rejects complete code, missing evidence and oversized content', () => {
    const { service } = setupMemory();
    const secret = remember(service, 'api-note', '使用 sk-abcdef1234567890 调用接口时注意限流', {
      idempotencyKey: 'secret-1',
    });
    expect(secret.accepted).toBe(true);
    const stored = service.listEntries({ role: 'reviewer' });
    expect(stored[0]!.content).toContain('[REDACTED]');
    expect(stored[0]!.content).not.toContain('sk-abcdef1234567890');
    expect(fs.readFileSync(service.eventsPath('reviewer'), 'utf8')).not.toContain('sk-abcdef1234567890');
    expect(service.readMemoryMarkdown('reviewer')).not.toContain('sk-abcdef1234567890');

    // Legacy keyword patterns (passwd / access_token) are masked before persistence.
    const legacyKeys = remember(
      service,
      'legacy-keywords',
      '数据库 passwd: hunter2，接口 access_token=abcdef123456 不要泄漏',
      { idempotencyKey: 'legacy-1' },
    );
    expect(legacyKeys.accepted).toBe(true);
    const legacyEntry = service.getEntry('reviewer', legacyKeys.id!)!;
    expect(legacyEntry.content).not.toContain('hunter2');
    expect(legacyEntry.content).not.toContain('abcdef123456');
    expect(legacyEntry.content).toContain('[REDACTED]');
    for (const persisted of [
      fs.readFileSync(service.eventsPath('reviewer'), 'utf8'),
      service.readMemoryMarkdown('reviewer'),
    ]) {
      expect(persisted).not.toContain('hunter2');
      expect(persisted).not.toContain('abcdef123456');
    }

    const fenced = remember(service, 'code-1', '```ts\nconst a = 1;\n```', { idempotencyKey: 'code-1' });
    expect(fenced).toMatchObject({ accepted: false, reason: 'contains_code' });
    const multiline = remember(
      service,
      'code-2',
      'export function foo(x: number) {\n  return x + 1;\n}\nimport a from "b";\nconst y = 2;\n',
      { idempotencyKey: 'code-2' },
    );
    expect(multiline).toMatchObject({ accepted: false, reason: 'contains_code' });
    const noEvidence = service.rememberCandidate({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      actor: 'node',
      idempotencyKey: 'no-evidence',
      candidate: { key: 'k', content: '缺少证据' },
    });
    expect(noEvidence).toMatchObject({ accepted: false, reason: expect.stringContaining('evidence_required') });
    const tooLong = remember(service, 'long', '长'.repeat(1001), { idempotencyKey: 'long-1' });
    expect(tooLong).toMatchObject({ accepted: false, reason: 'content_too_long' });

    // PII redaction (email/phone) across candidate and direct append paths.
    const pii = remember(service, 'contact', '联系 user@example.com 或 13800138000 处理', {
      idempotencyKey: 'pii-1',
    });
    expect(pii.accepted).toBe(true);
    expect(service.getEntry('reviewer', pii.id!)?.content).not.toContain('user@example.com');
    expect(service.getEntry('reviewer', pii.id!)?.content).not.toContain('13800138000');
    expect(service.getEntry('reviewer', pii.id!)?.content).toContain('[REDACTED]');

    expect(() =>
      service.appendEvent({
        type: 'add',
        role: 'reviewer',
        scope: 'project',
        projectId: 'proj-1',
        actor: 'system',
        idempotencyKey: 'direct-code',
        entry: directEntry({ id: 'rm_code0001', key: 'direct-code', content: '```ts\nconst a = 1;\n```' }),
      }),
    ).toThrow(/完整代码|contains_code/);
    service.appendEvent({
      type: 'add',
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      actor: 'system',
      idempotencyKey: 'direct-secret',
      entry: directEntry({
        id: 'rm_direct01',
        key: 'direct-secret',
        content: '邮箱 direct@example.com 密钥 sk-zyxwvutsrq1234',
        evidence: [{ type: 'run', ref: 'run-with-user direct@example.com' }],
      }),
    });
    const direct = service.getEntry('reviewer', 'rm_direct01')!;
    expect(direct.content).not.toContain('direct@example.com');
    expect(direct.content).not.toContain('sk-zyxwvutsrq1234');
    expect(direct.evidence[0]!.ref).not.toContain('direct@example.com');

    // correctEntry redacts evidence and rejects oversized content instead of truncating.
    const corrected = service.correctEntry({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      targetId: direct.id,
      content: '联系 corrected@example.com 处理',
      evidence: [{ type: 'user_feedback', ref: 'feedback by corrected@example.com' }],
      idempotencyKey: 'correct-redact',
    });
    expect(corrected.entry?.content).not.toContain('corrected@example.com');
    expect(corrected.entry?.evidence[0]!.ref).not.toContain('corrected@example.com');
    expect(() =>
      service.correctEntry({
        role: 'reviewer',
        scope: 'project',
        projectId: 'proj-1',
        targetId: corrected.entry!.id,
        content: '长'.repeat(1001),
        idempotencyKey: 'correct-too-long',
      }),
    ).toThrow(/超过 1000 字符|content_too_long/);
  });

  it('supersedes validity-expired active entries without active-key conflicts', () => {
    const { service } = setupMemory();
    service.appendEvent({
      type: 'add',
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      actor: 'system',
      idempotencyKey: 'stale-active',
      entry: directEntry({
        id: 'rm_stale001',
        key: 'stale-rule',
        content: '过期但状态仍为 active 的旧规则',
        validUntil: '2026-02-01T00:00:00.000Z',
      }),
    });
    const result = remember(service, 'stale-rule', '新的替代规则内容', { idempotencyKey: 'fresh-1' });
    expect(result).toMatchObject({ accepted: true, action: 'superseded' });
    const old = service.getEntry('reviewer', 'rm_stale001')!;
    expect(old.status).toBe('superseded');
    expect(service.getEntry('reviewer', result.id!)?.status).toBe('active');
  });

  it('enforces scope/role isolation', () => {
    const { service } = setupMemory();
    remember(service, 'proj-rule', '项目级规则：严格类型检查', {
      role: 'reviewer',
      projectId: 'proj-1',
      idempotencyKey: 'p1-r1',
    });
    remember(service, 'proj-rule', '另一个项目的规则', {
      role: 'reviewer',
      projectId: 'proj-2',
      idempotencyKey: 'p2-r1',
    });
    remember(service, 'other-role', '修复角色规则', {
      role: 'fixer',
      projectId: 'proj-1',
      idempotencyKey: 'p1-f1',
    });
    remember(service, 'session-rule', '会话级规则', {
      role: 'reviewer',
      scope: 'session',
      sessionId: 's-20260301-0001',
      idempotencyKey: 's1-r1',
    });
    const reviewerP1 = service.search({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      query: '规则',
    });
    expect(reviewerP1.map((hit) => hit.key)).toEqual(['proj-rule']);
    expect(reviewerP1[0]!.content).toContain('严格类型检查');
    const reviewerP2 = service.search({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-2',
      query: '规则',
    });
    expect(reviewerP2[0]!.content).toContain('另一个项目');
    const fixerP1 = service.search({
      role: 'fixer',
      scope: 'project',
      projectId: 'proj-1',
      query: '规则',
    });
    expect(fixerP1.map((hit) => hit.key)).toEqual(['other-role']);
    const sessionSearch = service.search({
      role: 'reviewer',
      scope: 'session',
      sessionId: 's-20260301-0001',
      query: '规则',
    });
    expect(sessionSearch.map((hit) => hit.key)).toEqual(['session-rule']);
    const otherSession = service.search({
      role: 'reviewer',
      scope: 'session',
      sessionId: 's-20260301-0002',
      query: '规则',
    });
    expect(otherSession).toEqual([]);
  });
});

describe('M3 RoleMemoryService: FTS trigram/LIKE, scoring, TTL, recall injection data', () => {
  it('supports FTS5 trigram (>=3 chars) and LIKE fallback (<3 chars)', () => {
    const { service } = setupMemory();
    service.appendEvent({
      type: 'add',
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      actor: 'system',
      idempotencyKey: 'fts-1',
      entry: directEntry({
        id: 'rm_fts0001',
        key: 'boundary',
        content: '检查除零边界与数组越界情况',
      }),
    });
    const ftsHit = service.search({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      query: '除零边界',
    });
    expect(ftsHit.map((hit) => hit.id)).toEqual(['rm_fts0001']);
    expect(ftsHit[0]!.scoreBreakdown.bm25).toBeGreaterThan(0.5);
    const likeHit = service.search({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      query: '除零',
    });
    expect(likeHit.map((hit) => hit.id)).toEqual(['rm_fts0001']);
    expect(likeHit[0]!.scoreBreakdown.relevance).toBe(1);
    expect(
      service.search({ role: 'reviewer', scope: 'project', projectId: 'proj-1', query: '不存在词' }),
    ).toEqual([]);
    expect(bm25ToRelevance(0)).toBeCloseTo(0.5, 6);
    expect(bm25ToRelevance(-1)).toBeGreaterThan(bm25ToRelevance(-0.1));
  });

  it('locks scoring weights, recency/access/importance behavior and tie-break order', () => {
    expect(ROLE_MEMORY_SCORE_WEIGHTS).toEqual({
      bm25: 0.55,
      importance: 0.2,
      recency: 0.15,
      access: 0.1,
    });
    expect(ROLE_MEMORY_RECENCY_HALF_LIFE_DAYS).toBe(30);
    expect(ROLE_MEMORY_ACCESS_CAP).toBe(10);
    const now = '2026-03-01T00:00:00.000Z';
    const { service, clock } = setupMemory({ clock: { current: now } });
    clock.current = now;
    const entries: RoleMemoryEntry[] = [
      directEntry({
        id: 'rm_score001',
        key: 'high-importance',
        content: '边界检查高重要',
        importance: 0.9,
        updatedAt: now,
        createdAt: now,
      }),
      directEntry({
        id: 'rm_score002',
        key: 'low-importance',
        content: '边界检查低重要',
        importance: 0.2,
        updatedAt: now,
        createdAt: now,
      }),
      directEntry({
        id: 'rm_score003',
        key: 'old-entry',
        content: '边界检查旧条目',
        importance: 0.9,
        updatedAt: '2026-01-30T00:00:00.000Z',
        createdAt: '2026-01-30T00:00:00.000Z',
      }),
      directEntry({
        id: 'rm_score004',
        key: 'accessed-entry',
        content: '边界检查访问多',
        importance: 0.9,
        updatedAt: now,
        createdAt: now,
        accessCount: 10,
      }),
      directEntry({
        id: 'rm_score005',
        key: 'tie-a',
        content: '边界检查平局A',
        importance: 0.5,
        updatedAt: now,
        createdAt: now,
      }),
      directEntry({
        id: 'rm_score006',
        key: 'tie-b',
        content: '边界检查平局B',
        importance: 0.5,
        updatedAt: now,
        createdAt: now,
      }),
      directEntry({
        id: 'rm_zzz0001',
        key: 'updated-recent-lower-importance',
        content: '边界检查近期低重要',
        importance: 0.5,
        updatedAt: now,
        createdAt: now,
      }),
      directEntry({
        id: 'rm_aaa0001',
        key: 'updated-older-higher-importance',
        content: '边界检查早期高重要',
        importance: 0.875,
        updatedAt: '2026-01-30T00:00:00.000Z',
        createdAt: '2026-01-30T00:00:00.000Z',
      }),
    ];
    for (const entry of entries) {
      service.appendEvent({
        type: 'add',
        role: 'reviewer',
        scope: 'project',
        projectId: 'proj-1',
        actor: 'system',
        idempotencyKey: `score-${entry.id}`,
        entry,
      });
    }
    const hits = service.search({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      query: '边界',
      topK: 10,
      now,
    });
    const byId = new Map(hits.map((hit) => [hit.id, hit]));
    expect(hits[0]!.id).toBe('rm_score004'); // highest importance + access
    expect(byId.get('rm_score001')!.score).toBeCloseTo(
      ROLE_MEMORY_SCORE_WEIGHTS.bm25 * 1 +
        ROLE_MEMORY_SCORE_WEIGHTS.importance * 0.9 +
        ROLE_MEMORY_SCORE_WEIGHTS.recency * 1 +
        ROLE_MEMORY_SCORE_WEIGHTS.access * 0,
      9,
    );
    expect(byId.get('rm_score002')!.score).toBeLessThan(byId.get('rm_score001')!.score);
    expect(byId.get('rm_score003')!.score).toBeLessThan(byId.get('rm_score001')!.score);
    expect(byId.get('rm_score003')!.scoreBreakdown.recency).toBeCloseTo(0.5, 2);
    expect(byId.get('rm_score004')!.scoreBreakdown.access).toBeCloseTo(1, 6);
    // Tie on score: updatedAt equal then id ascending.
    const tieA = byId.get('rm_score005')!;
    const tieB = byId.get('rm_score006')!;
    expect(tieA.score).toBeCloseTo(tieB.score, 12);
    expect(tieA.id < tieB.id).toBe(true);
    const tieOrder = hits.filter((hit) => hit.id.startsWith('rm_score00') && ['rm_score005', 'rm_score006'].includes(hit.id));
    expect(tieOrder.map((hit) => hit.id)).toEqual(['rm_score005', 'rm_score006']);
    // Equal score with different updatedAt: newer updatedAt wins regardless of id order.
    const recent = byId.get('rm_zzz0001')!;
    const older = byId.get('rm_aaa0001')!;
    expect(recent.score).toBeCloseTo(older.score, 12);
    expect(hits.indexOf(recent)).toBeLessThan(hits.indexOf(older));
  });

  it('caps pinned project entries by token budget', () => {
    const { service } = setupMemory();
    for (let index = 0; index < 5; index += 1) {
      service.appendEvent({
        type: 'add',
        role: 'reviewer',
        scope: 'project',
        projectId: 'proj-1',
        actor: 'system',
        idempotencyKey: `pin-budget-${index}`,
        entry: directEntry({
          id: `rm_pin0000${index}`,
          key: `pin-${index}`,
          content: `固定核心规则${index}：${'常'.repeat(990)}`,
          importance: 0.9,
          evidence: evidence(`r-pin-${index}`),
        }),
      });
    }
    const pinned = service.recall({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      query: '',
      recordUsage: false,
    });
    // 1000 chars ≈ 250 tokens each; pinned budget 1000 tokens allows 4 entries.
    expect(pinned.length).toBe(4);
    expect(pinned.map((hit) => hit.id)).toEqual([
      'rm_pin00000',
      'rm_pin00001',
      'rm_pin00002',
      'rm_pin00003',
    ]);
  });

  it('applies TTL/validity at recall time and respects topK/token budgets', () => {
    const { service, clock } = setupMemory({ clock: { current: '2026-03-01T00:00:00.000Z' } });
    remember(service, 'expired', '已过期规则内容', {
      idempotencyKey: 'ttl-1',
      validUntil: '2026-02-01T00:00:00.000Z',
      ref: 'r-1',
    });
    remember(service, 'future', '尚未生效规则内容', {
      idempotencyKey: 'ttl-2',
      validUntil: '2026-04-01T00:00:00.000Z',
      ref: 'r-2',
    });
    remember(service, 'ttl-short', '短时规则内容', {
      idempotencyKey: 'ttl-3',
      ttlSeconds: 60,
      ref: 'r-3',
    });
    const before = service.search({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      query: '规则内容',
    });
    expect(before.map((hit) => hit.key).sort()).toEqual(['future', 'ttl-short']);
    // Refresh future entry via new supersede? Instead create a future validFrom entry via direct event.
    service.appendEvent({
      type: 'add',
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      actor: 'system',
      idempotencyKey: 'ttl-future-start',
      entry: directEntry({
        id: 'rm_future01',
        key: 'future-start',
        content: '未来生效规则内容',
        validFrom: '2026-04-01T00:00:00.000Z',
        validUntil: '2026-05-01T00:00:00.000Z',
      }),
    });
    expect(
      service
        .search({ role: 'reviewer', scope: 'project', projectId: 'proj-1', query: '未来生效规则内容' })
        .map((hit) => hit.id),
    ).toEqual([]);
    clock.current = '2026-03-01T00:02:00.000Z';
    const afterTtl = service.search({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      query: '短时规则内容',
      now: clock.current,
    });
    expect(afterTtl).toEqual([]);

    // topK default 6 and explicit topK.
    const { service: many, clock: manyClock } = setupMemory({ clock: { current: '2026-03-01T00:00:00.000Z' } });
    manyClock.current = '2026-03-01T00:00:00.000Z';
    for (let index = 0; index < 8; index += 1) {
      many.appendEvent({
        type: 'add',
        role: 'reviewer',
        scope: 'project',
        projectId: 'proj-1',
        actor: 'system',
        idempotencyKey: `many-${index}`,
        entry: directEntry({
          id: `rm_many000${index}`,
          key: `many-${index}`,
          content: `批量匹配条目 ${index}`,
          importance: 0.1 + index * 0.05,
        }),
      });
    }
    expect(many.search({ role: 'reviewer', scope: 'project', projectId: 'proj-1', query: '批量匹配' })).toHaveLength(6);
    expect(
      many.search({ role: 'reviewer', scope: 'project', projectId: 'proj-1', query: '批量匹配', topK: 2 }),
    ).toHaveLength(2);
  });

  it('includes pinned project entries in recall and records use events', () => {
    const { service } = setupMemory();
    service.appendEvent({
      type: 'add',
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      actor: 'system',
      idempotencyKey: 'pin-1',
      entry: directEntry({
        id: 'rm_pin0001',
        key: 'core-principle',
        content: '核心原则：任何输出都必须可验证',
        importance: 0.9,
        evidence: evidence('r-1'),
      }),
    });
    service.appendEvent({
      type: 'add',
      role: 'reviewer',
      scope: 'session',
      sessionId: 's-20260301-0001',
      actor: 'system',
      idempotencyKey: 'sess-1',
      entry: directEntry({
        id: 'rm_sess0001',
        key: 'session-note',
        content: '会话备注：注意除零边界',
        scope: 'session',
        sessionId: 's-20260301-0001',
        importance: 0.3,
        evidence: evidence('r-2'),
      }),
    });
    const recalled = service.recall({
      role: 'reviewer',
      scope: 'session',
      sessionId: 's-20260301-0001',
      projectId: 'proj-1',
      query: '除零边界',
      recallId: 'recall-1',
    });
    expect(recalled.map((hit) => hit.id)).toEqual(['rm_pin0001', 'rm_sess0001']);
    expect(recalled[0]!.scoreBreakdown.bm25).toBe(0);
    const entries = service.listEntries({ role: 'reviewer', includeInactive: true });
    for (const entry of entries) {
      expect(entry.accessCount).toBe(1);
      expect(entry.lastUsedAt).toBe('2026-03-01T00:00:00.000Z');
    }
    // Search without recordUsage does not increment counters.
    service.search({
      role: 'reviewer',
      scope: 'session',
      sessionId: 's-20260301-0001',
      query: '除零边界',
    });
    expect(service.getEntry('reviewer', 'rm_sess0001')?.accessCount).toBe(1);
    // recall with recordUsage false leaves counters untouched.
    service.recall({
      role: 'reviewer',
      scope: 'session',
      sessionId: 's-20260301-0001',
      query: '除零边界',
      recordUsage: false,
    });
    expect(service.getEntry('reviewer', 'rm_sess0001')?.accessCount).toBe(1);
  });
});

describe('M3 RoleMemoryService: projection rebuild, concurrency and compaction/rollback', () => {
  it('rebuilds SQLite/FTS/MEMORY.md from events.jsonl and verifies watermark/checksum', () => {
    const { owner, service } = setupMemory();
    const first = remember(service, 'rule-a', '类型安全优先使用严格模式', { idempotencyKey: 'rb-1' });
    remember(service, 'rule-b', '边界检查覆盖空输入', { idempotencyKey: 'rb-2' });
    expect(service.verifyProjection('reviewer').ok).toBe(true);

    owner.prepare('DELETE FROM role_memory_entries WHERE role = ?').run('reviewer');
    owner.prepare('DELETE FROM role_memory_fts WHERE role = ?').run('reviewer');
    owner.prepare('DELETE FROM role_memory_events WHERE role = ?').run('reviewer');
    owner.prepare('DELETE FROM role_memory_projection WHERE role = ?').run('reviewer');
    fs.rmSync(service.memoryMarkdownPath('reviewer'));
    expect(service.verifyProjection('reviewer').ok).toBe(false);
    const sync = service.syncProjection('reviewer');
    expect(sync.rebuilt).toBe(true);
    expect(sync.info.events).toBe(2);
    expect(sync.info.entries).toBe(2);
    expect(service.verifyProjection('reviewer').ok).toBe(true);
    expect(service.search({ role: 'reviewer', scope: 'project', projectId: 'proj-1', query: '边界' })).toHaveLength(1);
    expect(service.getEntry('reviewer', first.id!)?.content).toContain('严格模式');
    expect(service.readMemoryMarkdown('reviewer')).toContain('边界检查覆盖空输入');

    owner
      .prepare(`UPDATE role_memory_projection SET checksum = 'tampered' WHERE role = ?`)
      .run('reviewer');
    expect(service.verifyProjection('reviewer').ok).toBe(false);
    expect(service.syncProjection('reviewer').rebuilt).toBe(true);
    expect(service.verifyProjection('reviewer').ok).toBe(true);

    // Externally appended valid event is detected by watermark mismatch and replayed.
    const externalEvent = {
      eventId: 'me_external01',
      type: 'add',
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      actor: 'user',
      ts: '2026-03-01T01:00:00.000Z',
      idempotencyKey: 'external-1',
      entry: directEntry({
        id: 'rm_external01',
        key: 'external-rule',
        content: '外部追加的用户规则',
        authoredBy: 'user',
      }),
    };
    fs.appendFileSync(service.eventsPath('reviewer'), `${JSON.stringify(externalEvent)}\n`);
    expect(service.verifyProjection('reviewer').ok).toBe(false);
    expect(service.syncProjection('reviewer').rebuilt).toBe(true);
    expect(service.getEntry('reviewer', 'rm_external01')?.content).toBe('外部追加的用户规则');
    expect(service.listEvents('reviewer')).toHaveLength(3);

    fs.appendFileSync(service.eventsPath('reviewer'), '{not-json}\n');
    try {
      service.rebuildProjection('reviewer');
      expect.unreachable('should throw corrupt_events');
    } catch (error) {
      expect(error).toBeInstanceOf(RoleMemoryError);
      expect((error as RoleMemoryError).code).toBe('corrupt_events');
      expect((error as Error).message).toContain('不是合法 JSON');
    }
  });

  it('detects and rebuilds missing FTS rows, tampered or stale MEMORY.md', () => {
    const { owner, service } = setupMemory();
    remember(service, 'rule-a', '类型安全优先使用严格模式', { idempotencyKey: 'proj-a' });
    remember(service, 'rule-b', '边界检查覆盖空输入', { idempotencyKey: 'proj-b' });
    expect(service.verifyProjection('reviewer').ok).toBe(true);

    // FTS projection wipe: verify fails and sync rebuilds before search runs.
    owner.prepare('DELETE FROM role_memory_fts WHERE role = ?').run('reviewer');
    expect(service.verifyProjection('reviewer').ok).toBe(false);
    const ftsSync = service.syncProjection('reviewer');
    expect(ftsSync.rebuilt).toBe(true);
    expect(service.verifyProjection('reviewer').ok).toBe(true);
    expect(
      service.search({ role: 'reviewer', scope: 'project', projectId: 'proj-1', query: '边界' }),
    ).toHaveLength(1);

    // Tampered MEMORY.md: verify fails and sync rewrites it from projected entries.
    fs.writeFileSync(service.memoryMarkdownPath('reviewer'), '# tampered\n', 'utf8');
    expect(service.verifyProjection('reviewer').ok).toBe(false);
    expect(service.syncProjection('reviewer').rebuilt).toBe(true);
    expect(service.verifyProjection('reviewer').ok).toBe(true);
    const rewritten = service.readMemoryMarkdown('reviewer') ?? '';
    expect(rewritten).not.toContain('tampered');
    expect(rewritten).toContain('严格模式');

    // Crash window between DB commit and MEMORY.md write leaves stale markdown.
    const staleMarkdown = fs.readFileSync(service.memoryMarkdownPath('reviewer'), 'utf8');
    remember(service, 'rule-c', '新条目必须反映在 MEMORY.md 投影', { idempotencyKey: 'proj-c' });
    fs.writeFileSync(service.memoryMarkdownPath('reviewer'), staleMarkdown, 'utf8');
    expect(service.verifyProjection('reviewer').ok).toBe(false);
    expect(service.syncProjection('reviewer').rebuilt).toBe(true);
    expect(service.verifyProjection('reviewer').ok).toBe(true);
    expect(service.readMemoryMarkdown('reviewer')).toContain('新条目必须反映在 MEMORY.md 投影');
  });

  it('compacts episodic entries when the representative key holder is not the lowest id', () => {
    const { service } = setupMemory();
    const addEpisodic = (id: string, key: string, ref: string) => {
      service.appendEvent({
        type: 'add',
        role: 'reviewer',
        scope: 'project',
        projectId: 'proj-1',
        actor: 'system',
        idempotencyKey: `seed-${id}`,
        entry: directEntry({
          id,
          key,
          content: '排查类型错误时先运行 pnpm typecheck',
          kind: 'episodic',
          importance: 0.5,
          evidence: evidence(ref),
        }),
      });
    };
    addEpisodic('rm_ep0001', 'b-topic', 'r-20260301-0101');
    addEpisodic('rm_ep0002', 'c-topic', 'r-20260301-0102');
    addEpisodic('rm_ep0003', 'a-topic', 'r-20260301-0103');

    const result = service.compact({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      batchId: 'cmp_repro_1',
      reason: 'manual_test',
    });
    expect(result.procedural).toHaveLength(1);
    expect(result.procedural[0]!.key).toBe('a-topic');
    expect([...result.procedural[0]!.fromIds].sort()).toEqual([
      'rm_ep0001',
      'rm_ep0002',
      'rm_ep0003',
    ]);
    const all = new Map(
      service.listEntries({ role: 'reviewer', includeInactive: true }).map((entry) => [entry.id, entry]),
    );
    for (const id of ['rm_ep0001', 'rm_ep0002', 'rm_ep0003']) {
      expect(all.get(id)?.status).toBe('superseded');
    }
    const rep = all.get(result.procedural[0]!.representativeId)!;
    expect(rep).toMatchObject({ status: 'active', kind: 'procedural', key: 'a-topic' });
    expect(service.verifyProjection('reviewer').ok).toBe(true);

    const rollback = service.rollbackBatch({
      role: 'reviewer',
      batchId: 'cmp_repro_1',
      actor: 'user',
      idempotencyKey: 'rollback-repro-1',
    });
    expect(rollback.rolledBack).toBe(true);
    const after = new Map(
      service.listEntries({ role: 'reviewer', includeInactive: true }).map((entry) => [entry.id, entry]),
    );
    for (const id of ['rm_ep0001', 'rm_ep0002', 'rm_ep0003']) {
      expect(after.get(id)?.status).toBe('active');
    }
    expect(after.get(rep.id)?.status).toBe('superseded');
  });

  it('serializes parallel same-scope writes through the single-writer lock', async () => {
    const { owner, service } = setupMemory();
    const topics = [
      '幂等重放必须在事务内完成',
      '审批资源只能被消费一次',
      '预算账本需要原子预占结算',
      '暂存目录以尝试为隔离边界',
      '工作日志记录所有工具调用',
      '上下文压缩生成新纪元摘要',
      '角色记忆以事件日志为权威',
      '检索评分结合重要度与新鲜度',
      '前缀指纹保证缓存稳定命中',
      '窗口输出必须经过契约校验',
      '并行分支只写独立状态键',
      '删除操作需要独立审批资源',
    ];
    const results = await Promise.all(
      topics.map((content, index) =>
        service.rememberCandidateAsync({
          role: 'reviewer',
          scope: 'project',
          projectId: 'proj-1',
          actor: 'node',
          idempotencyKey: `concurrent-${index}`,
          candidate: {
            key: `topic-${index}`,
            content,
            evidence: evidence(`r-${index}`),
          },
        }),
      ),
    );
    expect(results.every((result) => result.accepted && result.action === 'added')).toBe(true);
    const ids = new Set(results.map((result) => result.id));
    expect(ids.size).toBe(12);
    const lines = fs.readFileSync(service.eventsPath('reviewer'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(12);
    for (const line of lines) {
      expect(() => RoleMemoryEventSchema.parse(JSON.parse(line))).not.toThrow();
    }
    const dbCount = owner
      .prepare('SELECT COUNT(*) AS count FROM role_memory_entries WHERE role = ?')
      .get('reviewer') as { count: number };
    expect(dbCount.count).toBe(12);
    const locks = owner
      .prepare('SELECT COUNT(*) AS count FROM role_memory_locks')
      .get() as { count: number };
    expect(locks.count).toBe(0);
    expect(fs.existsSync(`${service.eventsPath('reviewer')}.lock`)).toBe(false);
    expect(service.verifyProjection('reviewer').ok).toBe(true);
  });

  it('compacts episodic to procedural, merges duplicates, protects user entries and rolls back append-only', () => {
    const { owner, service } = setupMemory();
    const add = (
      entry: Parameters<typeof directEntry>[0],
      key: string,
    ) => {
      service.appendEvent({
        type: 'add',
        role: 'reviewer',
        scope: 'project',
        projectId: 'proj-1',
        actor: entry.authoredBy === 'user' ? 'user' : 'system',
        idempotencyKey: `seed-${entry.id}`,
        entry: directEntry(entry),
      });
      void key;
    };
    add(
      {
        id: 'rm_ep0001',
        key: 'ep-a',
        content: '排查类型错误时先运行 pnpm typecheck',
        kind: 'episodic',
        importance: 0.4,
        evidence: evidence('r-20260301-0001'),
      },
      'ep-a',
    );
    add(
      {
        id: 'rm_ep0002',
        key: 'ep-b',
        content: '排查类型错误时先运行 pnpm typecheck',
        kind: 'episodic',
        importance: 0.6,
        evidence: evidence('r-20260301-0002'),
      },
      'ep-b',
    );
    add(
      {
        id: 'rm_ep0003',
        key: 'ep-c',
        content: '排查类型错误时先运行 pnpm typecheck',
        kind: 'episodic',
        importance: 0.5,
        evidence: evidence('r-20260301-0003'),
      },
      'ep-c',
    );
    add(
      {
        id: 'rm_sem0001',
        key: 'sem-a',
        content: '边界检查要覆盖空输入',
        kind: 'semantic',
        importance: 0.5,
        evidence: evidence('f-1', 'finding'),
      },
      'sem-a',
    );
    add(
      {
        id: 'rm_sem0002',
        key: 'sem-b',
        content: '边界检查要覆盖空输入',
        kind: 'semantic',
        importance: 0.7,
        evidence: evidence('f-2', 'finding'),
      },
      'sem-b',
    );
    add(
      {
        id: 'rm_user001',
        key: 'sem-user',
        content: '边界检查要覆盖空输入',
        kind: 'semantic',
        importance: 0.9,
        authoredBy: 'user',
        evidence: evidence('user-feedback-1', 'user_feedback'),
      },
      'sem-user',
    );
    add(
      {
        id: 'rm_low0001',
        key: 'low-value',
        content: '低价值临时备注',
        kind: 'semantic',
        importance: 0.05,
        evidence: evidence('r-9'),
      },
      'low-value',
    );
    add(
      {
        id: 'rm_ttl0001',
        key: 'stale-ttl',
        content: '已经过期的临时规则',
        kind: 'semantic',
        validUntil: '2026-02-01T00:00:00.000Z',
        evidence: evidence('r-10'),
      },
      'stale-ttl',
    );

    const result = service.compact({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      batchId: 'cmp_test_001',
      reason: 'manual_test',
    });
    expect(result.batchId).toBe('cmp_test_001');
    expect(result.procedural).toHaveLength(1);
    expect([...result.procedural[0]!.fromIds].sort()).toEqual(['rm_ep0001', 'rm_ep0002', 'rm_ep0003']);
    expect(result.merged).toHaveLength(1);
    expect([...result.merged[0]!.mergedIds].sort()).toEqual(['rm_sem0001', 'rm_sem0002']);
    expect(result.expired).toContain('rm_ttl0001');
    expect(result.skippedUserIds).toContain('rm_user001');
    expect(result.events.length).toBeGreaterThan(0);
    expect(result.events.every((event) => event.batchId === 'cmp_test_001')).toBe(true);
    expect(result.events.every((event) => (event.reason ?? '').startsWith('compaction:cmp_test_001'))).toBe(true);

    const all = service.listEntries({ role: 'reviewer', includeInactive: true });
    const byId = new Map(all.map((entry) => [entry.id, entry]));
    for (const id of ['rm_ep0001', 'rm_ep0002', 'rm_ep0003', 'rm_sem0001', 'rm_sem0002']) {
      expect(byId.get(id)?.status).toBe('superseded');
    }
    const proceduralRep = byId.get(result.procedural[0]!.representativeId)!;
    expect(proceduralRep).toMatchObject({ status: 'active', kind: 'procedural', authoredBy: 'system' });
    expect(proceduralRep.batchId).toBe('cmp_test_001');
    expect(proceduralRep.evidence.map((item) => item.ref).sort()).toEqual([
      'r-20260301-0001',
      'r-20260301-0002',
      'r-20260301-0003',
    ]);
    expect(proceduralRep.importance).toBe(0.6);
    const semanticRep = byId.get(result.merged[0]!.representativeId)!;
    expect(semanticRep).toMatchObject({ status: 'active', kind: 'semantic' });
    expect(semanticRep.importance).toBe(0.7);
    expect(byId.get('rm_user001')).toMatchObject({
      status: 'active',
      authoredBy: 'user',
      content: '边界检查要覆盖空输入',
    });
    expect(byId.get('rm_low0001')?.status).toBe('active');
    expect(byId.get('rm_ttl0001')?.status).toBe('expired');
    expect(service.search({ role: 'reviewer', scope: 'project', projectId: 'proj-1', query: '排查类型错误' })).toHaveLength(1);
    expect(service.readMemoryMarkdown('reviewer')).toContain('归纳经验');
    const compactionRow = owner
      .prepare('SELECT * FROM role_memory_compactions WHERE batch_id = ?')
      .get('cmp_test_001') as { rolled_back_at: string | null; batch_id: string };
    expect(compactionRow.rolled_back_at).toBeNull();

    // A use event on the representative after compaction must not block rollback.
    const recalledRep = service.recall({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      query: '排查类型错误',
      recallId: 'recall-before-rollback',
    });
    expect(recalledRep.some((hit) => hit.id === proceduralRep.id)).toBe(true);

    // Rollback compensation: append-only, original events untouched.
    const eventsBefore = fs.readFileSync(service.eventsPath('reviewer'), 'utf8');
    const rollback = service.rollbackBatch({
      role: 'reviewer',
      batchId: 'cmp_test_001',
      actor: 'user',
      idempotencyKey: 'rollback-1',
    });
    expect(rollback.rolledBack).toBe(true);
    expect(rollback.event?.type).toBe('rollback');
    expect(rollback.event?.batchId).toBe('cmp_test_001');
    const eventsAfter = fs.readFileSync(service.eventsPath('reviewer'), 'utf8');
    expect(eventsAfter.startsWith(eventsBefore)).toBe(true);
    const afterRollback = new Map(
      service.listEntries({ role: 'reviewer', includeInactive: true }).map((entry) => [entry.id, entry]),
    );
    for (const id of ['rm_ep0001', 'rm_ep0002', 'rm_ep0003', 'rm_sem0001', 'rm_sem0002']) {
      expect(afterRollback.get(id)?.status).toBe('active');
    }
    expect(afterRollback.get(proceduralRep.id)?.status).toBe('superseded');
    expect(afterRollback.get(semanticRep.id)?.status).toBe('superseded');
    expect(afterRollback.get('rm_user001')?.status).toBe('active');
    // TTL expiry was part of the rolled-back batch and is compensated too.
    expect(afterRollback.get('rm_ttl0001')?.status).toBe('active');
    const again = service.rollbackBatch({
      role: 'reviewer',
      batchId: 'cmp_test_001',
      actor: 'user',
      idempotencyKey: 'rollback-2',
    });
    expect(again).toMatchObject({ rolledBack: false, alreadyRolledBack: true });
    expect(fs.readFileSync(service.eventsPath('reviewer'), 'utf8')).toBe(eventsAfter);
    // Projection rebuild yields the same post-rollback statuses.
    service.rebuildProjection('reviewer');
    const rebuilt = new Map(
      service.listEntries({ role: 'reviewer', includeInactive: true }).map((entry) => [entry.id, entry]),
    );
    expect(rebuilt.get('rm_ep0001')?.status).toBe('active');
    expect(rebuilt.get(proceduralRep.id)?.status).toBe('superseded');
    expect(rebuilt.get('rm_user001')?.status).toBe('active');
  });

  it('enforces quota by expiring non-user entries only and reports over-quota user entries', () => {
    const { service } = setupMemory({
      limits: { maxActiveEntriesPerScope: 2, maxActiveContentCharsPerScope: 100_000 },
    });
    const addUser = (id: string, key: string) =>
      service.appendEvent({
        type: 'add',
        role: 'reviewer',
        scope: 'project',
        projectId: 'proj-1',
        actor: 'user',
        idempotencyKey: `u-${id}`,
        entry: directEntry({ id, key, content: `用户保护条目 ${id}`, authoredBy: 'user', importance: 0.1 }),
      });
    addUser('rm_usr0001', 'u1');
    addUser('rm_usr0002', 'u2');
    addUser('rm_usr0003', 'u3');
    const result = service.compact({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      batchId: 'cmp_quota_1',
    });
    expect(result.overQuota).toBe(true);
    expect(result.expired).toEqual([]);
    const active = service.listEntries({ role: 'reviewer' });
    expect(active.map((entry) => entry.id).sort()).toEqual(['rm_usr0001', 'rm_usr0002', 'rm_usr0003']);
    expect([...result.skippedUserIds].sort()).toEqual(['rm_usr0001', 'rm_usr0002', 'rm_usr0003']);

    const { service: quota } = setupMemory({
      limits: { maxActiveEntriesPerScope: 3, maxActiveContentCharsPerScope: 100_000 },
    });
    const nodeContents = [
      '低价值：不要记录无意义的流水账',
      '中等价值：合并前先确认证据范围一致',
      '高价值：所有副作用必须写入步骤日志',
      '较高价值：上下文纪元漂移时重建前缀',
    ];
    const addNode = (id: string, key: string, importance: number, content: string) =>
      quota.appendEvent({
        type: 'add',
        role: 'reviewer',
        scope: 'project',
        projectId: 'proj-1',
        actor: 'system',
        idempotencyKey: `n-${id}`,
        entry: directEntry({ id, key, content, importance, evidence: evidence('r-1') }),
      });
    addNode('rm_nod0001', 'n1', 0.1, nodeContents[0]!);
    addNode('rm_nod0002', 'n2', 0.5, nodeContents[1]!);
    addNode('rm_nod0003', 'n3', 0.9, nodeContents[2]!);
    addNode('rm_nod0004', 'n4', 0.8, nodeContents[3]!);
    const quotaResult = quota.compact({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      batchId: 'cmp_quota_2',
    });
    expect(quotaResult.expired).toContain('rm_nod0001');
    const remaining = quota.listEntries({ role: 'reviewer' });
    expect(remaining).toHaveLength(3);
    expect(remaining.map((entry) => entry.id).sort()).toEqual(['rm_nod0002', 'rm_nod0003', 'rm_nod0004']);
  });
});

describe('M3 RoleMemoryService residual hardening', () => {
  it('steals dead-owner file locks but never preempts a live same-host owner', () => {
    const { service } = setupMemory({ lockStaleMs: 60 });
    const lockPath = `${service.eventsPath('reviewer')}.lock`;
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({ owner: 'dead-owner', pid: 999999, host: os.hostname(), ts: Date.now() })}\n`,
      'utf8',
    );
    const afterDeadLock = remember(service, 'lock-dead', '死进程遗留的锁可被接管', {
      idempotencyKey: 'lock-dead-1',
    });
    expect(afterDeadLock.accepted).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);

    const old = new Date(Date.now() - 3_600_000);
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({ owner: 'live-owner', pid: process.pid, host: os.hostname(), ts: old.getTime() })}\n`,
      'utf8',
    );
    fs.utimesSync(lockPath, old, old);
    try {
      remember(service, 'lock-live', '活进程持有的锁不能被抢占', { idempotencyKey: 'lock-live-1' });
      expect.unreachable('should time out while live lock is held');
    } catch (error) {
      expect(error).toBeInstanceOf(RoleMemoryError);
      expect((error as RoleMemoryError).code).toBe('lock_timeout');
    }
    expect(fs.readFileSync(lockPath, 'utf8')).toContain('live-owner');
    fs.unlinkSync(lockPath);
    const afterRelease = remember(service, 'lock-live', '活进程持有锁释放后可写', {
      idempotencyKey: 'lock-live-1',
    });
    expect(afterRelease.accepted).toBe(true);
  });

  it('releases only its own lock content and leaves a replaced lock intact', () => {
    const refs: { service?: RoleMemoryService } = {};
    let replaced = false;
    let transactionCalls = 0;
    const { service } = setupMemory({
      wrapOwner: (base) =>
        wrapOwner(base, {
          afterTransaction: () => {
            transactionCalls += 1;
            if (transactionCalls === 1 && refs.service !== undefined) {
              const lockPath = `${refs.service.eventsPath('reviewer')}.lock`;
              fs.writeFileSync(
                lockPath,
                `${JSON.stringify({ owner: 'other-owner', pid: process.pid, host: os.hostname(), ts: Date.now() })}\n`,
                'utf8',
              );
              replaced = true;
            }
          },
        }),
    });
    refs.service = service;
    const added = remember(service, 'lock-replaced', '锁被替换后原持有者不应删除新锁', {
      idempotencyKey: 'lock-replaced-1',
    });
    expect(added.accepted).toBe(true);
    expect(replaced).toBe(true);
    const lockPath = `${service.eventsPath('reviewer')}.lock`;
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.readFileSync(lockPath, 'utf8')).toContain('other-owner');
    fs.unlinkSync(lockPath);
  });

  it('recovers a torn trailing events.jsonl line after the committed watermark', () => {
    const { service } = setupMemory();
    const first = remember(service, 'rule-half', '半行恢复前已提交的规则', { idempotencyKey: 'half-1' });
    expect(first.accepted).toBe(true);
    const eventsPath = service.eventsPath('reviewer');
    const committed = fs.readFileSync(eventsPath);
    fs.appendFileSync(eventsPath, '{"eventId":"me_tornline01","type":"add"');
    expect(fs.readFileSync(eventsPath, 'utf8').endsWith('\n')).toBe(false);
    expect(service.verifyProjection('reviewer').ok).toBe(true);
    expect(fs.readFileSync(eventsPath).equals(committed)).toBe(true);
    expect(service.getEntry('reviewer', first.id!)?.content).toContain('半行恢复');

    const externalEvent = {
      eventId: 'me_halfext01',
      type: 'add',
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      actor: 'user',
      ts: '2026-03-01T01:00:00.000Z',
      idempotencyKey: 'half-external-1',
      entry: directEntry({ id: 'rm_halfext01', key: 'half-ext', content: '外部完整行保留' }),
    };
    fs.appendFileSync(eventsPath, `${JSON.stringify(externalEvent)}\n{"eventId":`);
    const sync = service.syncProjection('reviewer');
    expect(sync.rebuilt).toBe(true);
    expect(service.getEntry('reviewer', 'rm_halfext01')?.content).toBe('外部完整行保留');
    const repaired = fs.readFileSync(eventsPath, 'utf8');
    expect(repaired.endsWith('\n')).toBe(true);
    expect(repaired.trim().split('\n')).toHaveLength(2);
    expect(service.verifyProjection('reviewer').ok).toBe(true);
    const next = remember(service, 'rule-after', '半行修复后仍可继续追加', { idempotencyKey: 'half-2' });
    expect(next.accepted).toBe(true);
    expect(fs.readFileSync(eventsPath, 'utf8').trim().split('\n')).toHaveLength(3);
  });

  it('truncates events.jsonl when the append DB transaction fails so failed writes never take effect', () => {
    let failed = false;
    const { service } = setupMemory({
      wrapOwner: (base) =>
        wrapOwner(base, {
          blockPrepare: (sql) => {
            if (!failed && sql.includes('INSERT INTO role_memory_events')) {
              failed = true;
              return true;
            }
            return false;
          },
        }),
    });
    const eventsPath = service.eventsPath('reviewer');
    const before = fs.existsSync(eventsPath) ? fs.readFileSync(eventsPath) : Buffer.alloc(0);
    expect(() =>
      remember(service, 'fail-append', '事务失败不应生效', { idempotencyKey: 'fail-append-1' }),
    ).toThrow(/injected prepare failure/);
    expect(failed).toBe(true);
    const after = fs.existsSync(eventsPath) ? fs.readFileSync(eventsPath) : Buffer.alloc(0);
    expect(after.equals(before)).toBe(true);
    expect(service.listEntries({ role: 'reviewer' })).toEqual([]);
    expect(service.verifyProjection('reviewer').ok).toBe(true);
    const retried = remember(service, 'fail-append', '事务失败不应生效', { idempotencyKey: 'fail-append-1' });
    expect(retried.accepted).toBe(true);
    expect(service.listEntries({ role: 'reviewer' })).toHaveLength(1);
    expect(service.verifyProjection('reviewer').ok).toBe(true);
  });

  it('rolls back compaction events and batch row when the extraDb insert fails', () => {
    let failed = false;
    const { owner, service } = setupMemory({
      wrapOwner: (base) =>
        wrapOwner(base, {
          blockPrepare: (sql) => {
            if (!failed && sql.includes('INSERT INTO role_memory_compactions')) {
              failed = true;
              return true;
            }
            return false;
          },
        }),
    });
    service.appendEvent({
      type: 'add',
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      actor: 'system',
      idempotencyKey: 'cmp-fail-seed-1',
      entry: directEntry({ id: 'rm_cmpfail1', key: 'cmp-a', content: '边界检查要覆盖空输入' }),
    });
    service.appendEvent({
      type: 'add',
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      actor: 'system',
      idempotencyKey: 'cmp-fail-seed-2',
      entry: directEntry({ id: 'rm_cmpfail2', key: 'cmp-b', content: '边界检查要覆盖空输入' }),
    });
    const eventsBefore = fs.readFileSync(service.eventsPath('reviewer'), 'utf8');
    expect(() =>
      service.compact({
        role: 'reviewer',
        scope: 'project',
        projectId: 'proj-1',
        batchId: 'cmp_fail_1',
      }),
    ).toThrow(/injected prepare failure/);
    expect(fs.readFileSync(service.eventsPath('reviewer'), 'utf8')).toBe(eventsBefore);
    expect(service.listEntries({ role: 'reviewer' }).map((entry) => entry.id).sort()).toEqual([
      'rm_cmpfail1',
      'rm_cmpfail2',
    ]);
    expect(
      owner.prepare('SELECT COUNT(*) AS count FROM role_memory_compactions WHERE batch_id = ?').get('cmp_fail_1'),
    ).toEqual({ count: 0 });
    expect(service.verifyProjection('reviewer').ok).toBe(true);
    expect(() => service.rollbackBatch({ role: 'reviewer', batchId: 'cmp_fail_1' })).toThrow(
      /找不到整理批次/,
    );
    const result = service.compact({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      batchId: 'cmp_fail_1',
    });
    expect(result.merged).toHaveLength(1);
    const rollback = service.rollbackBatch({ role: 'reviewer', batchId: 'cmp_fail_1' });
    expect(rollback.rolledBack).toBe(true);
    expect(service.listEntries({ role: 'reviewer' }).map((entry) => entry.id).sort()).toEqual([
      'rm_cmpfail1',
      'rm_cmpfail2',
    ]);
  });

  it('redacts secrets and caps free text in event reasons and idempotency keys', () => {
    const { service } = setupMemory();
    const secret = 'sk-abcdef1234567890';
    const result = service.rememberCandidate({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      actor: 'node',
      idempotencyKey: 'reason-secret-1',
      reason: `调用 ${secret} 失败`,
      candidate: { key: 'reason-rule', content: '记录接口调用规则', evidence: evidence('r-1') },
    });
    expect(result.accepted).toBe(true);
    const corrected = service.correctEntry({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      targetId: result.id!,
      content: '更新后的接口规则',
      idempotencyKey: 'reason-secret-2',
      reason: `纠正 ${secret}`,
    });
    expect(corrected.entry?.content).toBe('更新后的接口规则');
    service.appendEvent({
      type: 'add',
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      actor: 'system',
      idempotencyKey: `key-${secret}`,
      reason: `${secret} ${'长'.repeat(1200)}`,
      entry: directEntry({ id: 'rm_reason01', key: 'reason-2', content: '原因脱敏规则' }),
    });
    const events = service.listEvents('reviewer');
    for (const event of events) {
      expect(event.reason ?? '').not.toContain(secret);
      expect(event.idempotencyKey).not.toContain(secret);
    }
    expect(events.filter((event) => (event.reason ?? '').includes('[REDACTED]')).length).toBeGreaterThanOrEqual(2);
    const appended = events.find((event) => event.entry?.id === 'rm_reason01')!;
    expect(appended.reason!.length).toBeLessThanOrEqual(1000);
    expect(appended.reason).toContain('[REDACTED]');
    expect(fs.readFileSync(service.eventsPath('reviewer'), 'utf8')).not.toContain(secret);
  });

  it('namespaces idempotency keys by role, scope and scopeId', () => {
    const { owner, service } = setupMemory();
    const first = remember(service, 'shared-key', '项目一共享幂等键规则', {
      projectId: 'proj-1',
      idempotencyKey: 'shared-key',
    });
    const second = remember(service, 'shared-key', '会话共享幂等键规则', {
      scope: 'session',
      sessionId: 's-20260301-0001',
      idempotencyKey: 'shared-key',
    });
    const third = remember(service, 'shared-key', '项目二共享幂等键规则', {
      projectId: 'proj-2',
      idempotencyKey: 'shared-key',
    });
    expect(first).toMatchObject({ accepted: true, action: 'added' });
    expect(second).toMatchObject({ accepted: true, action: 'added' });
    expect(third).toMatchObject({ accepted: true, action: 'added' });
    expect(new Set([first.id!, second.id!, third.id!]).size).toBe(3);
    expect(service.getEntry('reviewer', first.id!)?.content).toContain('项目一');
    expect(service.getEntry('reviewer', second.id!)?.content).toContain('会话');
    expect(service.getEntry('reviewer', third.id!)?.content).toContain('项目二');
    const duplicate = remember(service, 'shared-key', '项目一共享幂等键规则', {
      projectId: 'proj-1',
      idempotencyKey: 'shared-key',
    });
    expect(duplicate).toMatchObject({
      accepted: true,
      action: 'duplicate',
      duplicate: true,
      id: first.id,
    });
    const events = service.listEvents('reviewer');
    expect(events).toHaveLength(3);
    expect(events.filter((event) => event.idempotencyKey === 'shared-key')).toHaveLength(3);
    expect(service.verifyProjection('reviewer').ok).toBe(true);
    const dbCount = owner
      .prepare(
        "SELECT COUNT(*) AS count FROM role_memory_events WHERE role = 'reviewer' AND idempotency_key = 'shared-key'",
      )
      .get() as { count: number };
    expect(dbCount.count).toBe(3);
  });

  it('serializes reader projection sync/rebuild paths with the writer role lock', () => {
    let attempted = false;
    let contenderError: unknown;
    const refs: { reader?: RoleMemoryService } = {};
    const { service } = setupMemory({
      lockStaleMs: 80,
      wrapOwner: (base) =>
        wrapOwner(base, {
          afterTransaction: () => {
            if (attempted || refs.reader === undefined) return;
            attempted = true;
            try {
              refs.reader.listEntries({ role: 'reviewer' });
            } catch (error) {
              contenderError = error;
            }
          },
        }),
    });
    refs.reader = new RoleMemoryService({
      rootDir: service.rootDir,
      owner: service.owner,
      lockStaleMs: 80,
    });
    const readerService = refs.reader;
    const result = remember(service, 'concurrent-rule', '并发读者必须等待写者锁释放', {
      idempotencyKey: 'concurrent-1',
    });
    expect(result.accepted).toBe(true);
    expect(attempted).toBe(true);
    expect(contenderError).toBeInstanceOf(RoleMemoryError);
    expect((contenderError as RoleMemoryError).code).toBe('lock_timeout');
    expect(readerService.listEntries({ role: 'reviewer' }).map((entry) => entry.id)).toEqual([
      result.id,
    ]);
    expect(
      readerService
        .search({ role: 'reviewer', scope: 'project', projectId: 'proj-1', query: '并发读者' })
        .map((hit) => hit.id),
    ).toEqual([result.id]);
    expect(service.verifyProjection('reviewer').ok).toBe(true);
    expect(fs.existsSync(`${service.eventsPath('reviewer')}.lock`)).toBe(false);
  });

  it('verifies entry content/source_event_id consistency and keeps append/rebuild projections equivalent', () => {
    const { owner, service } = setupMemory();
    const added = remember(service, 'source-rule', '来源事件应保持为创建事件', {
      idempotencyKey: 'src-1',
    });
    remember(service, 'source-rule', '来源事件应保持为创建事件', { idempotencyKey: 'src-use-1' });
    expect(service.verifyProjection('reviewer').ok).toBe(true);
    const readRows = () =>
      owner
        .prepare('SELECT * FROM role_memory_entries WHERE role = ? ORDER BY entry_id ASC')
        .all('reviewer') as Array<Record<string, unknown>>;
    const sourceBefore = owner
      .prepare('SELECT source_event_id FROM role_memory_entries WHERE entry_id = ?')
      .get(added.id!) as { source_event_id: string | null };
    const addEvent = service.listEvents('reviewer').find((event) => event.type === 'add')!;
    expect(sourceBefore.source_event_id).toBe(addEvent.eventId);
    const beforeRows = readRows();
    service.rebuildProjection('reviewer');
    expect(readRows()).toEqual(beforeRows);
    expect(service.verifyProjection('reviewer').ok).toBe(true);

    owner
      .prepare(`UPDATE role_memory_entries SET content = 'tampered', source_event_id = NULL WHERE entry_id = ?`)
      .run(added.id!);
    expect(service.verifyProjection('reviewer').ok).toBe(false);
    expect(service.syncProjection('reviewer').rebuilt).toBe(true);
    expect(service.getEntry('reviewer', added.id!)?.content).toContain('来源事件应保持');
    expect(
      owner
        .prepare('SELECT source_event_id FROM role_memory_entries WHERE entry_id = ?')
        .get(added.id!),
    ).toEqual(sourceBefore);
    expect(service.verifyProjection('reviewer').ok).toBe(true);

    service.appendEvent({
      type: 'add',
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      actor: 'system',
      idempotencyKey: 'src-cmp-a',
      entry: directEntry({ id: 'rm_srca001', key: 'src-cmp-a', content: '合并来源检查规则' }),
    });
    service.appendEvent({
      type: 'add',
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      actor: 'system',
      idempotencyKey: 'src-cmp-b',
      entry: directEntry({ id: 'rm_srcb001', key: 'src-cmp-b', content: '合并来源检查规则' }),
    });
    expect(
      service.compact({
        role: 'reviewer',
        scope: 'project',
        projectId: 'proj-1',
        batchId: 'cmp_source_1',
      }).merged,
    ).toHaveLength(1);
    expect(service.rollbackBatch({ role: 'reviewer', batchId: 'cmp_source_1' }).rolledBack).toBe(true);
    const rolledBackRows = readRows();
    service.rebuildProjection('reviewer');
    expect(readRows()).toEqual(rolledBackRows);
    expect(service.verifyProjection('reviewer').ok).toBe(true);
  });

  it('rejects raw rollback events and cross-scope rollback batches', () => {
    const { service } = setupMemory();
    expect(() =>
      service.appendEvent({
        type: 'rollback',
        role: 'reviewer',
        scope: 'project',
        projectId: 'proj-1',
        actor: 'system',
        batchId: 'cmp_raw_1',
        targetId: 'cmp_raw_1',
        idempotencyKey: 'raw-rollback-1',
      }),
    ).toThrow(/rollbackBatch/);
    expect(service.listEvents('reviewer')).toEqual([]);

    const addEvent = {
      eventId: 'me_batchadd001',
      type: 'add',
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-1',
      actor: 'system',
      ts: '2026-03-01T00:00:00.000Z',
      idempotencyKey: 'batch-add-1',
      batchId: 'cmp_cross_1',
      entry: directEntry({ id: 'rm_cross001', key: 'cross', content: '跨作用域批次条目' }),
    };
    const rollbackEvent = {
      eventId: 'me_crossrb001',
      type: 'rollback',
      role: 'reviewer',
      scope: 'session',
      sessionId: 's-20260301-0001',
      actor: 'user',
      ts: '2026-03-01T00:01:00.000Z',
      idempotencyKey: 'cross-rb-1',
      batchId: 'cmp_cross_1',
      targetId: 'cmp_cross_1',
    };
    const eventsPath = service.eventsPath('reviewer');
    fs.mkdirSync(path.dirname(eventsPath), { recursive: true });
    fs.writeFileSync(
      eventsPath,
      `${JSON.stringify(addEvent)}\n${JSON.stringify(rollbackEvent)}\n`,
      'utf8',
    );
    expect(() => service.rebuildProjection('reviewer')).toThrow(/作用域|scope_mismatch/);
  });
});
