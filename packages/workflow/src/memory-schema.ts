import { z } from 'zod';
import { IsoDateTimeSchema } from '@cra2/protocol';

/**
 * Role memory contract (Design §7): canonical append-only event schema,
 * entry schema, scoring constants and candidate validation/sanitization.
 * The SQLite tables/FTS are a rebuildable projection of `events.jsonl`.
 */

export const ROLE_MEMORY_SCOPES = ['session', 'project'] as const;
export type RoleMemoryScope = (typeof ROLE_MEMORY_SCOPES)[number];

export const ROLE_MEMORY_EVENT_TYPES = [
  'add',
  'supersede',
  'expire',
  'use',
  'correct',
  'rollback',
] as const;
export type RoleMemoryEventType = (typeof ROLE_MEMORY_EVENT_TYPES)[number];

export const ROLE_MEMORY_KINDS = ['semantic', 'episodic', 'procedural'] as const;
export type RoleMemoryKind = (typeof ROLE_MEMORY_KINDS)[number];

export const ROLE_MEMORY_ACTORS = ['user', 'system', 'node'] as const;
export type RoleMemoryActor = (typeof ROLE_MEMORY_ACTORS)[number];

export const ROLE_MEMORY_STATUSES = ['active', 'superseded', 'expired'] as const;
export type RoleMemoryStatus = (typeof ROLE_MEMORY_STATUSES)[number];

export const ROLE_MEMORY_EVIDENCE_TYPES = [
  'run',
  'round',
  'finding',
  'message',
  'user_feedback',
  'path',
] as const;
export type RoleMemoryEvidenceType = (typeof ROLE_MEMORY_EVIDENCE_TYPES)[number];

/** Frozen quota/scoring constants (Design §7.4/§7.5; locked by tests). */
export const ROLE_MEMORY_LIMITS = {
  maxContentChars: 1000,
  maxActiveEntriesPerScope: 200,
  maxActiveContentCharsPerScope: 60_000,
  pinnedImportanceThreshold: 0.8,
  pinnedMaxTokens: 1000,
  recallMaxTokens: 2000,
  defaultTopK: 6,
  maxTopK: 50,
  similarityThreshold: 0.8,
  compactionMinEpisodic: 3,
  proceduralMinDistinctRuns: 2,
} as const;

export const ROLE_MEMORY_SCORE_WEIGHTS = {
  bm25: 0.55,
  importance: 0.2,
  recency: 0.15,
  access: 0.1,
} as const;

export const ROLE_MEMORY_RECENCY_HALF_LIFE_DAYS = 30;
export const ROLE_MEMORY_ACCESS_CAP = 10;

export const ROLE_MEMORY_ROLE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
export const ROLE_MEMORY_ENTRY_ID_PATTERN = /^rm_[A-Za-z0-9_-]{4,64}$/;
export const ROLE_MEMORY_EVENT_ID_PATTERN = /^me_[A-Za-z0-9_-]{4,64}$/;
export const ROLE_MEMORY_SCOPE_ID_MAX = 200;
export const ROLE_MEMORY_BATCH_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{3,80}$/;

export class RoleMemoryError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'RoleMemoryError';
    this.code = code;
  }
}

const RoleSchema = z.string().regex(ROLE_MEMORY_ROLE_PATTERN, 'role 必须匹配角色 id 格式');
const ScopeIdSchema = z.string().min(1).max(ROLE_MEMORY_SCOPE_ID_MAX);

export const RoleMemoryEvidenceSchema = z.strictObject({
  type: z.enum(ROLE_MEMORY_EVIDENCE_TYPES),
  ref: z.string().min(1).max(500),
  quote: z.string().min(1).max(500).optional(),
});
export type RoleMemoryEvidence = z.infer<typeof RoleMemoryEvidenceSchema>;

