import type {
  CachePrefixChangeReason,
  CallUsage,
  ContextSnapshotDto,
  DurableEventType,
  MemoryScope,
  MemoryStatus,
  MessageKind,
  MessageRole,
  PermissionMode,
  PlanItem,
  RunError,
  RunKind,
  RunStatus,
  SessionStatus,
  ToolCall,
  TurnStatus,
  UsageSummary,
} from '@cra2/protocol';

/** Session row including stored context continuity state (Design §11.1 / §8.1). */
export interface SessionRecord {
  id: string;
  workspaceId?: string;
  title: string;
  modelRef: string;
  permissionMode: PermissionMode;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  /** Canonical static prefix fingerprint (system prompt + canonical tool definitions). */
  staticPrefixFingerprint?: string;
  contextEpoch: number;
  /**
   * Explicit per-session context budget override (wins over the model's
   * `context_window` metadata; normally unset — budgets resolve dynamically).
   */
  maxContextTokens?: number;
  /** Fixed system prompt stored so context can be rebuilt from stored bytes only. */
  systemPrompt?: string;
  /** Canonical tool definitions used by normal calls (JSON string). */
  toolsCanonicalJson?: string;
  lastRequestStaticPrefixFingerprint?: string;
  lastRequestPrefixFingerprint?: string;
  /** JSON array of logical message ids of the previous request (prefix continuity check). */
  lastRequestHistoryJson?: string;
  lastRequestEpoch?: number;
  /** When the archived session's automatic memory extraction completed. */
  memoryExtractedAt?: string;
}

export interface MessageRecord {
  id: string;
  sessionId: string;
  seq: number;
  role: MessageRole;
  kind: MessageKind;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  internal: boolean;
  turnId?: string;
  epoch: number;
  coversSeqStart?: number;
  coversSeqEnd?: number;
  createdAt: string;
}

export interface TurnRecord {
  id: string;
  sessionId: string;
  runId?: string;
  userMessageId?: string;
  clientMessageId?: string;
  status: TurnStatus;
  createdAt: string;
  finishedAt?: string;
}

export interface RunRecord {
  id: string;
  sessionId: string;
  kind: RunKind;
  status: RunStatus;
  model: string;
  startedAt: string;
  finishedAt?: string;
  usageSummary?: UsageSummary;
  error?: RunError;
  permissionMode: PermissionMode;
}

export interface EventRecord<T = unknown> {
  id: string;
  seq: number;
  ts: string;
  sessionId: string;
  runId?: string;
  type: DurableEventType;
  data: T;
}

export interface CallUsageRecord {
  id: string;
  sessionId: string;
  runId?: string;
  callIndex: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  cacheHitRate?: number;
  staticPrefixFingerprint?: string;
  requestPrefixFingerprint?: string;
  contextEpoch?: number;
  durationMs?: number;
  finishReason?: string;
  toolCallCount?: number;
  createdAt: string;
}

export type ContextSnapshotRecord = ContextSnapshotDto;

export interface CreateSessionInput {
  id?: string;
  workspaceId?: string;
  title?: string;
  modelRef: string;
  permissionMode?: PermissionMode;
  status?: SessionStatus;
  contextEpoch?: number;
}

export interface SessionPatch {
  workspaceId?: string | null;
  title?: string;
  modelRef?: string;
  permissionMode?: PermissionMode;
  status?: SessionStatus;
  archived?: boolean;
  maxContextTokens?: number | null;
  memoryExtractedAt?: string | null;
}

export interface SessionContextStatePatch {
  staticPrefixFingerprint?: string | null;
  contextEpoch?: number;
  systemPrompt?: string | null;
  toolsCanonicalJson?: string | null;
  lastRequestStaticPrefixFingerprint?: string | null;
  lastRequestPrefixFingerprint?: string | null;
  lastRequestHistoryJson?: string | null;
  lastRequestEpoch?: number | null;
}

export interface AppendMessageInput {
  id?: string;
  sessionId: string;
  role?: MessageRole;
  kind: MessageKind;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  internal?: boolean;
  turnId?: string;
  epoch?: number;
  coversSeqStart?: number;
  coversSeqEnd?: number;
}

export interface AppendEventInput {
  type: DurableEventType;
  data: unknown;
  runId?: string;
}

export interface RecordCallUsageInput {
  sessionId: string;
  runId?: string;
  callIndex?: number;
  model: string;
  usage: CallUsage;
  staticPrefixFingerprint?: string;
  requestPrefixFingerprint?: string;
  contextEpoch?: number;
  durationMs?: number;
  finishReason?: string;
  toolCallCount?: number;
}

export interface CreateContextSnapshotInput {
  sessionId: string;
  epoch: number;
  summaryMessageId?: string;
  retainedFromSeq?: number;
  coversSeqStart: number;
  coversSeqEnd: number;
  tokensBefore: number;
  tokensAfter: number;
  summaryTokens: number;
}

/** High-level session service DTOs. */
export interface UndoResult {
  turn: TurnRecord;
  restoredFileChanges: Array<{ path: string; action: 'restored' | 'deleted' | 'failed'; reason?: string }>;
  prefixChanged: boolean;
  epoch: number;
}

export interface ModelSwitchResult {
  session: SessionRecord;
  from: string;
  to: string;
  reEvaluatedBudget: boolean;
  needsCompaction: boolean;
  event?: EventRecord;
}

export interface PermissionModeSwitchResult {
  session: SessionRecord;
  from: PermissionMode;
  to: PermissionMode;
}

export interface SessionExportFinding {
  file?: string;
  severity?: string;
  location?: string;
  issue?: string;
  suggestion?: string;
  uncertain?: boolean;
  reviewId?: string;
  runId?: string;
}

export interface SessionExportData {
  version: 1;
  exportedAt: string;
  session: SessionRecord;
  turns: TurnRecord[];
  messages: MessageRecord[];
  events: EventRecord[];
  runs: RunRecord[];
  usage: UsageSummary;
  findings: SessionExportFinding[];
  toolSummary: Array<{ toolCallId: string; tool: string; ok: boolean; durationMs: number }>;
  contextSnapshots: ContextSnapshotRecord[];
}

export interface SessionRecoveryReport {
  interruptedRuns: Array<{ runId: string; sessionId: string }>;
  cancelledApprovals: number;
  expiredApprovals: number;
}

export interface CompactionResult {
  sessionId: string;
  epoch: number;
  summaryMessage: MessageRecord;
  snapshot: ContextSnapshotRecord;
  coversSeq: { from: number; to: number };
  retainedFromSeq?: number;
  tokensBefore: number;
  tokensAfter: number;
  summaryTokens: number;
  usedFallbackSummary: boolean;
  previousRequestPrefixFingerprint?: string;
  prefixChangeReason?: CachePrefixChangeReason;
}

export interface MemoryHitSummary {
  id: string;
  scope: MemoryScope;
  status: MemoryStatus;
  key: string;
  quarantined: boolean;
}

export type { PlanItem };
