import {
  ROLE_MEMORY_ACCESS_CAP,
  ROLE_MEMORY_LIMITS,
  ROLE_MEMORY_RECENCY_HALF_LIFE_DAYS,
  ROLE_MEMORY_SCORE_WEIGHTS,
  RoleMemoryEntrySchema,
  RoleMemoryError,
  RoleMemoryEventSchema,
  looksLikeCompleteCode,
  memoryContentSimilarity,
  normalizeMemoryKey,
  redactSecretsInText,
  type RoleMemoryActor,
  type RoleMemoryEntry,
  type RoleMemoryEvent,
  type RoleMemoryEvidence,
  type RoleMemoryKind,
  type RoleMemoryScope,
  type ResolvedRoleMemoryScope,
} from './memory-schema.js';

/**
 * Pure role-memory helpers: event folding/validity, entry comparison, scoring,
 * text rendering and event-log parsing. Kept free of filesystem/SQLite access
 * so RoleMemoryService stays focused on persistence and locking.
 */

export interface RoleMemoryScoreBreakdown {
  readonly bm25: number;
  readonly importance: number;
  readonly recency: number;
  readonly access: number;
  readonly relevance: number;
}

export interface RoleMemoryHit extends RoleMemoryEntry {
  readonly score: number;
  readonly scoreBreakdown: RoleMemoryScoreBreakdown;
}

export interface LoadedEvent {
  readonly event: RoleMemoryEvent;
  readonly lineNo: number;
}

export interface FoldContext {
  readonly entries: Map<string, RoleMemoryEntry>;
  readonly events: RoleMemoryEvent[];
}

export function scopeIdOf(input: {
  readonly scope: RoleMemoryScope;
  readonly sessionId?: string;
  readonly projectId?: string;
}): string {
  return input.scope === 'session' ? (input.sessionId ?? '') : (input.projectId ?? '');
}

export function entryValidityActive(entry: RoleMemoryEntry, nowMs: number): boolean {
  if (entry.validFrom !== undefined) {
    const fromMs = Date.parse(entry.validFrom);
    if (Number.isFinite(fromMs) && fromMs > nowMs) return false;
  }
  if (entry.validUntil !== undefined) {
    const untilMs = Date.parse(entry.validUntil);
    if (Number.isFinite(untilMs) && untilMs <= nowMs) return false;
  }
  return true;
}

function evidenceKey(evidence: RoleMemoryEvidence): string {
  return `${evidence.type}|${evidence.ref}|${evidence.quote ?? ''}`;
}

export function unionEvidence(lists: readonly (readonly RoleMemoryEvidence[])[]): RoleMemoryEvidence[] {
  const map = new Map<string, RoleMemoryEvidence>();
  for (const list of lists) {
    for (const item of list) map.set(evidenceKey(item), item);
  }
  return [...map.values()].sort((a, b) => (evidenceKey(a) < evidenceKey(b) ? -1 : evidenceKey(a) > evidenceKey(b) ? 1 : 0));
}

/** Compares two ISO timestamps by instant (falls back to lexical). */
export function compareIso(a: string, b: string): number {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Union of validity starts: any open start makes the union unbounded. */
export function earliestIso(values: readonly (string | undefined)[]): string | undefined {
  if (values.length === 0 || values.some((value) => value === undefined)) return undefined;
  const present = values.filter((value): value is string => value !== undefined);
  return [...present].sort(compareIso)[0];
}

/** Union of validity ends: any open end makes the union unbounded. */
export function latestIso(values: readonly (string | undefined)[]): string | undefined {
  if (values.length === 0 || values.some((value) => value === undefined)) return undefined;
  const present = values.filter((value): value is string => value !== undefined);
  return [...present].sort(compareIso)[present.length - 1];
}

export function clampTopK(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(ROLE_MEMORY_LIMITS.maxTopK, Math.trunc(value)));
}

function renderMemoryEntryBlock(entry: RoleMemoryEntry): string {
  const evidence = entry.evidence.map((item) => `${item.type}:${item.ref}`).join(', ');
  return [
    `- **${entry.key}** (${entry.id}; kind=${entry.kind}; importance=${entry.importance}; authoredBy=${entry.authoredBy}; status=${entry.status}; updated=${entry.updatedAt}${
      entry.validUntil !== undefined ? `; validUntil=${entry.validUntil}` : ''
    })`,
    `  ${entry.content}`,
    `  evidence: ${evidence}`,
  ].join('\n');
}

