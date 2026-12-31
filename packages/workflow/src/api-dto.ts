import { z } from 'zod';
import { IsoDateTimeSchema, KNOWN_THINKING_LEVELS } from '@cra2/protocol';
import { RunStatusSchema, SessionIdSchema, RunIdSchema, FromVersionSchema } from './dto.js';
import type { EventEnvelopeV1 } from './dto.js';
import type { WorkflowSpec, NodeType } from './spec.js';
import type { SessionRecord, SessionResumeState } from './session.js';
import type { RunRecord, WorkLogRecord } from './records.js';
import type { RunStatus, Finding, FixItem } from './state.js';
import type { PlanRecord } from './plans.js';
import type { RoleMemoryEntry, RoleMemoryEvent } from './memory-schema.js';
import type { ApprovalDecisionRecord } from './persistence.js';
import type { VersionManifest } from './staging.js';
import type { EffectiveSettings, H2PermissionMode, LegacyImportResult } from './settings.js';
import type { JsonPatchOperation } from './json-patch.js';

/**
 * M5 protocol DTOs for the local Hono server and React SPA. Request schemas are
 * validated at the boundary; response shapes are plain typed DTOs so server and
 * web share one contract without leaking engine/LangChain types.
 */

// ---------------------------------------------------------------------------
// Auth / health / bootstrap
// ---------------------------------------------------------------------------

export const AuthSessionRequestSchema = z.strictObject({
  token: z.string().min(1).max(512),
});
export type AuthSessionRequest = z.infer<typeof AuthSessionRequestSchema>;

export const AuthSessionResponseSchema = z.strictObject({
  authenticated: z.literal(true),
});
export type AuthSessionResponse = z.infer<typeof AuthSessionResponseSchema>;

export interface HealthDto {
  status: 'ok';
  name: string;
  version: string;
  coreAvailable: boolean;
}

export interface BootstrapDto {
  app: {
    name: string;
    version: string;
    coreAvailable: boolean;
    dataDirLabel: string;
  };
  config: SettingsSnapshotDto;
  workspaces: WorkspaceSummaryDto[];
  sessions: SessionRecord[];
  workflows: WorkflowCatalogSummaryDto[];
  approvals: { pending: number };
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export const ConfigUpdateRequestSchema = z.strictObject({
  modelRef: z.string().min(1).max(200).nullable().optional(),
  thinking: z.string().min(1).max(64).nullable().optional(),
  rounds: z.unknown().optional(),
  permissionMode: z.enum(['ask', 'auto', 'full']).nullable().optional(),
  disableExec: z.boolean().nullable().optional(),
  parallelReview: z.boolean().nullable().optional(),
  severeOnly: z.boolean().nullable().optional(),
  contextTokenBudget: z.number().int().min(1024).max(1_000_000).nullable().optional(),
  memory: z.strictObject({ enabled: z.boolean() }).nullable().optional(),
  compaction: z.strictObject({ threshold: z.number().gt(0).lte(1) }).nullable().optional(),
  command: z.strictObject({ timeoutMs: z.number().int().min(1).max(600_000) }).nullable().optional(),
});
export type ConfigUpdateRequest = z.infer<typeof ConfigUpdateRequestSchema>;

export interface SettingsSnapshotDto {
  settings: EffectiveSettings;
  roundsConfigured: boolean;
  exists: boolean;
  valid: boolean;
  errors: string[];
  defaults: {
    rounds: { default: number; limit: number };
    permissionMode: H2PermissionMode;
    permissionModes: H2PermissionMode[];
    thinkingLevels: string[];
    disableExec: boolean;
  };
}

export const ConfigTestRequestSchema = z.strictObject({
  modelRef: z.string().min(1).max(200).optional(),
});
export type ConfigTestRequest = z.infer<typeof ConfigTestRequestSchema>;

export interface ConfigTestResponseDto {
  ok: boolean;
  modelRef?: string;
  message: string;
}

export type LegacyImportResponseDto = LegacyImportResult;

// ---------------------------------------------------------------------------
// Workspaces
// ---------------------------------------------------------------------------

export const CreateWorkspaceRequestSchema = z.strictObject({
  path: z.string().min(1).max(1000),
  name: z.string().min(1).max(100).optional(),
});
export type CreateWorkspaceRequest = z.infer<typeof CreateWorkspaceRequestSchema>;

export const WorkspaceSummarySchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  path: z.string().min(1),
  createdAt: IsoDateTimeSchema,
});
export type WorkspaceSummaryDto = z.infer<typeof WorkspaceSummarySchema>;