export const RoleMemoryEntrySchema = z
  .strictObject({
    id: z.string().regex(ROLE_MEMORY_ENTRY_ID_PATTERN),
    role: RoleSchema,
    scope: z.enum(ROLE_MEMORY_SCOPES),
    sessionId: ScopeIdSchema.optional(),
    projectId: ScopeIdSchema.optional(),
    kind: z.enum(ROLE_MEMORY_KINDS),
    key: z.string().min(1).max(200),
    content: z.string().min(1).max(ROLE_MEMORY_LIMITS.maxContentChars),
    evidence: z.array(RoleMemoryEvidenceSchema).min(1),
    status: z.enum(ROLE_MEMORY_STATUSES),
    supersedes: z.string().regex(ROLE_MEMORY_ENTRY_ID_PATTERN).optional(),
    validFrom: IsoDateTimeSchema.optional(),
    validUntil: IsoDateTimeSchema.optional(),
    importance: z.number().min(0).max(1),
    authoredBy: z.enum(ROLE_MEMORY_ACTORS),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
    lastUsedAt: IsoDateTimeSchema.optional(),
    accessCount: z.number().int().nonnegative(),
    batchId: z.string().regex(ROLE_MEMORY_BATCH_ID_PATTERN).optional(),
  })
  .superRefine((entry, ctx) => {
    if (entry.scope === 'session') {
      if (entry.sessionId === undefined) {
        ctx.addIssue({ code: 'custom', path: ['sessionId'], message: 'scope=session 需要 sessionId' });
      }
      if (entry.projectId !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['projectId'], message: 'scope=session 不允许 projectId' });
      }
    } else {
      if (entry.projectId === undefined) {
        ctx.addIssue({ code: 'custom', path: ['projectId'], message: 'scope=project 需要 projectId' });
      }
      if (entry.sessionId !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['sessionId'], message: 'scope=project 不允许 sessionId' });
      }
    }
  });
export type RoleMemoryEntry = z.infer<typeof RoleMemoryEntrySchema>;

