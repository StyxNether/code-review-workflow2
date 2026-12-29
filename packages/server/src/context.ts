import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  ApprovalService,
  CoreUnavailableError,
  DEFAULT_EFFECTIVE_SETTINGS,
  DeletionApprovalService,
  RoleMemoryService,
  RunLockService,
  isRunLockOwnerDead,
  RunRecordSchema,
  SessionService,
  SettingsStore,
  SpecPatchError,
  SpecPatchService,
  VersionStore,
  closeSqliteOwner,
  computeSpecHash,
  continueWorkflow,
  createCoreRuntimePort,
  createEventEnvelope,
  exportWorkflowMermaid,
  generateRunId,
  getBuiltinTemplate,
  getLatestApprovedSpecRevision,
  getSqliteOwner,
  isTerminalStatus,
  isValidRunId,
  listBuiltinTemplateIds,
  listIndexedWorkLogs,
  listPlanRecords,
  listRunEventsForRun,
  migrateSqliteSchema,
  parseWorkflowDocument,
  parseWorkflowSpec,
  parseWorkLogRecord,
  readIndexedRunRecord,
  readJsonFileSafe,
  readStateSnapshotSafe,
  reconcileRunsOnStartup,
  registerSpecRevision,
  restartFromVersion,
  resumeWorkflow,
  runWorkflow,
  subscribeRunEvents,
  validateWorkflowSpec,
  WorkflowSpecSchema,
  writeJsonAtomic,
  type ApprovalDto,
  type ApprovalRow,
  type ContinueWorkflowResult,
  type CoreRuntimePort,
  type DeletionApprovalRow,
  type EventEnvelopeV1,
  type Finding,
  type FixItem,
  type GraphEdgeDto,
  type GraphNodeDto,
  type NodeGraphStatus,
  type NodeType,
  type PersistedRunEvent,
  type PlanRecord,
  type RestartFromVersionResult,
  type RunDetailDto,
  type RunRecord,
  type RunRestartRequest as RunRestartRequestDto,
  type RunSpecResponseDto,
  type RunSummaryDto,
  type RunWorkflowResult,
  type SeedFileVersion,
  type SeededVersionSpec,
  type SessionRoundResult,
  type SettingsSnapshotDto,
  type SqliteConnectionOwner,
  type UserApprovalDecision,
  type UserApprovalProvider,
  type UserApprovalRequest,
  type VersionSummaryDto,
  type WorkLogRecord,
  type WorkflowFileIssueDto,
  type WorkflowSpec,
} from '@crw2/workflow';
import { ApiError, sanitizeText } from './errors.js';
import type { ServerLogger, ServerOptions } from './types.js';
import { RunEventBroker } from './sse.js';

const DEFAULT_LOGGER: ServerLogger = {
  info: () => undefined,
  error: () => undefined,
};

const STALE_RUNNING_MS = 30 * 60 * 1000;
const WORKSPACE_ID_PATTERN = /^ws_[a-f0-9]{8}$/;

const WorkspaceRecordSchema = z.strictObject({
  id: z.string().regex(WORKSPACE_ID_PATTERN),
  name: z.string().min(1).max(100),
  path: z.string().min(1),
  createdAt: z.string().min(1),
});
export interface WorkspaceRecordDto {
  id: string;
  name: string;
  path: string;
  createdAt: string;
}

export interface WorkflowEntry {
  readonly id: string;
  readonly spec: WorkflowSpec;
  readonly source: 'builtin' | 'custom';
  readonly specHash: string;
}

export interface EffectiveWorkflowSpec {
  readonly spec: WorkflowSpec;
  readonly specHash: string;
  readonly revisionId?: string;
  readonly source: 'builtin' | 'custom';
}

export interface ApprovalDecisionOutcome {
  readonly approvalId: string;
  readonly decision: 'approve' | 'deny';
  readonly status: 'approved' | 'denied';
  readonly consumed: boolean;
  readonly decidedAt?: string;
  readonly alreadyDecided: boolean;
  readonly resumeStarted: boolean;
  readonly approval: ApprovalDto;
}

export interface CancelRunOutcome {
  readonly runId: string;
  readonly status: RunRecord['status'];
  readonly alreadyTerminal: boolean;
}

interface ActiveTask {
  readonly runId: string;
  readonly sessionId?: string;
  readonly kind: 'run' | 'continue' | 'resume' | 'restart' | 'session_round';
  readonly controller: AbortController;
  readonly promise: Promise<unknown>;
}

interface ApprovalWaiter {
  readonly resolve: (decision: UserApprovalDecision) => void;
  readonly runId: string;
}

interface SpecPatchWaiter {
  readonly resolve: (answer: { decision: 'approve' | 'deny'; reason?: string; actor?: string }) => void;
  readonly runId: string;
}

export interface StartRunParams {
  readonly spec: WorkflowSpec;
  readonly specRevision?: string;
  readonly input: Record<string, unknown>;
  readonly kind?: string;
  readonly sessionId?: string;
  readonly parentRunId?: string;
  readonly modelRef?: string;
  readonly disableExec?: boolean;
  readonly projectId?: string;
  readonly seedVersions?: readonly SeededVersionSpec[];
  readonly seedFiles?: readonly SeedFileVersion[];
}

export interface StartedRun {
  readonly runId: string;
  readonly promise: Promise<RunWorkflowResult>;
}

export interface StartedSessionRound {
  readonly runId: string;
  readonly roundNo: number;
  readonly promise: Promise<SessionRoundResult>;
}

export interface ServerContext {
  readonly options: ServerOptions;
  readonly appHome: string;
  readonly dbPath: string;
  readonly runsRoot: string;
  readonly sessionsRoot: string;
  readonly workflowsDir: string;
  readonly owner: SqliteConnectionOwner;
  readonly core: CoreRuntimePort;
  readonly coreAvailable: boolean;
  readonly settings: SettingsStore;
  readonly roleMemory: RoleMemoryService;
  readonly sessionService: SessionService;
  readonly specPatches: SpecPatchService;
  readonly approvals: ApprovalService;
  readonly deletions: DeletionApprovalService;
  readonly broker: RunEventBroker;
  readonly token: string;
  readonly heartbeatMs: number;
  readonly sseBufferLimit: number;
  readonly webDistDir?: string;
  readonly logger: ServerLogger;
  readonly now: () => Date;
  sanitize(text: string): string;
  trackSse(close: () => void): () => void;

  settingsSnapshot(): SettingsSnapshotDto;
  refreshWorkflows(): void;
  getWorkflowFileErrors(): WorkflowFileIssueDto[];
  getWorkflow(workflowId: string): WorkflowEntry | undefined;
  listWorkflows(): WorkflowEntry[];
  getEffectiveWorkflowSpec(workflowId: string): EffectiveWorkflowSpec | undefined;

  listWorkspaces(): WorkspaceRecordDto[];
  addWorkspace(input: { path: string; name?: string }): WorkspaceRecordDto;
  removeWorkspace(id: string): boolean;

  isRunActive(runId: string): boolean;
  getActiveRunIdForSession(sessionId: string): string | undefined;
  activeRunIds(): string[];
  startRun(params: StartRunParams): Promise<StartedRun>;
  startSessionRound(input: {
    readonly sessionId: string;
    readonly message: string;
    readonly cliRound?: number;
    readonly cliRoundsMode?: 'up-to' | 'exact';
    readonly severeOnly?: boolean;
  }): StartedSessionRound;
  continueRun(runId: string): Promise<ContinueWorkflowResult>;
  restartRun(parentRunId: string, request: RunRestartRequestDto): Promise<RestartFromVersionResult>;
  cancelRun(runId: string): Promise<CancelRunOutcome>;
  decideApproval(
    approvalId: string,
    body: { decision: 'approve' | 'deny'; reason?: string },
  ): ApprovalDecisionOutcome;
  listApprovals(filter?: { status?: string; runId?: string }): ApprovalDto[];
  resolveSpecPatchWaiter(
    revisionId: string,
    decision: 'approve' | 'deny',
    reason?: string,
    actor?: string,
  ): void;