export interface WorkspaceListResponseDto {
  workspaces: WorkspaceSummaryDto[];
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export const CreateSessionRequestSchema = z.strictObject({
  workspaceId: z.string().min(1).max(100).optional(),
  maxIterations: z.number().int().min(0).max(20).optional(),
  roundsMode: z.enum(['up-to', 'exact']).optional(),
  severeOnly: z.boolean().optional(),
  modelRef: z.string().min(1).max(200).optional(),
  disableExec: z.boolean().optional(),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

export const SessionMessageRequestSchema = z.strictObject({
  message: z.string().trim().min(1).max(10_000),
  round: z.number().int().min(0).max(10).optional(),
  roundsMode: z.enum(['up-to', 'exact']).optional(),
  severeOnly: z.boolean().optional(),
});
export type SessionMessageRequest = z.infer<typeof SessionMessageRequestSchema>;

export const SessionMessageResponseSchema = z.strictObject({
  sessionId: SessionIdSchema,
  runId: RunIdSchema,
  roundNo: z.number().int().min(1),
  status: z.literal('running'),
});
export type SessionMessageResponse = z.infer<typeof SessionMessageResponseSchema>;

export interface SessionListResponseDto {
  sessions: SessionRecord[];
}

export interface SessionDetailResponseDto {
  session: SessionRecord;
  resume: SessionResumeState;
  activeRunId?: string;
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

export const CreateRunRequestSchema = z.strictObject({
  workflowId: z.string().min(1).max(100).optional(),
  template: z.string().min(1).max(100).optional(),
  requirement: z.string().max(20_000).optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  specRevision: z.string().min(1).max(100).optional(),
  maxIterations: z.number().int().min(0).max(10).optional(),
  roundsMode: z.enum(['up-to', 'exact']).optional(),
  severeOnly: z.boolean().optional(),
  disableExec: z.boolean().optional(),
  parallelReview: z.boolean().optional(),
  modelRef: z.string().min(1).max(200).optional(),
});
export type CreateRunRequest = z.infer<typeof CreateRunRequestSchema>;

export const RunStartResponseSchema = z.strictObject({
  runId: RunIdSchema,
  status: z.literal('running'),
  kind: z.string().min(1),
  specId: z.string().min(1),
  specHash: z.string().min(1),
  specRevision: z.string().min(1).optional(),
});
export type RunStartResponse = z.infer<typeof RunStartResponseSchema>;

const BUDGET_THINKING_PATTERN = /^budget:(\d+)$/;

const ThinkingSelectorSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(
    (value) => {
      if ((KNOWN_THINKING_LEVELS as readonly string[]).includes(value)) return true;
      const match = BUDGET_THINKING_PATTERN.exec(value);
      if (match === null) return false;
      const amount = Number(match[1]);
      return Number.isSafeInteger(amount) && amount > 0;
    },
    { message: `thinking 必须是已知挡位（${KNOWN_THINKING_LEVELS.join(', ')}）或 budget:<n>` },
  );

export const RunRestartRequestSchema = z.strictObject({
  fromVersion: FromVersionSchema.optional(),
  revisionId: z.string().min(1).max(100).optional(),
  latestRevision: z.boolean().optional(),
  maxIterations: z.number().int().min(0).max(10).optional(),
  roundsMode: z.enum(['up-to', 'exact']).optional(),
  severeOnly: z.boolean().optional(),
  parallelReview: z.boolean().optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  /** CLI parity: --no-exec is explicit and never inherited from the parent run. */
  disableExec: z.boolean().optional(),
  /** CLI --model/--provider override for the new run. */
  modelRef: z.string().min(1).max(200).optional(),
  /** CLI --thinking override applied to the restarted Spec roles/nodes. */
  thinking: ThinkingSelectorSchema.optional(),
  /** CLI --permission-mode override applied to the restarted Spec roles. */
  permissionMode: z.enum(['ask', 'auto', 'full']).optional(),
});
export type RunRestartRequest = z.infer<typeof RunRestartRequestSchema>;

export const RunRestartResponseSchema = z.strictObject({
  runId: RunIdSchema,
  parentRunId: RunIdSchema,
  fromVersion: z.string().optional(),
  status: RunStatusSchema,
});
export type RunRestartResponse = z.infer<typeof RunRestartResponseSchema>;

export interface RunSummaryDto {
  record: RunRecord;
  possiblyInterrupted: boolean;
}

export interface RunListResponseDto {
  runs: RunSummaryDto[];
}

export interface VersionSummaryDto {
  versionName: string;
  versionNo: number | null;
  fingerprint: string;
  createdAt: string;
  manifest: VersionManifest;
}

export type NodeGraphStatus = 'idle' | 'running' | 'completed' | 'failed' | 'retried' | 'abandoned';

export interface GraphNodeDto {
  id: string;
  type: NodeType;
  role?: string;
  label: string;
  entry: boolean;
  status: NodeGraphStatus;
  executions: number;
  attempts: number;
  lastOutcome?: string;
  lastDurationMs?: number;
  context?: {
    contextKey: string;
    executionKey: string;
    attemptKey: string;
    attempt: number;
  };
}

export interface GraphEdgeDto {
  from: string;
  to: string;
  when?: string;
  label?: string;
}

export interface RunGraphDto {
  nodes: GraphNodeDto[];
  edges: GraphEdgeDto[];
  mermaid: string;
}

export interface ApprovalDto {
  id: string;
  source: 'approval' | 'deletion';
  runId: string;
  nodeId: string;
  kind: string;
  status: string;
  payload: unknown;
  prompt?: string;
  path?: string;
  sha256?: string;
  size?: number;
  reason?: string;
  findingId?: string;
  decision?: ApprovalDecisionRecord;
  consumedAt?: string;
  appliedAt?: string;
  appliedVersion?: string;
  createdAt: string;
}

export interface RunDetailDto {
  record: RunRecord;
  possiblyInterrupted: boolean;
  state: Record<string, unknown>;
  spec: WorkflowSpec;
  specHash: string;
  specRevision?: string;
  graph: RunGraphDto;
  versions: VersionSummaryDto[];
  workLogs: WorkLogRecord[];
  approvals: ApprovalDto[];
  deletionApprovals: ApprovalDto[];
  plans: PlanRecord[];
  children: RunRecord[];
  findings: Finding[];
  fixes: FixItem[];
  reportAvailable: boolean;
  eventsCount: number;
  specSnapshotWarning?: string;
}

export interface RunEventsResponseDto {
  events: EventEnvelopeV1[];
  lastSeq: number;
  /** True when more events exist after `lastSeq` (bounded pagination). */
  hasMore?: boolean;
  /** Effective page size used for this response. */
  limit?: number;
}

export interface RunSpecResponseDto {
  runId: string;
  specId: string;
  specRevision?: string;
  specHash: string;
  spec: WorkflowSpec;
  mermaid: string;
  source: 'snapshot';
  /** Present when the persisted snapshot could not be validated and was degraded. */
  specSnapshotWarning?: string;
}

export interface RunDiffFileDto {
  path: string;
  status: 'added' | 'removed' | 'changed' | 'unchanged';
  oldSha256?: string;
  newSha256?: string;
  lines: string[];
}

export interface RunDiffResponseDto {
  runId: string;
  from: string;
  to: string;
  files: RunDiffFileDto[];
}

export interface RunReportResponseDto {
  runId: string;
  format: 'md' | 'json';
  generatedAt: string;
  content: string;
}

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

export interface ApprovalsListResponseDto {
  approvals: ApprovalDto[];
}

// ---------------------------------------------------------------------------
// Workflows / Spec patches
// ---------------------------------------------------------------------------

export interface WorkflowCatalogSummaryDto {
  id: string;
  name: string;
  description?: string;
  tags: string[];
  source: 'builtin' | 'custom';
  specHash: string;
  latestRevisionId?: string;
  revisionCount: number;
  pendingPatches: number;
}

/** Invalid custom workflow file under `<appHome>/workflows` (file name only, no host paths). */
export interface WorkflowFileIssueDto {
  file: string;
  errors: string[];
}

export interface WorkflowListResponseDto {
  workflows: WorkflowCatalogSummaryDto[];
  /** Invalid workflow files discovered during the latest scan (visible to Web/CLI). */
  errors?: WorkflowFileIssueDto[];
}

export const WorkflowValidateRequestSchema = z
  .strictObject({
    /** Raw JSON or YAML workflow document text. */
    content: z.string().min(1).max(500_000).optional(),
    /** Parsed workflow document object. */
    spec: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((value) => (value.content !== undefined) !== (value.spec !== undefined), {
    message: '必须且只能提供 content 或 spec 之一',
  });
export type WorkflowValidateRequest = z.infer<typeof WorkflowValidateRequestSchema>;

export interface WorkflowValidateResponseDto {
  valid: boolean;
  errors: string[];
  specId?: string;
  specHash?: string;
  mermaid?: string;
}

export interface SpecRevisionDto {
  id: string;
  workflowId: string;
  parentRevisionId?: string;
  spec?: WorkflowSpec;
  specHash: string;
  patch?: JsonPatchOperation[];
  diff?: string;
  actor: string;
  rationale: string;
  status: 'proposed' | 'approved' | 'rejected';
  createdAt: string;
  decidedAt?: string;
  decidedBy?: string;
  reason?: string;
}

export interface WorkflowDetailResponseDto {
  workflowId: string;
  name: string;
  description?: string;
  source: 'builtin' | 'custom';
  spec: WorkflowSpec;
  specHash: string;
  mermaid: string;
  validation: { valid: boolean; errors: string[] };
  latestApprovedRevisionId?: string;
  revisions: SpecRevisionDto[];
}

export const SpecPatchProposeRequestSchema = z.strictObject({
  baseRevisionId: z.string().min(1).max(100).optional(),
  patch: z.array(z.unknown()).min(1).max(100),
  rationale: z.string().trim().min(1).max(2000),
  actor: z.string().trim().min(1).max(64).optional(),
});
export type SpecPatchProposeRequest = z.infer<typeof SpecPatchProposeRequestSchema>;

export interface SpecPatchProposeResponseDto {
  ok: boolean;
  status: 'proposed' | 'approved' | 'rejected';
  revisionId: string;
  revision?: SpecRevisionDto;
  diff?: string;
  diffText?: string;
  errors?: string[];
  reason?: string;
}

export const SpecPatchDecisionRequestSchema = z.strictObject({
  reason: z.string().trim().min(1).max(2000).optional(),
});
export type SpecPatchDecisionRequest = z.infer<typeof SpecPatchDecisionRequestSchema>;

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

export interface RoleMemoryRoleSummaryDto {
  role: string;
  entries: number;
  activeEntries: number;
  hasMarkdown: boolean;
  eventCount: number;
}

export interface RoleMemoryListResponseDto {
  roles: RoleMemoryRoleSummaryDto[];
}

export interface RoleMemoryCompactionDto {
  batchId: string;
  role: string;
  scope: 'session' | 'project';
  scopeId: string;
  reason?: string;
  createdAt?: string;
  rolledBackAt?: string;
}

export interface RoleMemoryDetailResponseDto {
  role: string;
  entries: RoleMemoryEntry[];
  events: RoleMemoryEvent[];
  markdown?: string;
  compactions: RoleMemoryCompactionDto[];
}

export const MemoryCorrectRequestSchema = z.strictObject({
  scope: z.enum(['session', 'project']),
  sessionId: z.string().min(1).max(200).optional(),
  projectId: z.string().min(1).max(200).optional(),
  content: z.string().min(1).max(1000).optional(),
  key: z.string().min(1).max(200).optional(),
  kind: z.enum(['semantic', 'episodic', 'procedural']).optional(),
  importance: z.number().min(0).max(1).optional(),
  validUntil: z.string().max(64).optional(),
  reason: z.string().min(1).max(500).optional(),
});
export type MemoryCorrectRequest = z.infer<typeof MemoryCorrectRequestSchema>;

export const MemoryCompactRequestSchema = z.strictObject({
  scope: z.enum(['session', 'project']),
  sessionId: z.string().min(1).max(200).optional(),
  projectId: z.string().min(1).max(200).optional(),
  reason: z.string().min(1).max(500).optional(),
});
export type MemoryCompactRequest = z.infer<typeof MemoryCompactRequestSchema>;

export const MemoryRollbackRequestSchema = z.strictObject({
  batchId: z.string().min(1).max(80),
  reason: z.string().min(1).max(500).optional(),
});
export type MemoryRollbackRequest = z.infer<typeof MemoryRollbackRequestSchema>;

// ---------------------------------------------------------------------------
// Reviews / usage summaries
// ---------------------------------------------------------------------------

export interface ReviewSummaryDto {
  runId: string;
  sessionId?: string;
  specId: string;
  status: RunStatus;
  startedAt: string;
  findings: Finding[];
  blockingCount?: number;
  severeOnly?: boolean;
  fixes: FixItem[];
  versions: string[];
}

export interface ReviewsResponseDto {
  reviews: ReviewSummaryDto[];
  total?: number;
  limit?: number;
  offset?: number;
}

export interface UsageRunSummaryDto {
  runId: string;
  sessionId?: string;
  specId: string;
  status: RunStatus;
  startedAt: string;
  finishedAt?: string;
  usage?: RunRecord['usage'];
  cache?: RunRecord['cache'];
  budget?: RunRecord['budget'];
}

export interface UsageResponseDto {
  totals: {
    runs: number;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
  };
  runs: UsageRunSummaryDto[];
}

// ---------------------------------------------------------------------------
// SSE helpers
// ---------------------------------------------------------------------------

export const EventListQuerySchema = z.strictObject({
  after: z.string().regex(/^\d+$/, 'after 必须是非负整数').optional(),
});