/** Renders the human-readable read-only MEMORY.md projection content. */
export function renderRoleMemoryMarkdown(role: string, entries: readonly RoleMemoryEntry[]): string {
  const active = entries.filter((entry) => entry.status === 'active');
  const groups = new Map<string, RoleMemoryEntry[]>();
  for (const entry of active) {
    const groupKey = `${entry.scope}:${scopeIdOf(entry)}`;
    const list = groups.get(groupKey) ?? [];
    list.push(entry);
    groups.set(groupKey, list);
  }
  const lines: string[] = [
    `# Role Memory — ${role}`,
    '',
    '> 只读投影：由 memory/roles/' + role + '/events.jsonl 重建；请通过 correct 事件（UI/API）修改，不要手工编辑本文件。',
    '',
  ];
  for (const groupKey of [...groups.keys()].sort()) {
    lines.push(`## ${groupKey}`, '');
    const entriesInGroup = groups.get(groupKey)!;
    const kinds = [...new Set(entriesInGroup.map((entry) => entry.kind))].sort();
    for (const kind of kinds) {
      lines.push(`### ${kind}`, '');
      const kindEntries = entriesInGroup
        .filter((entry) => entry.kind === kind)
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      for (const entry of kindEntries) lines.push(renderMemoryEntryBlock(entry));
      lines.push('');
    }
  }
  if (active.length === 0) {
    lines.push('（暂无 active 条目）', '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * Applies one canonical event to the folded entry map. Returns the ids of
 * entries whose persisted state changed.
 */
export function foldEvent(context: FoldContext, event: RoleMemoryEvent): string[] {
  const changed = new Set<string>();
  const scopeId = scopeIdOf(event);
  const assertScope = (entry: RoleMemoryEntry): void => {
    if (entry.role !== event.role || scopeIdOf(entry) !== scopeId || entry.scope !== event.scope) {
      throw new RoleMemoryError('scope_mismatch', `条目 ${entry.id} 不属于事件作用域 ${event.role}/${event.scope}:${scopeId}`);
    }
  };
  const ensureActiveKeyFree = (candidate: RoleMemoryEntry): void => {
    const normalizedKey = normalizeMemoryKey(candidate.key);
    for (const existing of context.entries.values()) {
      if (
        existing.id !== candidate.id &&
        existing.role === event.role &&
        existing.scope === event.scope &&
        scopeIdOf(existing) === scopeId &&
        existing.status === 'active' &&
        normalizeMemoryKey(existing.key) === normalizedKey
      ) {
        throw new RoleMemoryError(
          'active_key_conflict',
          `作用域内已存在 active 条目 ${existing.id}（key=${existing.key}）`,
        );
      }
    }
  };
  const assertNotProtected = (target: RoleMemoryEntry): void => {
    if (target.authoredBy === 'user' && event.actor !== 'user') {
      throw new RoleMemoryError(
        'protected_user_entry',
        `条目 ${target.id} 由用户创建，禁止被自动 ${event.type}`,
      );
    }
  };
  const setEntry = (entry: RoleMemoryEntry): void => {
    context.entries.set(entry.id, entry);
    changed.add(entry.id);
  };

  switch (event.type) {
    case 'add': {
      const entry = event.entry!;
      assertScope(entry);
      if (context.entries.has(entry.id)) {
        throw new RoleMemoryError('duplicate_entry', `条目 ${entry.id} 已存在`);
      }
      if (entry.status !== 'active') {
        throw new RoleMemoryError('invalid_event', 'add 事件的 entry.status 必须为 active');
      }
      ensureActiveKeyFree(entry);
      setEntry(entry);
      break;
    }
    case 'supersede': {
      const targetId = event.targetId!;
      const target = context.entries.get(targetId);
      if (target === undefined) {
        throw new RoleMemoryError('target_missing', `supersede 目标条目不存在：${targetId}`);
      }
      assertScope(target);
      assertNotProtected(target);
      if (target.status !== 'active') {
        throw new RoleMemoryError('invalid_transition', `目标条目 ${targetId} 状态为 ${target.status}，不能 supersede`);
      }
      setEntry({ ...target, status: 'superseded', updatedAt: event.ts });
      if (event.entry !== undefined) {
        const entry = event.entry;
        assertScope(entry);
        if (context.entries.has(entry.id)) {
          throw new RoleMemoryError('duplicate_entry', `条目 ${entry.id} 已存在`);
        }
        if (entry.supersedes !== undefined && entry.supersedes !== targetId) {
          throw new RoleMemoryError('invalid_event', 'entry.supersedes 与事件 targetId 不一致');
        }
        if (entry.status !== 'active') {
          throw new RoleMemoryError('invalid_event', 'supersede 新条目状态必须为 active');
        }
        const withSupersedes: RoleMemoryEntry = {
          ...entry,
          supersedes: targetId,
          ...(event.batchId !== undefined ? { batchId: event.batchId } : entry.batchId !== undefined ? { batchId: entry.batchId } : {}),
        };
        ensureActiveKeyFree(withSupersedes);
        setEntry(withSupersedes);
      }
      break;
    }
    case 'expire': {
      const targetId = event.targetId!;
      const target = context.entries.get(targetId);
      if (target === undefined) {
        throw new RoleMemoryError('target_missing', `expire 目标条目不存在：${targetId}`);
      }
      assertScope(target);
      assertNotProtected(target);
      if (target.status !== 'active') {
        throw new RoleMemoryError('invalid_transition', `目标条目 ${targetId} 状态为 ${target.status}，不能 expire`);
      }
      setEntry({ ...target, status: 'expired', updatedAt: event.ts });
      break;
    }
    case 'use': {
      const targetId = event.targetId!;
      const target = context.entries.get(targetId);
      if (target === undefined) {
        throw new RoleMemoryError('target_missing', `use 目标条目不存在：${targetId}`);
      }
      assertScope(target);
      if (target.status !== 'active') {
        throw new RoleMemoryError('invalid_transition', `目标条目 ${targetId} 状态为 ${target.status}，不能 use`);
      }
      setEntry({
        ...target,
        accessCount: target.accessCount + 1,
        lastUsedAt: event.ts,
      });
      break;
    }
    case 'correct': {
      if (event.actor !== 'user') {
        throw new RoleMemoryError('protected_user_entry', 'correct 事件只能由用户发起');
      }
      const targetId = event.targetId!;
      const target = context.entries.get(targetId);
      if (target === undefined) {
        throw new RoleMemoryError('target_missing', `correct 目标条目不存在：${targetId}`);
      }
      assertScope(target);
      const entry = event.entry!;
      assertScope(entry);
      if (entry.authoredBy !== 'user') {
        throw new RoleMemoryError('invalid_event', 'correct 新条目必须 authoredBy=user');
      }
      if (entry.id === targetId) {
        throw new RoleMemoryError('invalid_event', 'correct 新条目 id 不能与目标相同');
      }
      if (context.entries.has(entry.id)) {
        throw new RoleMemoryError('duplicate_entry', `条目 ${entry.id} 已存在`);
      }
      setEntry({ ...target, status: 'superseded', updatedAt: event.ts });
      const corrected: RoleMemoryEntry = {
        ...entry,
        status: 'active',
        supersedes: targetId,
        authoredBy: 'user',
      };
      ensureActiveKeyFree(corrected);
      setEntry(corrected);
      break;
    }
    case 'rollback': {
      const batchId = event.batchId ?? event.targetId!;
      const batchEvents = context.events
        .map((prior, index) => ({ prior, index }))
        .filter(({ prior }) => prior.batchId === batchId && prior.type !== 'rollback');
      if (batchEvents.length === 0) {
        throw new RoleMemoryError('batch_missing', `rollback 找不到批次 ${batchId}`);
      }
      if (
        batchEvents.some(
          ({ prior }) => prior.scope !== event.scope || scopeIdOf(prior) !== scopeId,
        )
      ) {
        throw new RoleMemoryError(
          'scope_mismatch',
          `rollback 批次 ${batchId} 不属于事件作用域 ${event.role}/${event.scope}:${scopeId}`,
        );
      }
      const stateChangingEvents = new Set(['add', 'supersede', 'expire', 'correct']);
      const laterChange = (entryId: string, batchEventIndex: number): boolean => {
        return context.events.some(
          (later, index) =>
            index > batchEventIndex &&
            later.batchId !== batchId &&
            stateChangingEvents.has(later.type) &&
            (later.targetId === entryId || later.entry?.id === entryId),
        );
      };
      const restoreIfAllowed = (entryId: string | undefined, batchEventIndex: number): void => {
        if (entryId === undefined) return;
        const current = context.entries.get(entryId);
        if (current === undefined || (current.status !== 'superseded' && current.status !== 'expired')) return;
        // Never auto-modify user-authored entries during rollback.
        if (current.authoredBy === 'user' && event.actor !== 'user') return;
        // A representative created by this very batch is already superseded by rollback.
        if (current.batchId === batchId) return;
        if (laterChange(entryId, batchEventIndex)) return;
        const normalizedKey = normalizeMemoryKey(current.key);
        const hasActiveConflict = [...context.entries.values()].some(
          (other) =>
            other.id !== current.id &&
            other.role === current.role &&
            other.scope === current.scope &&
            scopeIdOf(other) === scopeIdOf(current) &&
            other.status === 'active' &&
            normalizeMemoryKey(other.key) === normalizedKey,
        );
        if (hasActiveConflict) return;
        setEntry({ ...current, status: 'active', updatedAt: event.ts });
      };
      for (const { prior, index } of batchEvents) {
        if (prior.type === 'supersede') {
          if (prior.entry !== undefined) {
            const representative = context.entries.get(prior.entry.id);
            if (
              representative !== undefined &&
              !laterChange(representative.id, index) &&
              !(representative.authoredBy === 'user' && event.actor !== 'user')
            ) {
              setEntry({ ...representative, status: 'superseded', updatedAt: event.ts });
            }
          }
          restoreIfAllowed(prior.targetId, index);
        } else if (prior.type === 'expire') {
          restoreIfAllowed(prior.targetId, index);
        } else if (prior.type === 'add') {
          const added = prior.entry !== undefined ? context.entries.get(prior.entry.id) : undefined;
          if (
            added !== undefined &&
            !laterChange(added.id, index) &&
            !(added.authoredBy === 'user' && event.actor !== 'user')
          ) {
            setEntry({ ...added, status: 'superseded', updatedAt: event.ts });
          }
        } else if (prior.type === 'correct') {
          if (prior.entry !== undefined) {
            const corrected = context.entries.get(prior.entry.id);
            if (
              corrected !== undefined &&
              !laterChange(corrected.id, index) &&
              !(corrected.authoredBy === 'user' && event.actor !== 'user')
            ) {
              setEntry({ ...corrected, status: 'superseded', updatedAt: event.ts });
            }
          }
          restoreIfAllowed(prior.targetId, index);
        }
      }
      break;
    }
  }
  return [...changed];
}

export function foldAllEvents(events: readonly RoleMemoryEvent[]): Map<string, RoleMemoryEntry> {
  const context: FoldContext = { entries: new Map(), events: [] };
  for (const event of events) {
    foldEvent(context, event);
    context.events.push(event);
  }
  return context.entries;
}

/** Parses and validates canonical events.jsonl text for one role. */
export function parseRoleMemoryEventsText(role: string, text: string): LoadedEvent[] {
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const events: LoadedEvent[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.trim().length === 0) {
      throw new RoleMemoryError('corrupt_events', `events.jsonl 第 ${index + 1} 行为空行`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new RoleMemoryError(
        'corrupt_events',
        `events.jsonl 第 ${index + 1} 行不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const result = RoleMemoryEventSchema.safeParse(parsed);
    if (!result.success) {
      throw new RoleMemoryError(
        'corrupt_events',
        `events.jsonl 第 ${index + 1} 行不符合事件 schema：${result.error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    if (result.data.role !== role) {
      throw new RoleMemoryError(
        'corrupt_events',
        `events.jsonl 第 ${index + 1} 行 role=${result.data.role} 与目录角色 ${role} 不一致`,
      );
    }
    events.push({ event: result.data, lineNo: index + 1 });
  }
  return events;
}

export interface MakeMemoryEntryInput {
  readonly role: string;
  readonly scopeInfo: ResolvedRoleMemoryScope;
  readonly kind: RoleMemoryKind;
  readonly key: string;
  readonly content: string;
  readonly evidence: readonly RoleMemoryEvidence[];
  readonly importance: number;
  readonly authoredBy: RoleMemoryActor;
  readonly ts: string;
  readonly id: string;
  readonly supersedes?: string;
  readonly validFrom?: string;
  readonly validUntil?: string;
  readonly batchId?: string;
}

export function makeMemoryEntry(input: MakeMemoryEntryInput): RoleMemoryEntry {
  return RoleMemoryEntrySchema.parse({
    id: input.id,
    role: input.role,
    scope: input.scopeInfo.scope,
    ...(input.scopeInfo.scope === 'session'
      ? { sessionId: input.scopeInfo.sessionId }
      : { projectId: input.scopeInfo.projectId }),
    kind: input.kind,
    key: input.key,
    content: input.content,
    evidence: [...input.evidence],
    status: 'active',
    ...(input.supersedes !== undefined ? { supersedes: input.supersedes } : {}),
    ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
    ...(input.validUntil !== undefined ? { validUntil: input.validUntil } : {}),
    importance: input.importance,
    authoredBy: input.authoredBy,
    createdAt: input.ts,
    updatedAt: input.ts,
    accessCount: 0,
    ...(input.batchId !== undefined ? { batchId: input.batchId } : {}),
  });
}

export function sanitizeMemoryEventEntry(event: RoleMemoryEvent): RoleMemoryEvent {
  if (event.entry === undefined) return event;
  const entry = event.entry;
  if (looksLikeCompleteCode(entry.content)) {
    throw new RoleMemoryError('contains_code', '记忆条目包含完整代码，禁止写入');
  }
  if (entry.content.length > ROLE_MEMORY_LIMITS.maxContentChars) {
    throw new RoleMemoryError('content_too_long', `记忆条目超过 ${ROLE_MEMORY_LIMITS.maxContentChars} 字符`);
  }
  const content = redactSecretsInText(entry.content).text;
  const key = normalizeMemoryKey(redactSecretsInText(entry.key).text);
  const evidence: RoleMemoryEvidence[] = entry.evidence.map((item) => ({
    type: item.type,
    ref: redactSecretsInText(item.ref).text,
    ...(item.quote !== undefined ? { quote: redactSecretsInText(item.quote).text } : {}),
  }));
  return RoleMemoryEventSchema.parse({
    ...event,
    entry: { ...entry, key, content, evidence },
  });
}

/** Scores one candidate entry by weighted bm25/importance/recency/access. */
export function scoreMemoryEntry(
  entry: RoleMemoryEntry,
  relevance: number,
  nowMs: number,
): { readonly score: number; readonly breakdown: RoleMemoryScoreBreakdown } {
  const updatedMs = Date.parse(entry.updatedAt);
  const ageDays = Number.isFinite(updatedMs) ? Math.max(0, (nowMs - updatedMs) / 86_400_000) : 0;
  const recency = Math.pow(0.5, ageDays / ROLE_MEMORY_RECENCY_HALF_LIFE_DAYS);
  const accessNorm = Math.min(
    1,
    Math.log1p(entry.accessCount) / Math.log1p(ROLE_MEMORY_ACCESS_CAP),
  );
  const breakdown: RoleMemoryScoreBreakdown = {
    bm25: relevance,
    importance: entry.importance,
    recency,
    access: accessNorm,
    relevance,
  };
  const score =
    ROLE_MEMORY_SCORE_WEIGHTS.bm25 * relevance +
    ROLE_MEMORY_SCORE_WEIGHTS.importance * entry.importance +
    ROLE_MEMORY_SCORE_WEIGHTS.recency * recency +
    ROLE_MEMORY_SCORE_WEIGHTS.access * accessNorm;
  return { score, breakdown };
}

export function sortScoredHits(
  items: Array<{ readonly entry: RoleMemoryEntry; readonly relevance: number }>,
  nowMs: number,
): RoleMemoryHit[] {
  const scored = items.map(({ entry, relevance }) => {
    const { score, breakdown } = scoreMemoryEntry(entry, relevance, nowMs);
    return { ...entry, score, scoreBreakdown: breakdown };
  });
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.updatedAt !== b.updatedAt) return compareIso(b.updatedAt, a.updatedAt);
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return scored;
}

export function applyMemoryTokenBudget(
  hits: readonly RoleMemoryHit[],
  maxTokens: number,
  topK: number,
  estimateTokens: (text: string) => number,
): RoleMemoryHit[] {
  const selected: RoleMemoryHit[] = [];
  let tokens = 0;
  for (const hit of hits) {
    if (selected.length >= topK) break;
    const cost = Math.max(1, estimateTokens(hit.content));
    if (selected.length > 0 && tokens + cost > maxTokens) break;
    selected.push(hit);
    tokens += cost;
  }
  return selected;
}

export function clusterMemoryEntries(
  entries: readonly RoleMemoryEntry[],
  similarityThreshold: number,
): RoleMemoryEntry[][] {
  const remaining = [...entries];
  const clusters: RoleMemoryEntry[][] = [];
  while (remaining.length > 0) {
    const seed = remaining.shift()!;
    const cluster = [seed];
    let index = 0;
    while (index < remaining.length) {
      const candidate = remaining[index]!;
      const joins = cluster.some(
        (member) =>
          normalizeMemoryKey(member.key) === normalizeMemoryKey(candidate.key) ||
          memoryContentSimilarity(member.content, candidate.content) >= similarityThreshold,
      );
      if (joins) {
        cluster.push(candidate);
        remaining.splice(index, 1);
      } else {
        index += 1;
      }
    }
    clusters.push(cluster);
  }
  return clusters;
}
