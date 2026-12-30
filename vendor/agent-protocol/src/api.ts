import { z } from 'zod';
import { IsoDateTimeSchema } from './common.js';
import {
  ConfigSnapshotSchema,
  ProviderPresetSchema,
} from './config.js';
import { DurableEventEnvelopeSchema } from './events.js';
import {
  MemoryCandidateSchema,
  MemoryEntrySchema,
  MemoryEventSchema,
  MemoryInjectionSchema,
  MemorySearchModeSchema,
  MemoryStatusSchema,
} from './memory.js';
import { PersistedMessageSchema } from './messages.js';
import {
  ApprovalScopeSchema,
  ApprovalSchema,
  PermissionModeSchema,
} from './permissions.js';
import { ReviewRecordSchema } from './review.js';
import {
  CallUsageRecordSchema,
  ContextSnapshotSchema,
  RunSchema,
  SessionSchema,
  TurnSchema,
} from './session.js';
import { UsageSummarySchema } from './usage.js';

/** Uniform error envelope (Design §12.2): `{ error: { code, message, details? } }`. */
export const ApiErrorBodySchema = z.strictObject({
  code: z.string().min(1),
  message: z.string().min(1),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>;

export const ErrorEnvelopeSchema = z.strictObject({
  error: ApiErrorBodySchema,
});
export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;

export const HealthResponseSchema = z.strictObject({
  ok: z.literal(true),
  name: z.string().min(1),
  version: z.string().min(1).optional(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const AuthSessionRequestSchema = z.strictObject({
  token: z.string().min(1),
});
export type AuthSessionRequest = z.infer<typeof AuthSessionRequestSchema>;

export const AuthSessionResponseSchema = z.strictObject({
  authenticated: z.literal(true),
});
export type AuthSessionResponse = z.infer<typeof AuthSessionResponseSchema>;

export const WorkspaceSchema = z.strictObject({
  id: z.string().min(1),
  path: z.string().min(1),
  pathReal: z.string().min(1),
  name: z.string().min(1),
  createdAt: IsoDateTimeSchema,
});
export type WorkspaceDto = z.infer<typeof WorkspaceSchema>;

export const WorkspaceCreateRequestSchema = z.strictObject({
  path: z.string().trim().min(1),
  name: z.string().trim().min(1).max(120).optional(),
});
export type WorkspaceCreateRequest = z.infer<typeof WorkspaceCreateRequestSchema>;

export const WorkspaceResponseSchema = z.strictObject({
  workspace: WorkspaceSchema,
});
export const WorkspaceListResponseSchema = z.strictObject({
  workspaces: z.array(WorkspaceSchema),
});

export const EnvironmentSnapshotSchema = z.strictObject({
  platform: z.string().min(1),
  os: z.string().min(1),
  node: z.string().min(1),
  shell: z.string().min(1).optional(),
  cwd: z.string().min(1),
});
export type EnvironmentSnapshot = z.infer<typeof EnvironmentSnapshotSchema>;

export const BootstrapResponseSchema = z.strictObject({
  needsOnboarding: z.boolean(),
  config: ConfigSnapshotSchema,
  presets: z.array(ProviderPresetSchema),
  workspaces: z.array(WorkspaceSchema),
  sessions: z.array(SessionSchema),
  defaultPermissionMode: PermissionModeSchema,
  memoryEnabled: z.boolean(),
  environment: EnvironmentSnapshotSchema,
});
export type BootstrapResponse = z.infer<typeof BootstrapResponseSchema>;

export const OnboardingResponseSchema = z.strictObject({
  config: ConfigSnapshotSchema,
  envVar: z.string().min(1).optional(),
  envPersisted: z.boolean().optional(),
});
export type OnboardingResponse = z.infer<typeof OnboardingResponseSchema>;

export const ConfigTestRequestSchema = z.strictObject({
  modelRef: z.string().trim().min(1).optional(),
  provider: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  thinking: z.string().trim().min(1).optional(),
});
export type ConfigTestRequest = z.infer<typeof ConfigTestRequestSchema>;

/** Query a saved provider's OpenAI-compatible `/models` directory. */
export const ProviderModelsRequestSchema = z
  .strictObject({
    provider: z
      .string()
      .trim()
      .min(1)
      .refine((name) => !name.includes('/'), { message: 'provider name must not contain "/"' })
      .optional(),
    modelRef: z
      .string()
      .trim()
      .min(1)
      .refine(
        (value) => {
          const slash = value.indexOf('/');
          return slash > 0 && slash < value.length - 1;
        },
        { message: 'modelRef must use the "Provider/model" format' },
      )
      .optional(),
  })
  .refine(
    (request) =>
      (request.provider !== undefined) !== (request.modelRef !== undefined),
    { message: 'provider 与 modelRef 必须且只能提供其中一个' },
  );
export type ProviderModelsRequest = z.infer<typeof ProviderModelsRequestSchema>;

export const ProviderModelsResponseSchema = z.strictObject({
  provider: z.string().min(1),
  models: z.array(z.string().min(1)),
});
export type ProviderModelsResponse = z.infer<typeof ProviderModelsResponseSchema>;

/** Store a provider API key in an environment variable (registered in env-vars.json). */
export const EnvKeyWriteRequestSchema = z.strictObject({
  provider: z
    .string()
    .trim()
    .min(1)
    .refine((name) => !name.includes('/'), { message: 'provider name must not contain "/"' }),
  api_key: z.string().trim().min(1),
});
export type EnvKeyWriteRequest = z.infer<typeof EnvKeyWriteRequestSchema>;

export const EnvKeyWriteResponseSchema = z.strictObject({
  envVar: z.string().min(1),
  setAt: IsoDateTimeSchema,
  config: ConfigSnapshotSchema,
});
export type EnvKeyWriteResponse = z.infer<typeof EnvKeyWriteResponseSchema>;

export const ProbeResultSchema = z.strictObject({
  status: z.enum(['ok', 'auth', 'timeout', 'error']),
  detail: z.string(),
  model: z.string().min(1),
  modelRef: z.string().min(1),
});
export type ProbeResultDto = z.infer<typeof ProbeResultSchema>;

export const SessionCreateRequestSchema = z.strictObject({
  workspaceId: z.string().min(1),
  title: z.string().trim().min(1).max(200).optional(),
  modelRef: z.string().trim().min(1).optional(),
  permissionMode: PermissionModeSchema.optional(),
});
export type SessionCreateRequest = z.infer<typeof SessionCreateRequestSchema>;

export const SessionPatchRequestSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    modelRef: z.string().trim().min(1).optional(),
    permissionMode: PermissionModeSchema.optional(),
    archived: z.boolean().optional(),
  })
  .refine(
    (patch) =>
      patch.title !== undefined ||
      patch.modelRef !== undefined ||
      patch.permissionMode !== undefined ||
      patch.archived !== undefined,
    { message: '至少提供一个要更新的字段' },
  );
export type SessionPatchRequest = z.infer<typeof SessionPatchRequestSchema>;

export const SessionResponseSchema = z.strictObject({
  session: SessionSchema,
});
export const SessionListResponseSchema = z.strictObject({
  sessions: z.array(SessionSchema),
});
export const SessionPatchResponseSchema = z.strictObject({
  session: SessionSchema,
  needsCompaction: z.boolean().optional(),
});
export const SessionDeleteResponseSchema = z.strictObject({
  deleted: z.boolean(),
});

export const SessionChangeSchema = z.strictObject({
  snapshotId: z.string().min(1),
  path: z.string().min(1),
  turnId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  kind: z.enum(['create', 'update', 'delete']),
  existsNow: z.boolean(),
  diff: z.string(),
  addedLines: z.number().int().nonnegative(),
  removedLines: z.number().int().nonnegative(),
  credentialMasked: z.boolean().optional(),
});
export type SessionChange = z.infer<typeof SessionChangeSchema>;

export const SessionDetailResponseSchema = z.strictObject({
  session: SessionSchema,
  workspace: WorkspaceSchema.optional(),
  messages: z.array(PersistedMessageSchema),
  turns: z.array(TurnSchema),
  runs: z.array(RunSchema),
  usage: UsageSummarySchema,
  callUsage: z.array(CallUsageRecordSchema),
  snapshots: z.array(ContextSnapshotSchema),
  pendingApprovals: z.array(ApprovalSchema),
  reviews: z.array(ReviewRecordSchema),
  changes: z.array(SessionChangeSchema),
  maxContextTokens: z.number().int().positive(),
});
export type SessionDetailResponse = z.infer<typeof SessionDetailResponseSchema>;

export const SendMessageRequestSchema = z.strictObject({
  text: z.string().min(1),
  clientMessageId: z.string().min(1).max(200).optional(),
});
export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>;

export const SendMessageResponseSchema = z.strictObject({
  runId: z.string().min(1),
  turnId: z.string().min(1),
  userMessageSeq: z.number().int().nonnegative(),
  duplicate: z.boolean().optional(),
});
export type SendMessageResponse = z.infer<typeof SendMessageResponseSchema>;

export const CancelRunRequestSchema = z.strictObject({
  reason: z.string().trim().min(1).max(500).optional(),
});
export const CancelRunResponseSchema = z.strictObject({
  cancelled: z.boolean(),
});

export const UndoRequestSchema = z.strictObject({
  restoreFiles: z.boolean().optional(),
});
export const UndoResponseSchema = z
  .strictObject({
    undone: z.boolean(),
    turn: TurnSchema.optional(),
    restoredFileChanges: z
      .array(
        z.strictObject({
          path: z.string().min(1),
          action: z.enum(['restored', 'deleted', 'failed', 'skipped']),
          reason: z.string().min(1).optional(),
        }),
      )
      .optional(),
    prefixChanged: z.boolean().optional(),
    epoch: z.number().int().nonnegative().optional(),
  });
export type UndoResponse = z.infer<typeof UndoResponseSchema>;

export const EventsResponseSchema = z.strictObject({
  events: z.array(DurableEventEnvelopeSchema),
  latestSeq: z.number().int().nonnegative(),
});
export type EventsResponse = z.infer<typeof EventsResponseSchema>;

export const ApprovalListResponseSchema = z.strictObject({
  approvals: z.array(ApprovalSchema),
});
export const ApprovalDecisionRequestSchema = z.strictObject({
  allow: z.boolean(),
  scope: ApprovalScopeSchema,
  reason: z.string().trim().min(1).max(1000).optional(),
});
export type ApprovalDecisionRequest = z.infer<typeof ApprovalDecisionRequestSchema>;
export const ApprovalDecisionResponseSchema = z.strictObject({
  approval: ApprovalSchema,
});

export const FileTreeResponseSchema = z.strictObject({
  workspaceId: z.string().min(1),
  path: z.string().min(1),
  depth: z.number().int().min(1).max(3),
  tree: z.string(),
  truncated: z.boolean(),
});
export type FileTreeResponse = z.infer<typeof FileTreeResponseSchema>;

export const FileContentResponseSchema = z.strictObject({
  workspaceId: z.string().min(1),
  path: z.string().min(1),
  content: z.string(),
  truncated: z.boolean(),
  encoding: z.string().optional(),
  totalLines: z.number().int().nonnegative().optional(),
  startLine: z.number().int().nonnegative().optional(),
  endLine: z.number().int().nonnegative().optional(),
  nextOffset: z.number().int().min(1).optional(),
});
export type FileContentResponse = z.infer<typeof FileContentResponseSchema>;

/** Upper bound for tool-output artifacts served by the session artifact endpoint. */
export const TOOL_ARTIFACT_MAX_BYTES = 2 * 1024 * 1024;
/** Matches the 120-character segment cap in core's `safeFileSegment` (`core/src/util/fs.ts`). */
export const TOOL_ARTIFACT_ID_MAX_LENGTH = 120;
const TOOL_ARTIFACT_ID_PATTERN = /^[A-Za-z0-9-](?:[A-Za-z0-9_-]*[A-Za-z0-9-])?$/;

/**
 * Safe artifact path segment: no separators, whitespace, dots, dot segments
 * or leading/trailing underscores. Only ids that land on disk under the exact
 * same name (letters/digits/`_`/`-`, no leading/trailing `_`, ≤ 120 chars) can
 * be read back; the writer stores invalid ids under a non-addressable
 * `_`-prefixed segment so they can never collide with a valid id.
 */
export const ToolArtifactIdSchema = z
  .string()
  .min(1)
  .max(TOOL_ARTIFACT_ID_MAX_LENGTH)
  .refine((value) => TOOL_ARTIFACT_ID_PATTERN.test(value), {
    message: '仅允许字母、数字、下划线与连字符（1–120 字符，且不含首尾下划线）',
  });
export type ToolArtifactId = z.infer<typeof ToolArtifactIdSchema>;

export const ToolArtifactParamsSchema = z.strictObject({
  sessionId: ToolArtifactIdSchema,
  toolCallId: ToolArtifactIdSchema,
});
export type ToolArtifactParams = z.infer<typeof ToolArtifactParamsSchema>;

/** Full tool-output artifact text (never carries a server filesystem path). */
export const ToolArtifactResponseSchema = z.strictObject({
  sessionId: ToolArtifactIdSchema,
  toolCallId: ToolArtifactIdSchema,
  content: z.string(),
  byteLength: z.number().int().nonnegative().max(TOOL_ARTIFACT_MAX_BYTES),
});
export type ToolArtifactResponse = z.infer<typeof ToolArtifactResponseSchema>;

export const ReviewCreateRequestSchema = z
  .strictObject({
    workspaceId: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
    paths: z.array(z.string().min(1)).min(1).optional(),
    stdin: z.string().optional(),
    format: z.enum(['markdown', 'json']).optional(),
    perFile: z.boolean().optional(),
    allowExec: z.boolean().optional(),
    permissionMode: PermissionModeSchema.optional(),
    modelRef: z.string().min(1).optional(),
    maxRounds: z.number().int().min(1).max(50).optional(),
  })
  .refine((request) => request.paths === undefined || request.stdin === undefined, {
    message: 'paths 与 stdin 不能同时提供',
  });
export type ReviewCreateRequest = z.infer<typeof ReviewCreateRequestSchema>;

export const ReviewCreateResponseSchema = z.strictObject({
  review: ReviewRecordSchema,
  exitCode: z.union([z.literal(0), z.literal(1)]),
  usage: UsageSummarySchema,
  markdown: z.string(),
  json: z.string(),
});
export type ReviewCreateResponse = z.infer<typeof ReviewCreateResponseSchema>;

export const ReviewListResponseSchema = z.strictObject({
  reviews: z.array(ReviewRecordSchema),
});
export const ReviewResponseSchema = z.strictObject({
  review: ReviewRecordSchema,
});

export const MemoryCreateRequestSchema = MemoryCandidateSchema.extend({
  projectId: z.string().min(1).optional(),
});
export type MemoryCreateRequest = z.infer<typeof MemoryCreateRequestSchema>;

export const MemoryCreateResponseSchema = z.strictObject({
  memory: MemoryEntrySchema,
  action: z.enum(['created', 'superseded', 'deduped', 'quarantined']),
  mirrorStale: z.boolean(),
});
export const MemoryListResponseSchema = z.strictObject({
  memories: z.array(MemoryEntrySchema),
});
export const MemoryDetailResponseSchema = z.strictObject({
  memory: MemoryEntrySchema,
  events: z.array(MemoryEventSchema),
});
export const MemoryPatchRequestSchema = z
  .strictObject({
    content: z.string().min(1).max(1000).optional(),
    importance: z.number().min(0).max(1).optional(),
    quarantined: z.boolean().optional(),
    status: MemoryStatusSchema.optional(),
    key: z.string().min(1).optional(),
    validUntil: z.string().min(1).nullable().optional(),
  })
  .refine(
    (patch) =>
      patch.content !== undefined ||
      patch.importance !== undefined ||
      patch.quarantined !== undefined ||
      patch.status !== undefined ||
      patch.key !== undefined ||
      patch.validUntil !== undefined,
    { message: '至少提供一个要更新的字段' },
  );
export type MemoryPatchRequest = z.infer<typeof MemoryPatchRequestSchema>;

export const MemoryUpdateResponseSchema = z.strictObject({
  memory: MemoryEntrySchema,
  mirrorStale: z.boolean(),
});
export const MemoryDeleteResponseSchema = z.strictObject({
  memory: MemoryEntrySchema,
  mirrorStale: z.boolean(),
});
export const MemorySearchResponseSchema = z.strictObject({
  entries: z.array(MemoryEntrySchema),
  injections: z.array(MemoryInjectionSchema),
  mode: MemorySearchModeSchema,
  truncated: z.boolean(),
  omitted: z.number().int().nonnegative(),
  tokensUsed: z.number().int().nonnegative(),
  content: z.string(),
});
export type MemorySearchResponse = z.infer<typeof MemorySearchResponseSchema>;

export const UsageSessionSummarySchema = z.strictObject({
  sessionId: z.string().min(1),
  title: z.string(),
  summary: UsageSummarySchema,
});
export const UsageResponseSchema = z.strictObject({
  summary: UsageSummarySchema,
  sessions: z.array(UsageSessionSummarySchema),
  sessionId: z.string().min(1).optional(),
  calls: z.array(CallUsageRecordSchema).optional(),
});
export type UsageResponse = z.infer<typeof UsageResponseSchema>;

export const ImportLegacyResponseSchema = z.strictObject({
  imported: z.boolean(),
  reason: z.string().optional(),
  providers: z.number().int().nonnegative(),
  defaultModel: z.string().optional(),
});