  readRunRecord(runId: string): RunRecord | undefined;
  listRunSummaries(filter?: {
    search?: string;
    status?: string;
    sessionId?: string;
  }): RunSummaryDto[];
  getRunDetail(runId: string): RunDetailDto;
  readRunSpec(runId: string): RunSpecResponseDto;
  listRunEvents(runId: string, after?: number): EventEnvelopeV1[];
  envelopeForRow(runId: string, row: ReturnType<typeof listRunEventsForRun>[number]): EventEnvelopeV1;
  isPossiblyInterrupted(record: RunRecord, updatedAt?: string): boolean;

  close(): Promise<void>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function createUnavailableCore(message: string): CoreRuntimePort {
  const fail = (): never => {
    throw new CoreUnavailableError(message);
  };
  return new Proxy({} as CoreRuntimePort, {
    get: (_target, _property) => fail(),
  });
}

function approvalPrompt(payload: unknown): string | undefined {
  if (isPlainObject(payload) && typeof payload.prompt === 'string') return payload.prompt;
  return undefined;
}

function findingsFromState(state: Record<string, unknown>): Finding[] {
  const review = state.review_result;
  if (isPlainObject(review) && Array.isArray(review.findings)) {
    return review.findings as unknown as Finding[];
  }
  return [];
}

function fixesFromState(state: Record<string, unknown>): FixItem[] {
  const fixes = state.fixes;
  if (isPlainObject(fixes) && Array.isArray(fixes.fixes)) {
    return fixes.fixes as unknown as FixItem[];
  }
  return [];
}

function toApprovalDtoFromApproval(row: ApprovalRow): ApprovalDto {
  const payload = row.payload;
  return {
    id: row.id,
    source: 'approval',
    runId: row.runId,
    nodeId: row.nodeId,
    kind: row.kind,
    status: row.status,
    payload,
    ...(approvalPrompt(payload) !== undefined ? { prompt: approvalPrompt(payload) } : {}),
    ...(row.decision !== undefined ? { decision: row.decision } : {}),
    ...(row.consumedAt !== undefined ? { consumedAt: row.consumedAt } : {}),
    createdAt: row.createdAt,
  };
}

function toApprovalDtoFromDeletion(row: DeletionApprovalRow): ApprovalDto {
  return {
    id: row.id,
    source: 'deletion',
    runId: row.runId,
    nodeId: row.nodeId,
    kind: 'deletion',
    status: row.status,
    payload: {
      path: row.path,
      sha256: row.sha256,
      size: row.size,
      reason: row.reason,
      ...(row.findingId !== undefined ? { findingId: row.findingId } : {}),
    },
    prompt: `批准删除 ${row.path}？`,
    path: row.path,
    sha256: row.sha256,
    size: row.size,
    reason: row.reason,
    ...(row.findingId !== undefined ? { findingId: row.findingId } : {}),
    ...(row.decision !== undefined ? { decision: row.decision } : {}),
    ...(row.appliedAt !== undefined ? { appliedAt: row.appliedAt } : {}),
    ...(row.appliedVersion !== undefined ? { appliedVersion: row.appliedVersion } : {}),
    createdAt: row.createdAt,
  };
}

function workflowDocumentFromDisk(filePath: string): unknown {
  return parseWorkflowDocument(fs.readFileSync(filePath, 'utf8'), filePath);
}

function nodeLabel(node: WorkflowSpec['nodes'][number]): string {
  return node.id;
}

/**
 * Wires all workflow services for the local Hono server: SQLite owner, settings,
 * role memory, sessions, spec patches, workflow registry, workspaces, run
 * control (start/continue/restart/cancel/resume), approval coordinator and SSE
 * event broker. Routes stay thin HTTP adapters over this context.
 */
export async function createServerContext(options: ServerOptions): Promise<ServerContext> {
  const logger = options.logger ?? DEFAULT_LOGGER;
  const now = options.clock ?? (() => new Date());
  const appHome = path.resolve(options.appHome);
  fs.mkdirSync(appHome, { recursive: true });
  const dbPath = path.join(appHome, 'db.sqlite');
  const runsRoot = path.join(appHome, 'runs');
  const sessionsRoot = path.join(appHome, 'sessions');
  const workflowsDir = path.join(appHome, 'workflows');
  const workspacesPath = path.join(appHome, 'workspaces.json');

  const owner = getSqliteOwner(dbPath);
  migrateSqliteSchema(owner);
  try {
    const reconcile = reconcileRunsOnStartup(owner, runsRoot);
    const repaired =
      reconcile.rebuiltRunRecords +
      reconcile.rebuiltWorkLogProjections +
      reconcile.rebuiltLogProjections +
      reconcile.quarantinedCorruptFiles +
      reconcile.quarantinedOrphanFiles +
      reconcile.cleanedOrphanStagingDirs +
      reconcile.cleanedOrphanTmpDirs;
    if (repaired > 0 || reconcile.warnings.length > 0 || reconcile.orphanRunDirs.length > 0) {
      logger.info(
        `启动对账完成：重建 run.json=${reconcile.rebuiltRunRecords} worklog=${reconcile.rebuiltWorkLogProjections} log=${reconcile.rebuiltLogProjections}；隔离 corrupt=${reconcile.quarantinedCorruptFiles} orphan=${reconcile.quarantinedOrphanFiles}；清理 staging=${reconcile.cleanedOrphanStagingDirs} tmp=${reconcile.cleanedOrphanTmpDirs}；孤儿 run 目录=${reconcile.orphanRunDirs.length}${
          reconcile.warnings.length > 0 ? `；警告 ${reconcile.warnings.length} 条` : ''
        }`,
      );
    }
    for (const warning of reconcile.warnings.slice(0, 20)) {
      logger.error(`启动对账警告：${warning}`);
    }
  } catch (error) {
    logger.error('启动对账失败（服务继续启动）', error);
  }

  const settings = new SettingsStore({
    rootDir: appHome,
    ...(options.legacyHome !== undefined ? { legacyHome: options.legacyHome } : {}),
  });
  const settingsDto = () => {
    const snapshot = settings.snapshot();
    return {
      settings: snapshot.settings,
      roundsConfigured: snapshot.roundsConfigured,
      exists: snapshot.exists,
      valid: snapshot.valid,
      errors: [...snapshot.errors],
      defaults: {
        rounds: snapshot.defaults.rounds,
        permissionMode: snapshot.defaults.permissionMode,
        permissionModes: [...snapshot.defaults.permissionModes],
        thinkingLevels: [...snapshot.defaults.thinkingLevels],
        disableExec: snapshot.defaults.disableExec,
      },
    };
  };
  const safeSettings = () => {
    const snapshot = settings.snapshot();
    return snapshot.valid ? snapshot.settings : DEFAULT_EFFECTIVE_SETTINGS;
  };

  let core: CoreRuntimePort | undefined = options.core;
  let coreAvailable = core !== undefined;
  if (core === undefined) {
    try {
      core = await createCoreRuntimePort({
        appHome,
        envPrefix: 'CRW2',
        env: options.env ?? process.env,
      });
      coreAvailable = true;
    } catch (error) {
      if (error instanceof CoreUnavailableError) {
        core = createUnavailableCore(error.message);
      } else {
        throw error;
      }
    }
  }
  const corePort: CoreRuntimePort = core;

  const roleMemory = new RoleMemoryService({ rootDir: appHome, owner, now });
  const knownTemplateRegistry: Record<string, WorkflowSpec> = {};
  const specPatches = new SpecPatchService(owner, {
    now,
    knownTemplates: knownTemplateRegistry,
  });
  const approvals = new ApprovalService(owner, now);
  const deletions = new DeletionApprovalService(owner, now);
  const broker = new RunEventBroker();

  const activeRuns = new Map<string, ActiveTask>();
  const sessionActiveRuns = new Map<string, string>();
  const approvalWaiters = new Map<string, ApprovalWaiter>();
  const specPatchWaiters = new Map<string, SpecPatchWaiter[]>();
  const sseClosers = new Set<() => void>();

  const sanitize = (text: string): string => sanitizeText(text, appHome);
  const runDirOf = (runId: string): string => path.join(runsRoot, runId);

  function safeSettingsForRun(): ReturnType<typeof safeSettings> {
    return safeSettings();
  }

  function waitForApprovalDecision(request: UserApprovalRequest): Promise<UserApprovalDecision> {
    if (request.kind === 'spec_patch') {
      const payload = isPlainObject(request.payload) ? request.payload : {};
      const revisionId = typeof payload.revisionId === 'string' ? payload.revisionId : undefined;
      if (revisionId === undefined) {
        return Promise.resolve({ decision: 'deny', reason: 'spec_patch_revision_missing', actor: 'system' });
      }
      return new Promise<UserApprovalDecision>((resolve) => {
        const waiters = specPatchWaiters.get(revisionId) ?? [];
        waiters.push({ resolve, runId: request.runId });
        specPatchWaiters.set(revisionId, waiters);
      });
    }
    const approvalId = request.approvalId;
    if (approvalId === undefined) {
      return Promise.resolve({ decision: 'deny', reason: 'approval_id_missing', actor: 'system' });
    }
    return new Promise<UserApprovalDecision>((resolve) => {
      approvalWaiters.set(approvalId, { resolve, runId: request.runId });
    });
  }

  const approvalProvider: UserApprovalProvider = (request) => waitForApprovalDecision(request);

  function resolveWaitersForRun(runId: string, reason: string): void {
    for (const [approvalId, waiter] of [...approvalWaiters.entries()]) {
      if (waiter.runId !== runId) continue;
      approvalWaiters.delete(approvalId);
      waiter.resolve({ decision: 'deny', reason, actor: 'system' });
    }
    for (const [revisionId, waiters] of [...specPatchWaiters.entries()]) {
      for (const waiter of waiters) {
        if (waiter.runId === runId) {
          waiter.resolve({ decision: 'deny', reason, actor: 'system' });
        }
      }
      specPatchWaiters.delete(revisionId);
    }
  }

  function collectRunTreeIds(rootRunId: string): Set<string> {
    const ids = new Set<string>([rootRunId]);
    let frontier = [rootRunId];
    for (let depth = 0; depth < 8 && frontier.length > 0; depth += 1) {
      const next: string[] = [];
      for (const parentId of frontier) {
        const rows = owner
          .prepare('SELECT id FROM runs WHERE parent_run_id = ?')
          .all(parentId) as Array<{ id: string }>;
        for (const row of rows) {
          if (!ids.has(row.id)) {
            ids.add(row.id);
            next.push(row.id);
          }
        }
      }
      frontier = next;
    }
    return ids;
  }

  function resolveWaitersForRunTree(rootRunId: string, reason: string): void {
    const tree = collectRunTreeIds(rootRunId);
    for (const treeRunId of tree) resolveWaitersForRun(treeRunId, reason);
  }

  const sessionSettings = safeSettings();
  const interactionMode = options.interactionMode ?? 'interactive';
  const sessionService = new SessionService({
    owner,
    core: corePort,
    runsRoot,
    sessionsRoot,
    ...(sessionSettings.memory.enabled ? { roleMemory } : {}),
    interactionMode,
    approvalProvider,
    planApprovalPolicy: 'explicit',
    autoApprovePlans: false,
    specPatchApprovalPolicy: 'explicit',
    autoApproveSpecPatches: false,
    resolveTemplate: resolveWorkflowTemplate,
    knownTemplates: knownTemplateRegistry,
    roundsConfig: sessionSettings.rounds,
    defaultModelRef: options.defaultModelRef ?? sessionSettings.modelRef,
    ...(sessionSettings.thinking !== undefined ? { defaultThinking: sessionSettings.thinking } : {}),
    defaultPermissionMode: sessionSettings.permissionMode,
    defaultCompactionThreshold: sessionSettings.compaction.threshold,
    defaultCommandTimeoutMs: sessionSettings.command.timeoutMs,
    disableExec: sessionSettings.disableExec,
    now,
  });

  // -------------------------------------------------------------------------
  // SSE bridge
  // -------------------------------------------------------------------------
  const unsubscribeRunEvents = subscribeRunEvents((event: PersistedRunEvent) => {
    try {
      const envelope = createEventEnvelope({
        runId: event.runId,
        ...(event.sessionId !== undefined ? { sessionId: event.sessionId } : {}),
        seq: event.seq,
        ts: event.ts,
        type: event.type,
        data: event.data,
      });
      broker.publish(envelope);
    } catch (error) {
      logger.error('构建事件信封失败', error);
    }
  });

  // Workflow registry. Workflow files are the author-mode source of truth:
  // direct file edits register/promote an approved base revision (actor
  // "author") and take effect immediately; agents/users still change specs
  // through the propose_spec_patch lifecycle.
  const workflows = new Map<string, WorkflowEntry>();
  const observedWorkflowHashes = new Map<string, string>();
  const workflowFileErrors: Array<{ file: string; errors: string[] }> = [];
  const authorStatePath = path.join(appHome, 'workflow-author-state.json');
  let authorStateDirty = false;
  const persistedAuthorState = readJsonFileSafe<unknown>(authorStatePath);
  const hadAuthorState = persistedAuthorState.ok && isPlainObject(persistedAuthorState.data);
  if (hadAuthorState) {
    for (const [id, hash] of Object.entries(persistedAuthorState.data as Record<string, unknown>)) {
      if (typeof hash === 'string') observedWorkflowHashes.set(id, hash);
    }
  }

  function addWorkflowFileError(file: string, message: string): void {
    const cleaned = sanitize(message);
    let entry = workflowFileErrors.find((item) => item.file === file);
    if (entry === undefined) {
      entry = { file, errors: [] };
      workflowFileErrors.push(entry);
    }
    if (!entry.errors.includes(cleaned)) entry.errors.push(cleaned);
  }

  /** Records the current author-file hash; true when it changed since the last observation. */
  function observeWorkflowHash(entry: WorkflowEntry): boolean {
    const previous = observedWorkflowHashes.get(entry.id);
    if (previous === entry.specHash) return false;
    observedWorkflowHashes.set(entry.id, entry.specHash);
    authorStateDirty = true;
    return previous !== undefined;
  }

  function persistAuthorState(): void {
    if (!authorStateDirty) return;
    try {
      const sorted = [...observedWorkflowHashes.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      writeJsonAtomic(authorStatePath, Object.fromEntries(sorted));
      authorStateDirty = false;
    } catch (error) {
      logger.error('写入工作流作者状态失败', error);
    }
  }

  /** Resolves builtin or registered custom workflows for subworkflow / plan child runs. */
  function resolveWorkflowTemplate(id: string): WorkflowSpec | undefined {
    const effective = getEffectiveWorkflowSpec(id);
    return effective?.spec ?? getBuiltinTemplate(id);
  }

  function registerBase(
    entry: WorkflowEntry,
    options: { readonly promote?: boolean; readonly file?: string } = {},
  ): void {
    try {
      registerSpecRevision(owner, {
        workflowId: entry.id,
        spec: entry.spec,
        actor: 'author',
        rationale:
          entry.source === 'builtin'
            ? 'author-mode: builtin template source'
            : 'author-mode: workflow file content',
        knownTemplates: knownTemplateRegistry,
        ...(options.promote === true ? { promote: true } : {}),
        now,
      });
    } catch (error) {
      if (error instanceof SpecPatchError) {
        logger.error(`注册工作流基础修订失败：${entry.id}`, error);
        if (options.file !== undefined) addWorkflowFileError(options.file, error.message);
      } else {
        throw error;
      }
    }
  }

  function refreshWorkflows(): void {
    workflows.clear();
    workflowFileErrors.length = 0;
    for (const key of Object.keys(knownTemplateRegistry)) delete knownTemplateRegistry[key];
    for (const id of listBuiltinTemplateIds()) {
      const spec = getBuiltinTemplate(id);
      if (spec === undefined) continue;
      knownTemplateRegistry[id] = spec;
      const entry: WorkflowEntry = {
        id: spec.id,
        spec,
        source: 'builtin',
        specHash: computeSpecHash(spec),
      };
      workflows.set(entry.id, entry);
      const changed = observeWorkflowHash(entry);
      registerBase(entry, changed ? { promote: true } : {});
    }
    if (fs.existsSync(workflowsDir)) {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(workflowsDir, { withFileTypes: true });
      } catch (error) {
        logger.error('读取自定义工作流目录失败', error);
        addWorkflowFileError('(workflows)', error instanceof Error ? error.message : String(error));
      }
      const rawEntries: Array<{ entryName: string; filePath: string; raw: unknown }> = [];
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!/\.(json|ya?ml)$/i.test(entry.name)) continue;
        const filePath = path.join(workflowsDir, entry.name);
        try {
          rawEntries.push({ entryName: entry.name, filePath, raw: workflowDocumentFromDisk(filePath) });
        } catch (error) {
          const message = sanitize(error instanceof Error ? error.message : String(error));
          logger.error(`自定义工作流无效：${entry.name}`, message);
          addWorkflowFileError(entry.name, message);
        }
      }
      // Two-pass validation so custom workflows may compose other custom workflows.
      const firstPassIds = new Set<string>();
      for (const item of rawEntries) {
        const schemaParsed = WorkflowSpecSchema.safeParse(item.raw);
        if (schemaParsed.success && !Object.hasOwn(knownTemplateRegistry, schemaParsed.data.id)) {
          knownTemplateRegistry[schemaParsed.data.id] = schemaParsed.data;
          firstPassIds.add(schemaParsed.data.id);
        }
      }
      const candidates = new Map<string, { entry: WorkflowEntry; file: string }>();
      for (const item of rawEntries) {
        const schemaParsed = WorkflowSpecSchema.safeParse(item.raw);
        const firstPassId = schemaParsed.success ? schemaParsed.data.id : undefined;
        try {
          const spec = parseWorkflowSpec(item.raw, { knownTemplates: knownTemplateRegistry });
          if (workflows.has(spec.id) || candidates.has(spec.id)) {
            logger.error(`自定义工作流 id 冲突（已存在）：${spec.id}`, item.filePath);
            addWorkflowFileError(item.entryName, `工作流 id "${spec.id}" 与已注册工作流冲突`);
            continue;
          }
          candidates.set(spec.id, {
            entry: { id: spec.id, spec, source: 'custom', specHash: computeSpecHash(spec) },
            file: item.entryName,
          });
        } catch (error) {
          if (firstPassId !== undefined && firstPassIds.has(firstPassId)) {
            delete knownTemplateRegistry[firstPassId];
            firstPassIds.delete(firstPassId);
          }
          const message = sanitize(error instanceof Error ? error.message : String(error));
          logger.error(`自定义工作流无效：${item.entryName}`, message);
          addWorkflowFileError(item.entryName, message);
        }
      }
      // Drop candidates whose dependencies failed validation (cascade until stable).
      let pruned = true;
      while (pruned) {
        pruned = false;
        for (const [id, candidate] of [...candidates.entries()]) {
          const validation = validateWorkflowSpec(candidate.entry.spec, {
            knownTemplates: knownTemplateRegistry,
          });
          if (validation.valid) continue;
          candidates.delete(id);
          if (Object.hasOwn(knownTemplateRegistry, id)) delete knownTemplateRegistry[id];
          const message = sanitize(validation.errors.join('; '));
          logger.error(`自定义工作流无效：${candidate.file}`, message);
          addWorkflowFileError(candidate.file, message);
          pruned = true;
        }
      }
      for (const candidate of candidates.values()) {
        const workflowEntry = candidate.entry;
        workflows.set(workflowEntry.id, workflowEntry);
        const previous = observedWorkflowHashes.get(workflowEntry.id);
        const changed = observeWorkflowHash(workflowEntry);
        // With a persisted scan state, a file that reappears after removal is
        // also author intent and re-promotes its existing base revision.
        const reAdded = previous === undefined && hadAuthorState;
        registerBase(workflowEntry, {
          ...(changed || reAdded ? { promote: true } : {}),
          file: candidate.file,
        });
      }
    }
    for (const id of [...observedWorkflowHashes.keys()]) {
      if (!workflows.has(id)) {
        observedWorkflowHashes.delete(id);
        authorStateDirty = true;
      }
    }
    persistAuthorState();
  }

  function getWorkflowFileErrors(): WorkflowFileIssueDto[] {
    return workflowFileErrors.map((item) => ({ file: item.file, errors: [...item.errors] }));
  }

  function getWorkflow(workflowId: string): WorkflowEntry | undefined {
    if (!workflows.has(workflowId) && workflows.size === 0) refreshWorkflows();
    return workflows.get(workflowId);
  }

  function listWorkflows(): WorkflowEntry[] {
    refreshWorkflows();
    return [...workflows.values()];
  }

  function getEffectiveWorkflowSpec(workflowId: string): EffectiveWorkflowSpec | undefined {
    // Rescan before resolving so direct author edits are visible to detail/run APIs.
    refreshWorkflows();
    const current = workflows.get(workflowId);
    if (current === undefined) return undefined;
    const latest = getLatestApprovedSpecRevision(owner, workflowId);
    if (latest !== undefined) {
      return {
        spec: latest.spec,
        specHash: latest.specHash,
        revisionId: latest.id,
        source: current.source,
      };
    }
    return { spec: current.spec, specHash: current.specHash, source: current.source };
  }

  refreshWorkflows();

  // -------------------------------------------------------------------------
  // Workspaces
  // -------------------------------------------------------------------------
  function readWorkspaces(): WorkspaceRecordDto[] {
    const read = readJsonFileSafe<unknown>(workspacesPath);
    if (!read.ok || !Array.isArray(read.data)) return [];
    const records: WorkspaceRecordDto[] = [];
    for (const item of read.data) {
      const parsed = WorkspaceRecordSchema.safeParse(item);
      if (parsed.success) records.push(parsed.data);
    }
    return records;
  }

  function writeWorkspaces(records: readonly WorkspaceRecordDto[]): void {
    writeJsonAtomic(workspacesPath, records);
  }

  function addWorkspace(input: { path: string; name?: string }): WorkspaceRecordDto {
    let real: string;
    try {
      const resolved = path.resolve(input.path);
      const stat = fs.statSync(resolved);
      if (!stat.isDirectory()) {
        throw new ApiError(422, 'validation_failed', '工作区路径必须是目录');
      }
      real = fs.realpathSync(resolved);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(404, 'not_found', '工作区路径不存在或无法访问');
    }
    if (real === path.parse(real).root) {
      throw new ApiError(400, 'bad_request', '不能将文件系统根目录注册为工作区');
    }
    const existing = readWorkspaces();
    const duplicate = existing.find((record) => record.path === real);
    if (duplicate !== undefined) return duplicate;
    const record: WorkspaceRecordDto = {
      id: `ws_${randomBytes(4).toString('hex')}`,
      name: (input.name ?? path.basename(real) ?? 'workspace').slice(0, 100) || 'workspace',
      path: real,
      createdAt: now().toISOString(),
    };
    writeWorkspaces([...existing, record]);
    return record;
  }

  function removeWorkspace(id: string): boolean {
    const existing = readWorkspaces();
    const remaining = existing.filter((record) => record.id !== id);
    if (remaining.length === existing.length) return false;
    writeWorkspaces(remaining);
    return true;
  }

  // -------------------------------------------------------------------------
  // Run records / details
  // -------------------------------------------------------------------------
  function sanitizeRunRecord(record: RunRecord): RunRecord {
    if (record.error === undefined) return record;
    const cleanMessage = sanitize(record.error.message);
    if (cleanMessage === record.error.message) return record;
    return { ...record, error: { ...record.error, message: cleanMessage } };
  }

  function readRunRecord(runId: string): RunRecord | undefined {
    if (!isValidRunId(runId)) return undefined;
    const indexed = readIndexedRunRecord(owner, runId);
    if (indexed !== undefined) return indexed;
    const read = readJsonFileSafe<unknown>(path.join(runDirOf(runId), 'run.json'));
    if (!read.ok) return undefined;
    const parsed = RunRecordSchema.safeParse(read.data);
    return parsed.success ? (parsed.data as RunRecord) : undefined;
  }

  function isPossiblyInterrupted(record: RunRecord, updatedAt?: string): boolean {
    if (record.status !== 'running') return false;
    if (activeRuns.has(record.id)) return false;
    const reference = updatedAt ?? record.startedAt;
    const timestamp = Date.parse(reference);
    if (!Number.isFinite(timestamp)) return false;
    return now().getTime() - timestamp > STALE_RUNNING_MS;
  }

  function listRunSummaries(filter?: {
    search?: string;
    status?: string;
    sessionId?: string;
  }): RunSummaryDto[] {
    const rows = owner
      .prepare('SELECT id, record_json, updated_at FROM runs ORDER BY updated_at DESC, id DESC')
      .all() as Array<{ id: string; record_json: string; updated_at: string }>;
    const result: RunSummaryDto[] = [];
    const search = filter?.search?.trim().toLowerCase();
    for (const row of rows) {
      let record: RunRecord;
      try {
        const parsed = RunRecordSchema.safeParse(JSON.parse(row.record_json));
        if (!parsed.success) continue;
        record = parsed.data as RunRecord;
      } catch {
        continue;
      }
      if (filter?.status !== undefined && filter.status !== '' && record.status !== filter.status) {
        continue;
      }
      if (filter?.sessionId !== undefined && record.sessionId !== filter.sessionId) {
        continue;
      }
      if (search !== undefined && search.length > 0) {
        const haystack = [record.id, record.specId, record.status, record.sessionId ?? '', record.modelRef ?? '']
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(search)) continue;
      }
      result.push({
        record: sanitizeRunRecord(record),
        possiblyInterrupted: isPossiblyInterrupted(record, row.updated_at),
      });
    }
    return result;
  }

  function readRunSpec(runId: string): RunSpecResponseDto {
    const record = readRunRecord(runId);
    if (record === undefined) {
      throw new ApiError(404, 'not_found', `运行不存在：${runId}`);
    }
    const read = readJsonFileSafe<unknown>(path.join(runDirOf(runId), 'spec.json'));
    if (!read.ok) {
      throw new ApiError(500, 'internal', `运行 ${runId} 的 Spec 快照缺失或损坏`);
    }
    const spec = parseWorkflowSpec(read.data, { knownTemplates: knownTemplateRegistry });
    const specHash = computeSpecHash(spec);
    return {
      runId,
      specId: spec.id,
      ...(record.specRevision !== undefined ? { specRevision: record.specRevision } : {}),
      specHash,
      spec,
      mermaid: exportWorkflowMermaid(spec, specHash),
      source: 'snapshot',
    };
  }

  function getRunDetail(runId: string): RunDetailDto {
    const record = readRunRecord(runId);
    if (record === undefined) {
      throw new ApiError(404, 'not_found', `运行不存在：${runId}`);
    }
    const runDir = runDirOf(runId);
    const stateRead = readStateSnapshotSafe(runDir);
    const state = stateRead.ok && stateRead.data !== undefined ? stateRead.data.state : {};
    const specRead = readJsonFileSafe<unknown>(path.join(runDir, 'spec.json'));
    let spec: WorkflowSpec;
    let specSnapshotWarning: string | undefined;
    if (specRead.ok) {
      spec = parseWorkflowSpec(specRead.data, { knownTemplates: knownTemplateRegistry });
    } else {
      const effective = getEffectiveWorkflowSpec(record.specId);
      if (effective === undefined) {
        throw new ApiError(500, 'internal', `运行 ${runId} 的 Spec 快照不可读`);
      }
      spec = effective.spec;
      specSnapshotWarning = 'Spec 快照缺失或损坏，当前展示为工作流最新定义，可能与本次运行不一致';
    }
    const specHash = computeSpecHash(spec);
    const mermaid = exportWorkflowMermaid(spec, specHash);

    let versions: VersionSummaryDto[] = [];
    try {
      const store = new VersionStore({ runDir, runId, owner, now });
      versions = store.listVersions().map((row) => ({
        versionName: row.versionName,
        versionNo: row.versionNo,
        fingerprint: row.fingerprint,
        createdAt: row.createdAt,
        manifest: row.manifest,
      }));
    } catch (error) {
      logger.error(`读取版本列表失败：${runId}`, error);
    }

    const workLogs: WorkLogRecord[] = [];
    for (const row of listIndexedWorkLogs(owner, runId)) {
      try {
        const log = parseWorkLogRecord(JSON.parse(row.recordJson));
        if (log.error !== undefined) {
          const cleanMessage = sanitize(log.error.message);
          workLogs.push(
            cleanMessage === log.error.message
              ? log
              : { ...log, error: { ...log.error, message: cleanMessage } },
          );
        } else {
          workLogs.push(log);
        }
      } catch {
        // Skip corrupt work log rows; the report degrades gracefully.
      }
    }

    const approvalRows = approvals.listByRun(runId).map(toApprovalDtoFromApproval);
    const deletionRows = deletions.listByRun(runId).map(toApprovalDtoFromDeletion);

    let plans: PlanRecord[] = [];
    try {
      plans = listPlanRecords(owner, runId);
    } catch (error) {
      logger.error(`读取计划记录失败：${runId}`, error);
    }

    const childRows = owner
      .prepare('SELECT record_json FROM runs WHERE parent_run_id = ? ORDER BY updated_at ASC, id ASC')
      .all(runId) as Array<{ record_json: string }>;
    const children: RunRecord[] = [];
    for (const row of childRows) {
      try {
        const parsed = RunRecordSchema.safeParse(JSON.parse(row.record_json));
        if (parsed.success) children.push(sanitizeRunRecord(parsed.data as RunRecord));
      } catch {
        // ignore corrupt child record
      }
    }

    const events = listRunEventsForRun(owner, runId);
    const eventStatus = new Map<string, NodeGraphStatus>();
    for (const event of events) {
      if (!isPlainObject(event.data)) continue;
      const nodeId = typeof event.data.nodeId === 'string' ? event.data.nodeId : undefined;
      if (nodeId === undefined) continue;
      if (event.type === 'node.started') eventStatus.set(nodeId, 'running');
      else if (event.type === 'node.completed') eventStatus.set(nodeId, 'completed');
      else if (event.type === 'node.failed') eventStatus.set(nodeId, 'failed');
      else if (event.type === 'node.retried') eventStatus.set(nodeId, 'retried');
      else if (event.type === 'node.abandoned') eventStatus.set(nodeId, 'abandoned');
    }

    const nodes: GraphNodeDto[] = spec.nodes.map((node) => {
      const logs = workLogs.filter((log) => log.nodeId === node.id);
      const lastLog = logs[logs.length - 1];
      const executions = new Set(logs.map((log) => log.executionKey)).size;
      let status: NodeGraphStatus = eventStatus.get(node.id) ?? 'idle';
      if (!eventStatus.has(node.id) && lastLog !== undefined) {
        status =
          lastLog.outcome === 'completed'
            ? 'completed'
            : lastLog.outcome === 'abandoned'
              ? 'abandoned'
              : lastLog.outcome === 'failed'
                ? 'failed'
                : lastLog.outcome === 'cancelled'
                  ? 'failed'
                  : lastLog.outcome === 'budget_exhausted'
                    ? 'failed'
                    : 'completed';
      }
      return {
        id: node.id,
        type: node.type as NodeType,
        ...('role' in node && typeof node.role === 'string' ? { role: node.role } : {}),
        label: nodeLabel(node),
        entry: spec.entry === node.id,
        status,
        executions,
        attempts: new Set(logs.map((log) => log.attemptKey)).size,
        ...(lastLog !== undefined
          ? {
              lastOutcome: lastLog.outcome,
              lastDurationMs: lastLog.durationMs,
              context: {
                contextKey: lastLog.contextKey,
                executionKey: lastLog.executionKey,
                attemptKey: lastLog.attemptKey,
                attempt: lastLog.attempt,
              },
            }
          : {}),
      };
    });
    const edges: GraphEdgeDto[] = spec.edges.map((edge) => ({
      from: edge.from,
      to: edge.to,
      ...(edge.when !== undefined ? { when: edge.when } : {}),
      ...(edge.label !== undefined ? { label: edge.label } : {}),
    }));

    return {
      record: sanitizeRunRecord(record),
      possiblyInterrupted: isPossiblyInterrupted(record),
      state,
      spec,
      specHash,
      ...(record.specRevision !== undefined ? { specRevision: record.specRevision } : {}),
      graph: { nodes, edges, mermaid },
      versions,
      workLogs,
      approvals: approvalRows,
      deletionApprovals: deletionRows,
      plans,
      children,
      findings: findingsFromState(state),
      fixes: fixesFromState(state),
      reportAvailable: fs.existsSync(runDir),
      eventsCount: events.length,
      ...(specSnapshotWarning !== undefined ? { specSnapshotWarning } : {}),
    };
  }

  function envelopeForRow(
    runId: string,
    row: ReturnType<typeof listRunEventsForRun>[number],
  ): EventEnvelopeV1 {
    const record = readIndexedRunRecord(owner, runId);
    return createEventEnvelope({
      runId,
      ...(record?.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
      seq: row.seq,
      ts: row.createdAt,
      type: row.type,
      data: row.data,
    });
  }

  function listRunEvents(runId: string, after = -1): EventEnvelopeV1[] {
    const record = readIndexedRunRecord(owner, runId);
    return listRunEventsForRun(owner, runId, { afterSeq: after }).map((row) =>
      createEventEnvelope({
        runId,
        ...(record?.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
        seq: row.seq,
        ts: row.createdAt,
        type: row.type,
        data: row.data,
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Run control helpers
  // -------------------------------------------------------------------------
  function commonRunOptions(): {
    owner: SqliteConnectionOwner;
    core: CoreRuntimePort;
    runsRoot: string;
    roleMemory?: RoleMemoryService;
    defaultThinking?: string;
    defaultPermissionMode?: 'ask' | 'auto' | 'full';
    defaultCompactionThreshold?: number;
    defaultCommandTimeoutMs?: number;
    interactionMode: 'interactive' | 'non_interactive';
    approvalProvider: UserApprovalProvider;
    planApprovalPolicy: 'explicit';
    autoApprovePlans: boolean;
    specPatchApprovalPolicy: 'explicit';
    autoApproveSpecPatches: boolean;
    resolveTemplate: (id: string) => WorkflowSpec | undefined;
    knownTemplates: Readonly<Record<string, WorkflowSpec>>;
  } {
    const runtimeSettings = safeSettings();
    return {
      owner,
      core: corePort,
      runsRoot,
      resolveTemplate: resolveWorkflowTemplate,
      knownTemplates: knownTemplateRegistry,
      ...(runtimeSettings.memory.enabled ? { roleMemory } : {}),
      ...(runtimeSettings.thinking !== undefined ? { defaultThinking: runtimeSettings.thinking } : {}),
      defaultPermissionMode: runtimeSettings.permissionMode,
      defaultCompactionThreshold: runtimeSettings.compaction.threshold,
      defaultCommandTimeoutMs: runtimeSettings.command.timeoutMs,
      interactionMode,
      approvalProvider,
      planApprovalPolicy: 'explicit',
      autoApprovePlans: false,
      specPatchApprovalPolicy: 'explicit',
      autoApproveSpecPatches: false,
    };
  }

  function registerTask(
    runId: string,
    kind: ActiveTask['kind'],
    controller: AbortController,
    promise: Promise<unknown>,
    sessionId?: string,
  ): void {
    const task: ActiveTask = {
      runId,
      kind,
      controller,
      promise,
      ...(sessionId !== undefined ? { sessionId } : {}),
    };
    activeRuns.set(runId, task);
    if (sessionId !== undefined) sessionActiveRuns.set(sessionId, runId);
    void promise.then(
      () => cleanupTask(task),
      (error) => {
        cleanupTask(task);
        logger.error(`后台任务失败（${kind} ${runId}）`, sanitize(error instanceof Error ? error.message : String(error)));
      },
    );
  }

  function cleanupTask(task: ActiveTask): void {
    if (activeRuns.get(task.runId) === task) activeRuns.delete(task.runId);
    if (task.sessionId !== undefined && sessionActiveRuns.get(task.sessionId) === task.runId) {
      sessionActiveRuns.delete(task.sessionId);
    }
    resolveWaitersForRun(task.runId, 'run_ended');
  }

  function uniqueRunId(): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = generateRunId(now());
      if (readRunRecord(candidate) === undefined && !activeRuns.has(candidate)) return candidate;
    }
    throw new ApiError(500, 'internal', '无法生成唯一 runId');
  }

  async function startRun(params: StartRunParams): Promise<StartedRun> {
    const effectiveSettings = safeSettingsForRun();
    const runId = uniqueRunId();
    const controller = new AbortController();
    const modelRef =
      params.modelRef ?? effectiveSettings.modelRef ?? options.defaultModelRef ?? 'default';
    const disableExec = params.disableExec ?? effectiveSettings.disableExec;
    const promise: Promise<RunWorkflowResult> = runWorkflow({
      ...commonRunOptions(),
      spec: params.spec,
      ...(params.specRevision !== undefined ? { specRevision: params.specRevision } : {}),
      runId,
      kind: params.kind ?? 'run',
      input: params.input,
      ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
      ...(params.parentRunId !== undefined ? { parentRunId: params.parentRunId } : {}),
      ...(params.projectId !== undefined ? { projectId: params.projectId } : {}),
      ...(params.seedVersions !== undefined && params.seedVersions.length > 0
        ? { seedVersions: params.seedVersions }
        : {}),
      ...(params.seedFiles !== undefined && params.seedFiles.length > 0
        ? { seedFiles: params.seedFiles }
        : {}),
      defaultModelRef: modelRef,
      disableExec,
      ...(effectiveSettings.contextTokenBudget !== undefined
        ? { contextTokenBudget: effectiveSettings.contextTokenBudget }
        : {}),
      signal: controller.signal,
      now,
    });
    registerTask(runId, 'run', controller, promise);
    return { runId, promise };
  }

  function startSessionRound(input: {
    readonly sessionId: string;
    readonly message: string;
    readonly cliRound?: number;
    readonly cliRoundsMode?: 'up-to' | 'exact';
    readonly severeOnly?: boolean;
  }): StartedSessionRound {
    const session = sessionService.readSession(input.sessionId);
    if (session === undefined) {
      throw new ApiError(404, 'not_found', `会话不存在：${input.sessionId}`);
    }
    if (sessionActiveRuns.has(input.sessionId)) {
      throw new ApiError(409, 'conflict', `会话 ${input.sessionId} 正在运行另一轮`);
    }
    const lock = new RunLockService(owner, now).get(`session:${input.sessionId}`);
    if (lock !== undefined) {
      const heartbeat = Date.parse(lock.heartbeatAt);
      const stale =
        !Number.isFinite(heartbeat) ||
        now().getTime() - heartbeat > 30 * 60 * 1000 ||
        isRunLockOwnerDead(lock.ownerPid, lock.ownerHost);
      if (!stale) {
        throw new ApiError(409, 'conflict', `会话 ${input.sessionId} 正在运行另一轮`);
      }
    }
    const activeSettings = safeSettingsForRun();
    // Validate the version seed before answering 202; seed hash mismatches
    // would otherwise only reject asynchronously in the background task.
    sessionService.resumeSession(input.sessionId);
    const runId = uniqueRunId();
    const roundNo = session.rounds.length + 1;
    const controller = new AbortController();
    const effectiveSevereOnly =
      input.severeOnly !== undefined
        ? input.severeOnly
        : activeSettings.severeOnly === true
          ? true
          : undefined;
    const promise = sessionService.runRound({
      sessionId: input.sessionId,
      message: input.message,
      ...(input.cliRound !== undefined ? { cliRound: input.cliRound } : {}),
      ...(input.cliRoundsMode !== undefined ? { cliRoundsMode: input.cliRoundsMode } : {}),
      ...(effectiveSevereOnly !== undefined ? { severeOnly: effectiveSevereOnly } : {}),
      roundsConfig: activeSettings.rounds,
      runId,
      signal: controller.signal,
    });
    registerTask(runId, 'session_round', controller, promise, input.sessionId);
    return { runId, roundNo, promise };
  }

  async function continueRun(runId: string): Promise<ContinueWorkflowResult> {
    if (readRunRecord(runId) === undefined) {
      throw new ApiError(404, 'not_found', `运行不存在：${runId}`);
    }
    if (activeRuns.has(runId)) {
      throw new ApiError(409, 'conflict', `run ${runId} 正在执行中`);
    }
    const controller = new AbortController();
    const promise = continueWorkflow({
      ...commonRunOptions(),
      runId,
      signal: controller.signal,
      now,
    });
    const task: ActiveTask = { runId, kind: 'continue', controller, promise };
    activeRuns.set(runId, task);
    try {
      return await promise;
    } finally {
      cleanupTask(task);
    }
  }

  async function restartRun(
    parentRunId: string,
    request: RunRestartRequestDto,
  ): Promise<RestartFromVersionResult> {
    if (readRunRecord(parentRunId) === undefined) {
      throw new ApiError(404, 'not_found', `运行不存在：${parentRunId}`);
    }
    const effectiveSettings = safeSettings();
    const newRunId = uniqueRunId();
    const controller = new AbortController();
    const promise = restartFromVersion({
      ...commonRunOptions(),
      parentRunId,
      newRunId,
      ...(request.fromVersion !== undefined ? { fromVersion: request.fromVersion } : {}),
      ...(request.revisionId !== undefined ? { revisionId: request.revisionId } : {}),
      ...(request.latestRevision !== undefined ? { latestRevision: request.latestRevision } : {}),
      ...(request.maxIterations !== undefined ? { maxIterations: request.maxIterations } : {}),
      ...(request.roundsMode !== undefined ? { roundsMode: request.roundsMode } : {}),
      ...(request.severeOnly !== undefined ? { severeOnly: request.severeOnly } : {}),
      ...(request.parallelReview !== undefined ? { parallelReview: request.parallelReview } : {}),
      ...(request.input !== undefined ? { input: request.input } : {}),
      ...(request.disableExec !== undefined ? { disableExec: request.disableExec } : {}),
      ...(request.thinking !== undefined ? { thinking: request.thinking } : {}),
      ...(request.permissionMode !== undefined ? { permissionMode: request.permissionMode } : {}),
      defaultModelRef:
        request.modelRef ?? effectiveSettings.modelRef ?? options.defaultModelRef ?? 'default',
      signal: controller.signal,
      now,
    });
    const task: ActiveTask = { runId: newRunId, kind: 'restart', controller, promise };
    activeRuns.set(newRunId, task);
    try {
      return await promise;
    } finally {
      cleanupTask(task);
    }
  }

  async function cancelRun(runId: string): Promise<CancelRunOutcome> {
    const record = readRunRecord(runId);
    if (record === undefined) {
      throw new ApiError(404, 'not_found', `运行不存在：${runId}`);
    }
    const task = activeRuns.get(runId);
    if (task !== undefined) {
      resolveWaitersForRunTree(runId, 'run_cancelled');
      task.controller.abort();
      try {
        await task.promise;
      } catch {
        // The engine records the cancelled terminal status; ignore the thrown error here.
      }
      const after = readRunRecord(runId);
      return {
        runId,
        status: after?.status ?? record.status,
        alreadyTerminal: false,
      };
    }
    if (isTerminalStatus(record.status)) {
      return { runId, status: record.status, alreadyTerminal: true };
    }
    throw new ApiError(409, 'conflict', `运行 ${runId} 未在当前服务进程中执行，无法协作取消`);
  }

  function decideApproval(
    approvalId: string,
    body: { decision: 'approve' | 'deny'; reason?: string },
  ): ApprovalDecisionOutcome {
    const approvalRow = approvals.getById(approvalId);
    const deletionRow = approvalRow === undefined ? deletions.getById(approvalId) : undefined;
    if (approvalRow === undefined && deletionRow === undefined) {
      throw new ApiError(404, 'not_found', `审批不存在：${approvalId}`);
    }
    let decision: 'approve' | 'deny';
    let alreadyDecided: boolean;
    let decidedAt: string | undefined;
    let dto: ApprovalDto;
    let runId: string;
    let kind: string;
    if (approvalRow !== undefined) {
      const result = approvals.decide(approvalId, {
        decision: body.decision,
        ...(body.reason !== undefined ? { reason: body.reason } : {}),
        actor: 'user',
      });
      alreadyDecided = result.alreadyDecided;
      decision = result.row.decision?.decision ?? body.decision;
      decidedAt = result.row.decision?.ts;
      runId = result.row.runId;
      kind = result.row.kind;
      dto = toApprovalDtoFromApproval(result.row);
    } else {
      const result = deletions.decide(approvalId, {
        decision: body.decision,
        ...(body.reason !== undefined ? { reason: body.reason } : {}),
        actor: 'user',
      });
      alreadyDecided = result.alreadyDecided;
      decision = result.row.decision?.decision ?? body.decision;
      decidedAt = result.row.decision?.ts;
      runId = result.row.runId;
      kind = 'deletion';
      dto = toApprovalDtoFromDeletion(result.row);
    }

    let resumeStarted = false;
    const waiter = approvalWaiters.get(approvalId);
    if (waiter !== undefined) {
      approvalWaiters.delete(approvalId);
      waiter.resolve({
        decision,
        ...(dto.decision?.reason !== undefined ? { reason: dto.decision.reason } : {}),
        actor: 'user',
      });
    } else {
      // Also heal a run left interrupted after an earlier decision (e.g. resume
      // failed or the server restarted): repeated decisions retry the resume.
      const record = readRunRecord(runId);
      if (record !== undefined && record.status === 'interrupted' && !activeRuns.has(runId)) {
        if (kind === 'human_approval') {
          resumeStarted = kickOffResume(runId, {
            decision,
            ...(dto.decision?.reason !== undefined ? { reason: dto.decision.reason } : {}),
          });
        } else {
          resumeStarted = kickOffContinue(runId);
        }
      }
    }

    return {
      approvalId,
      decision,
      status: decision === 'approve' ? 'approved' : 'denied',
      consumed: true,
      ...(decidedAt !== undefined ? { decidedAt } : {}),
      alreadyDecided,
      resumeStarted,
      approval: dto,
    };
  }

  function kickOffResume(
    runId: string,
    resumeValue: 'approve' | 'deny' | { decision: 'approve' | 'deny'; reason?: string },
  ): boolean {
    if (activeRuns.has(runId)) return false;
    const controller = new AbortController();
    const effectiveSettings = safeSettings();
    let promise: Promise<RunWorkflowResult>;
    try {
      promise = resumeWorkflow({
        ...commonRunOptions(),
        runId,
        resumeValue,
        defaultModelRef: effectiveSettings.modelRef ?? options.defaultModelRef ?? 'default',
        signal: controller.signal,
        now,
      });
    } catch (error) {
      logger.error(`恢复运行失败：${runId}`, error);
      return false;
    }
    registerTask(runId, 'resume', controller, promise);
    return true;
  }

  function kickOffContinue(runId: string): boolean {
    if (activeRuns.has(runId)) return false;
    const controller = new AbortController();
    let promise: Promise<ContinueWorkflowResult>;
    try {
      promise = continueWorkflow({
        ...commonRunOptions(),
        runId,
        signal: controller.signal,
        now,
      });
    } catch (error) {
      logger.error(`继续运行失败：${runId}`, error);
      return false;
    }
    registerTask(runId, 'continue', controller, promise);
    return true;
  }

  function listApprovals(filter?: { status?: string; runId?: string }): ApprovalDto[] {
    let runIds: string[];
    if (filter?.runId !== undefined) {
      runIds = [filter.runId];
    } else {
      const rows = owner
        .prepare('SELECT id FROM runs ORDER BY updated_at DESC, id DESC')
        .all() as Array<{ id: string }>;
      runIds = rows.map((row) => row.id);
    }
    const items: ApprovalDto[] = [];
    for (const runId of runIds) {
      for (const row of approvals.listByRun(runId)) items.push(toApprovalDtoFromApproval(row));
      for (const row of deletions.listByRun(runId)) items.push(toApprovalDtoFromDeletion(row));
    }
    const filtered =
      filter?.status !== undefined && filter.status !== '' && filter.status !== 'all'
        ? items.filter((item) => item.status === filter.status)
        : items;
    return filtered.sort((left, right) => {
      if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? 1 : -1;
      return left.id < right.id ? 1 : left.id > right.id ? -1 : 0;
    });
  }

  function resolveSpecPatchWaiter(
    revisionId: string,
    decision: 'approve' | 'deny',
    reason?: string,
    actor?: string,
  ): void {
    const waiters = specPatchWaiters.get(revisionId);
    if (waiters === undefined || waiters.length === 0) return;
    specPatchWaiters.delete(revisionId);
    for (const waiter of waiters) {
      waiter.resolve({
        decision,
        ...(reason !== undefined ? { reason } : {}),
        ...(actor !== undefined ? { actor } : {}),
      });
    }
  }

  const token = options.token ?? randomBytes(32).toString('hex');
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const sseBufferLimit = options.sseBufferLimit ?? 500;

  let closed = false;

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    for (const closer of [...sseClosers]) {
      try {
        closer();
      } catch {
        // ignore stream close failures
      }
    }
    sseClosers.clear();
    for (const [approvalId, waiter] of [...approvalWaiters.entries()]) {
      approvalWaiters.delete(approvalId);
      waiter.resolve({ decision: 'deny', reason: 'server_closed', actor: 'system' });
    }
    for (const [revisionId, waiters] of [...specPatchWaiters.entries()]) {
      specPatchWaiters.delete(revisionId);
      for (const waiter of waiters) {
        waiter.resolve({ decision: 'deny', reason: 'server_closed', actor: 'system' });
      }
    }
    for (const task of [...activeRuns.values()]) {
      task.controller.abort();
    }
    await Promise.race([
      Promise.allSettled([...activeRuns.values()].map((task) => task.promise)),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 5000);
        const handle = timer as { unref?: () => void };
        handle.unref?.();
      }),
    ]);
    unsubscribeRunEvents();
    closeSqliteOwner(dbPath);
  }

  function trackSse(closeStream: () => void): () => void {
    sseClosers.add(closeStream);
    return () => sseClosers.delete(closeStream);
  }

  // Context object; `waitForApprovalDecision` is wired into services above.
  const ctx: ServerContext = {
    options,
    appHome,
    dbPath,
    runsRoot,
    sessionsRoot,
    workflowsDir,
    owner,
    core: corePort,
    coreAvailable,
    settings,
    roleMemory,
    sessionService,
    specPatches,
    approvals,
    deletions,
    broker,
    token,
    heartbeatMs,
    sseBufferLimit,
    ...(options.webDistDir !== undefined ? { webDistDir: options.webDistDir } : {}),
    logger,
    now,
    sanitize,
    trackSse,
    settingsSnapshot: settingsDto,
    refreshWorkflows,
    getWorkflowFileErrors,
    getWorkflow,
    listWorkflows,
    getEffectiveWorkflowSpec,
    listWorkspaces: readWorkspaces,
    addWorkspace,
    removeWorkspace,
    isRunActive: (runId) => activeRuns.has(runId),
    getActiveRunIdForSession: (sessionId) => sessionActiveRuns.get(sessionId),
    activeRunIds: () => [...activeRuns.keys()],
    startRun,
    startSessionRound,
    continueRun,
    restartRun,
    cancelRun,
    decideApproval,
    listApprovals,
    resolveSpecPatchWaiter,
    readRunRecord,
    listRunSummaries,
    getRunDetail,
    readRunSpec,
    listRunEvents,
    envelopeForRow,
    isPossiblyInterrupted,
    close,
  };
  return ctx;
}