export const RoleMemoryEventSchema = z
  .strictObject({
    eventId: z.string().regex(ROLE_MEMORY_EVENT_ID_PATTERN),
    type: z.enum(ROLE_MEMORY_EVENT_TYPES),
    role: RoleSchema,
    scope: z.enum(ROLE_MEMORY_SCOPES),
    sessionId: ScopeIdSchema.optional(),
    projectId: ScopeIdSchema.optional(),
    entry: RoleMemoryEntrySchema.optional(),
    targetId: z.string().min(1).max(ROLE_MEMORY_SCOPE_ID_MAX).optional(),
    actor: z.enum(ROLE_MEMORY_ACTORS),
    ts: IsoDateTimeSchema,
    reason: z.string().min(1).max(1000).optional(),
    idempotencyKey: z.string().min(1).max(300),
    batchId: z.string().regex(ROLE_MEMORY_BATCH_ID_PATTERN).optional(),
  })
  .superRefine((event, ctx) => {
    if (event.scope === 'session') {
      if (event.sessionId === undefined) {
        ctx.addIssue({ code: 'custom', path: ['sessionId'], message: 'scope=session 需要 sessionId' });
      }
      if (event.projectId !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['projectId'], message: 'scope=session 不允许 projectId' });
      }
    } else {
      if (event.projectId === undefined) {
        ctx.addIssue({ code: 'custom', path: ['projectId'], message: 'scope=project 需要 projectId' });
      }
      if (event.sessionId !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['sessionId'], message: 'scope=project 不允许 sessionId' });
      }
    }
    if (event.entry !== undefined) {
      if (event.entry.role !== event.role) {
        ctx.addIssue({ code: 'custom', path: ['entry', 'role'], message: 'entry.role 必须等于 event.role' });
      }
      if (event.entry.scope !== event.scope) {
        ctx.addIssue({ code: 'custom', path: ['entry', 'scope'], message: 'entry.scope 必须等于 event.scope' });
      }
      if (event.scope === 'session' && event.entry.sessionId !== event.sessionId) {
        ctx.addIssue({ code: 'custom', path: ['entry', 'sessionId'], message: 'entry.sessionId 必须等于 event.sessionId' });
      }
      if (event.scope === 'project' && event.entry.projectId !== event.projectId) {
        ctx.addIssue({ code: 'custom', path: ['entry', 'projectId'], message: 'entry.projectId 必须等于 event.projectId' });
      }
    }
    switch (event.type) {
      case 'add':
        if (event.entry === undefined) {
          ctx.addIssue({ code: 'custom', path: ['entry'], message: 'add 事件需要 entry' });
        }
        break;
      case 'supersede':
        if (event.targetId === undefined) {
          ctx.addIssue({ code: 'custom', path: ['targetId'], message: 'supersede 事件需要 targetId' });
        }
        if (event.entry?.supersedes !== undefined && event.entry.supersedes !== event.targetId) {
          ctx.addIssue({
            code: 'custom',
            path: ['entry', 'supersedes'],
            message: 'entry.supersedes 必须等于 targetId',
          });
        }
        break;
      case 'expire':
      case 'use':
        if (event.targetId === undefined) {
          ctx.addIssue({ code: 'custom', path: ['targetId'], message: `${event.type} 事件需要 targetId` });
        }
        if (event.entry !== undefined) {
          ctx.addIssue({ code: 'custom', path: ['entry'], message: `${event.type} 事件不允许携带 entry` });
        }
        break;
      case 'correct':
        if (event.targetId === undefined) {
          ctx.addIssue({ code: 'custom', path: ['targetId'], message: 'correct 事件需要 targetId' });
        }
        if (event.entry === undefined) {
          ctx.addIssue({ code: 'custom', path: ['entry'], message: 'correct 事件需要 entry' });
        }
        break;
      case 'rollback':
        if (event.batchId === undefined && event.targetId === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['batchId'],
            message: 'rollback 事件需要 batchId（或 targetId 指向 batchId）',
          });
        }
        if (event.entry !== undefined) {
          ctx.addIssue({ code: 'custom', path: ['entry'], message: 'rollback 事件不允许携带 entry' });
        }
        break;
    }
  });
export type RoleMemoryEvent = z.infer<typeof RoleMemoryEventSchema>;

export type RoleMemoryEventInput = Omit<
  RoleMemoryEvent,
  'eventId' | 'ts' | 'idempotencyKey'
> & {
  readonly eventId?: string;
  readonly ts?: string;
  readonly idempotencyKey?: string;
};

export const RoleMemoryCandidateSchema = z.strictObject({
  key: z.string().min(1).max(200),
  content: z.string().min(1),
  kind: z.enum(ROLE_MEMORY_KINDS).optional(),
  evidence: z.array(RoleMemoryEvidenceSchema).min(1),
  importance: z.number().min(0).max(1).optional(),
  validFrom: IsoDateTimeSchema.optional(),
  validUntil: IsoDateTimeSchema.optional(),
  ttlSeconds: z.number().int().positive().max(60 * 60 * 24 * 3650).optional(),
});
export type RoleMemoryCandidate = z.infer<typeof RoleMemoryCandidateSchema>;

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b([a-z][a-z0-9+.-]*):\/\/[^/\s:@]+:[^/\s@]+@/gi,
  /\bsk-[A-Za-z0-9_-]{6,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{6,}\b/gi,
  /\b(?:api[_-]?key|access[_-]?token|secret|password|passwd|token)\s*[:=]\s*["']?[^\s"',;]{4,}/gi,
  /\bgh[pousr]_[A-Za-z0-9]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  /\b1[3-9]\d{9}\b/g,
];

/** Masks secret-like substrings before role memory persistence (Design §7.2). */
export function redactSecretsInText(text: string): { readonly text: string; readonly redacted: boolean } {
  let result = text;
  let redacted = false;
  for (const pattern of SECRET_PATTERNS) {
    const next = result.replace(pattern, '[REDACTED]');
    if (next !== result) redacted = true;
    result = next;
  }
  return { text: result, redacted };
}

/** Heuristic guard preventing full source code from being stored as memory. */
export function looksLikeCompleteCode(text: string): boolean {
  if (text.includes('```')) return true;
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length >= 8) return true;
  if (
    lines.length >= 4 &&
    /(^|\n)\s*(export\s+|import\s+|function\s+|class\s+|interface\s+|const\s+\w+\s*=|let\s+\w+\s*=|def\s+|#include\b|package\s+)/.test(
      text,
    )
  ) {
    return true;
  }
  return text.length > 300 && /[{};]/.test(text) && /\b(return|function|const|let|var|class)\b/.test(text);
}

