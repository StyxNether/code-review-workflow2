import type {
  MemoryEntry,
  MemoryEvent,
  MemoryEventAction,
  MemoryInjection,
  MemoryKind,
  MemoryOrigin,
  MemoryScope,
  MemorySearchMode,
  MemoryStatus,
} from '@cra2/protocol';

export type {
  MemoryEntry,
  MemoryEvent,
  MemoryEventAction,
  MemoryInjection,
  MemoryKind,
  MemoryOrigin,
  MemoryScope,
  MemorySearchMode,
  MemoryStatus,
};

/** Filter shared by memory store and service queries. */
export interface MemoryFilter {
  scope?: MemoryScope | 'all';
  projectId?: string;
  statuses?: readonly MemoryStatus[];
  includeQuarantined?: boolean;
  includeDeleted?: boolean;
  /** When set, excludes entries whose `validUntil` is at or before this ISO instant. */
  validAt?: string;
}

export interface MemorySearchCandidate {
  entry: MemoryEntry;
  /** Raw bm25 score from FTS5 (lower is better); undefined for LIKE fallback. */
  bm25?: number;
}

/** Low-level SQLite memory store port (single source of truth). */
export interface MemoryStore {
  insertEntry(entry: MemoryEntry): void;
  updateEntry(entry: MemoryEntry): void;
  getEntry(id: string): MemoryEntry | undefined;
  listEntries(filter?: MemoryFilter): MemoryEntry[];
  findActiveByKey(scope: MemoryScope, projectId: string | undefined, key: string): MemoryEntry | undefined;
  findActiveByContent(scope: MemoryScope, projectId: string | undefined, content: string): MemoryEntry | undefined;
  searchFts(ftsQuery: string, filter: MemoryFilter, limit: number): MemorySearchCandidate[];
  searchLike(terms: readonly string[], filter: MemoryFilter, limit: number): MemoryEntry[];
  syncFtsRow(entry: MemoryEntry): void;
  removeFtsRow(memoryId: string): void;
  insertEvent(event: MemoryEvent): void;
  listEvents(filter?: { memoryId?: string; limit?: number }): MemoryEvent[];
}

/** Where a memory candidate came from; gates automatic commits (Design §9.3). */
export type MemoryCandidateSource = 'user' | 'session_summary' | 'tool' | 'file' | 'repo';

export interface RememberOptions {
  origin: MemoryOrigin;
  source?: MemoryCandidateSource;
  projectId?: string;
  sessionId?: string;
  actor?: string;
  /** Overrides the source-based auto-commit gate (used by UI/API confirmation flows). */
  autoCommit?: boolean;
}

export interface RememberResult {
  entry: MemoryEntry;
  action: 'created' | 'superseded' | 'deduped' | 'quarantined';
  mirrorStale: boolean;
}

/** Result of a memory mutation that also reports Markdown mirror regeneration status. */
export interface MemoryMutationResult {
  entry: MemoryEntry;
  mirrorStale: boolean;
}

export interface UpdateMemoryPatch {
  content?: string;
  importance?: number;
  quarantined?: boolean;
  status?: MemoryStatus;
  key?: string;
  validUntil?: string | null;
}

export interface MemorySearchOptions {
  scope?: MemoryScope | 'all';
  projectId?: string;
  limit?: number;
  maxTokens?: number;
  /** Use a fixed instant for validity filtering/tests. */
  now?: Date;
}

export interface MemorySearchResult {
  entries: MemoryEntry[];
  injections: MemoryInjection[];
  mode: MemorySearchMode;
  truncated: boolean;
  omitted: number;
  tokensUsed: number;
  content: string;
}

export interface PinnedSelectionResult {
  entries: MemoryEntry[];
  injections: MemoryInjection[];
  omitted: number;
  tokensUsed: number;
  content: string;
}

export interface MirrorState {
  stale: boolean;
  lastError?: string;
  lastGeneratedAt?: string;
  /** Scope/project targets whose last mirror regeneration failed. */
  staleTargets?: string[];
}

/** Optional event sink used to publish `memory.updated` durable events. */
export interface MemoryEventSink {
  appendEvent(
    sessionId: string,
    input: { type: 'memory.updated'; data: unknown; runId?: string },
  ): unknown;
}

/** Minimal memory port exposed to tools (memory_search / remember). */
export interface MemoryPort {
  searchMemories(query: string, options?: MemorySearchOptions): MemorySearchResult;
  remember(raw: unknown, options: RememberOptions): Promise<RememberResult>;
}
