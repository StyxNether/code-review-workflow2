import type { MemoryEntry, MemoryInjection } from '@cra2/protocol';
import type { MemorySearchCandidate } from './types.js';

const WHITESPACE = /[ \t\r\n]+/;

/** Splits a query into whitespace-delimited terms (max 12). */
export function tokenizeQuery(query: string): string[] {
  return query
    .trim()
    .split(WHITESPACE)
    .filter((term) => term.length > 0)
    .slice(0, 12);
}

/**
 * Builds an FTS5 phrase-AND query. Returns null when the query (or any term)
 * is shorter than 3 characters, which must use the LIKE fallback because the
 * trigram tokenizer cannot index 1–2 character sequences (Design §9.4).
 */
export function buildFtsQuery(query: string): string | null {
  const trimmed = query.trim();
  if (trimmed === '' || [...trimmed].length < 3) {
    return null;
  }
  const terms = tokenizeQuery(trimmed);
  if (terms.length === 0 || terms.some((term) => [...term].length < 3)) {
    return null;
  }
  return terms.map((term) => '"' + term.replace(/"/g, '""') + '"').join(' AND ');
}

/** Converts a stored entry into the context injection DTO. */
export function entryToInjection(entry: MemoryEntry, truncated = false): MemoryInjection {
  return {
    id: entry.id,
    scope: entry.scope,
    kind: entry.kind,
    content: entry.content,
    origin: entry.origin,
    updatedAt: entry.updatedAt,
    ...(entry.validUntil !== undefined ? { validUntil: entry.validUntil } : {}),
    importance: entry.importance,
    ...(truncated ? { truncated: true } : {}),
  };
}

function recencyScore(updatedAt: string, nowMs: number): number {
  const parsed = Date.parse(updatedAt);
  if (!Number.isFinite(parsed)) {
    return 0;
  }
  const ageDays = Math.max(0, (nowMs - parsed) / 86_400_000);
  return Math.max(0, 1 - ageDays / 30);
}

function accessScore(accessCount: number): number {
  return Math.min(1, Math.log1p(Math.max(0, accessCount)) / Math.log1p(10));
}

/**
 * Re-ranks FTS/LIKE candidates by BM25 position + importance + recency +
 * accessCount (Design §9.4). Deterministic: ties break by id ascending.
 * Weights: FTS 0.45/0.25/0.20/0.10; LIKE fallback (no BM25) 0.50/0.35/0.15.
 */
export function rankMemoryEntries(candidates: readonly MemorySearchCandidate[], now: Date): MemoryEntry[] {
  if (candidates.length === 0) {
    return [];
  }
  const nowMs = now.getTime();
  const byBm25 = candidates
    .filter((candidate) => candidate.bm25 !== undefined)
    .sort(
      (a, b) =>
        (a.bm25 ?? 0) - (b.bm25 ?? 0) || (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0),
    );
  const bm25Norm = new Map<string, number>();
  byBm25.forEach((candidate, index) => {
    bm25Norm.set(
      candidate.entry.id,
      byBm25.length === 1 ? 1 : 1 - index / (byBm25.length - 1),
    );
  });
  const hasBm25 = byBm25.length > 0;

  const scored = candidates.map((candidate) => {
    const entry = candidate.entry;
    const recency = recencyScore(entry.updatedAt, nowMs);
    const access = accessScore(entry.accessCount);
    let score: number;
    if (hasBm25) {
      const lexical = bm25Norm.get(entry.id) ?? 0;
      score = 0.45 * lexical + 0.25 * entry.importance + 0.2 * recency + 0.1 * access;
    } else {
      score = 0.5 * entry.importance + 0.35 * recency + 0.15 * access;
    }
    return { entry, score };
  });
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0),
  );
  return scored.map((item) => item.entry);
}