export function normalizeMemoryKey(key: string): string {
  return key.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function normalizeMemoryContent(content: string): string {
  return content.trim().replace(/\s+/g, ' ').toLowerCase();
}

function charBigrams(text: string): Set<string> {
  const normalized = normalizeMemoryContent(text);
  const chars = Array.from(normalized);
  const result = new Set<string>();
  if (chars.length === 1) {
    result.add(chars[0]!);
    return result;
  }
  for (let index = 0; index < chars.length - 1; index += 1) {
    result.add(`${chars[index]!}${chars[index + 1]!}`);
  }
  return result;
}

/** Token-bigram Jaccard similarity used for reconciliation/compaction merges. */
export function memoryContentSimilarity(a: string, b: string): number {
  if (normalizeMemoryContent(a) === normalizeMemoryContent(b)) return 1;
  const left = charBigrams(a);
  const right = charBigrams(b);
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const token of left) if (right.has(token)) intersection += 1;
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** Maps FTS5 bm25 rank (<= 0, lower is better) to a [0,1] relevance score. */
export function bm25ToRelevance(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  const strength = Math.max(0, -raw);
  return 1 / (1 + Math.exp(-4 * strength));
}

export interface ResolvedRoleMemoryScope {
  readonly scope: RoleMemoryScope;
  readonly scopeId: string;
  readonly sessionId?: string;
  readonly projectId?: string;
}

export function resolveMemoryScope(input: {
  readonly scope: RoleMemoryScope;
  readonly sessionId?: string;
  readonly projectId?: string;
}): ResolvedRoleMemoryScope {
  if (input.scope === 'session') {
    if (input.sessionId === undefined || input.sessionId.length === 0) {
      throw new RoleMemoryError('scope_required', 'scope=session 需要 sessionId');
    }
    if (input.sessionId.length > ROLE_MEMORY_SCOPE_ID_MAX) {
      throw new RoleMemoryError('invalid_scope', 'sessionId 过长');
    }
    return { scope: 'session', scopeId: input.sessionId, sessionId: input.sessionId };
  }
  if (input.projectId === undefined || input.projectId.length === 0) {
    throw new RoleMemoryError('scope_required', 'scope=project 需要 projectId（绑定工作区/项目 id）');
  }
  if (input.projectId.length > ROLE_MEMORY_SCOPE_ID_MAX) {
    throw new RoleMemoryError('invalid_scope', 'projectId 过长');
  }
  return { scope: 'project', scopeId: input.projectId, projectId: input.projectId };
}

export const ROLE_MEMORY_TOOL_MATRIX = {
  encoder: { memory_search: true, remember: true },
  reviewer: { memory_search: true, remember: true },
  fixer: { memory_search: true, remember: true },
  orchestrator: { memory_search: true, remember: true },
} as const;

export type RoleMemoryToolName = keyof (typeof ROLE_MEMORY_TOOL_MATRIX)['reviewer'];

/** Explicit built-in role matrix for role-memory tool exposure (Design §7.4). */
export function roleMayUseMemoryTool(role: string, tool: RoleMemoryToolName): boolean {
  const row = (ROLE_MEMORY_TOOL_MATRIX as Record<string, Record<string, boolean>>)[role];
  return row?.[tool] === true;
}
