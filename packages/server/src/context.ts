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
  SessionService,
  SettingsStore,
  SpecPatchService,
  closeSqliteOwner,
  continueWorkflow,
  createCoreRuntimePort,
  generateRunId,
  getSqliteOwner,
  isTerminalStatus,
  migrateSqliteSchema,
  readJsonFileSafe,
  reconcileRunsOnStartup,
  restartFromVersion,
  resumeWorkflow,
  runWorkflow,
  writeJsonAtomic,
  type ApprovalDto,
  type ContinueWorkflowResult,
  type CoreRuntimePort,
  type EffectiveSettings,
  type EventEnvelopeV1,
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
  type SessionServiceOptions,
  type SettingsSnapshotDto,
  type SqliteConnectionOwner,
  type UserApprovalDecision,
  type UserApprovalProvider,
  type UserApprovalRequest,
  type WorkflowFileIssueDto,
  type WorkflowSpec,
} from '@crw2/workflow';
import { ApiError, sanitizeText } from './errors.js';
import { isPlainObject } from './guards.js';
import {
  bridgeRunEvents,
  createRunDetailService,
  toApprovalDtoFromApproval,
  toApprovalDtoFromDeletion,
  type RunEventRow,
} from './run-detail.js';
import type { EffectiveWorkflowSpec, ServerLogger, ServerOptions, WorkflowEntry } from './types.js';
import { createWorkflowsRegistry } from './workflows-registry.js';
import { RunEventBroker } from './sse.js';

export type { EffectiveWorkflowSpec, WorkflowEntry } from './types.js';

const DEFAULT_LOGGER: ServerLogger = {
  info: () => undefined,
  error: () => undefined,
};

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
  readonly resolve: (answer: {
    decision: 'approve' | 'deny';
    reason?: string;
    actor?: string;
    preserveRevision?: boolean;
  }) => void;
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
  refreshSessionSettings(): void;
  sessionRoleMemoryAttached(): boolean;
  refreshWorkflows(): void;
  getWorkflowFileErrors(): WorkflowFileIssueDto[];
  getWorkflow(workflowId: string): WorkflowEntry | undefined;
  listWorkflows(): WorkflowEntry[];
  getEffectiveWorkflowSpec(workflowId: string): EffectiveWorkflowSpec | undefined;
  getKnownTemplates(): Readonly<Record<string, WorkflowSpec>>;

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
  }): Promise<StartedSessionRound>;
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
  listRunEvents(runId: string, after?: number, limit?: number): EventEnvelopeV1[];
  envelopeForRow(runId: string, row: RunEventRow): EventEnvelopeV1;
  isPossiblyInterrupted(record: RunRecord, updatedAt?: string): boolean;

  close(): Promise<void>;
}

function createUnavailableCore(message: string): CoreRuntimePort {
  const fail = (): never => {
    throw new CoreUnavailableError(message);
  };
  return new Proxy({} as CoreRuntimePort, {
    get: (_target, _property) => fail(),
  });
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

  const sanitize = (text: string): string => sanitizeText(text, appHome);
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
      // readJsonFileSafe errors may embed absolute data-dir/home paths; mask them.
      errors: snapshot.errors.map((message) => sanitize(message)),
      defaults: {
        rounds: snapshot.defaults.rounds,
        permissionMode: snapshot.defaults.permissionMode,
        permissionModes: [...snapshot.defaults.permissionModes],
        thinkingLevels: [...snapshot.defaults.thinkingLevels],
        disableExec: snapshot.defaults.disableExec,
      },
    };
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

  const runDirOf = (runId: string): string => path.join(runsRoot, runId);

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
    const signal = request.signal;
    const abortReason = (reason: unknown): string => {
      if (isPlainObject(reason) && typeof reason.reason === 'string' && reason.reason.length > 0) {
        return reason.reason;
      }
      if (reason instanceof Error && reason.message.length > 0) return reason.message;
      if (typeof reason === 'string' && reason.length > 0) return reason;
      return 'approval_aborted';
    };
    if (signal?.aborted === true) {
      return Promise.resolve({ decision: 'deny', reason: abortReason(signal.reason), actor: 'system' });
    }
    return new Promise<UserApprovalDecision>((resolve) => {
      let settled = false;
      const finish = (decision: UserApprovalDecision): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve(decision);
      };
      const onAbort = (): void => {
        approvalWaiters.delete(approvalId);
        finish({ decision: 'deny', reason: abortReason(signal?.reason), actor: 'system' });
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      approvalWaiters.set(approvalId, { resolve: finish, runId: request.runId });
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
      const remaining = waiters.filter((waiter) => waiter.runId !== runId);
      for (const waiter of waiters) {
        if (waiter.runId === runId) {
          waiter.resolve({
            decision: 'deny',
            reason,
            actor: 'system',
            ...(remaining.length > 0 ? { preserveRevision: true } : {}),
          });
        }
      }
      if (remaining.length === 0) specPatchWaiters.delete(revisionId);
      else specPatchWaiters.set(revisionId, remaining);
    }
  }

  function collectRunTreeIds(rootRunId: string): Set<string> {
    const ids = new Set<string>([rootRunId]);
    let frontier = [rootRunId];
    while (frontier.length > 0) {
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

  // Workflow registry. Workflow files are the author-mode source of truth:
  // direct file edits register/promote an approved base revision (actor
  // "author") and take effect immediately; agents/users still change specs
  // through the propose_spec_patch lifecycle.
  const workflowsRegistry = createWorkflowsRegistry({
    owner,
    now,
    logger,
    workflowsDir,
    authorStatePath: path.join(appHome, 'workflow-author-state.json'),
    sanitize,
    knownTemplates: knownTemplateRegistry,
  });
  const {
    refreshWorkflows,
    getWorkflowFileErrors,
    getWorkflow,
    listWorkflows,
    getEffectiveWorkflowSpec,
    getKnownTemplates,
    resolveWorkflowTemplate,
  } = workflowsRegistry;

  const interactionMode = options.interactionMode ?? 'interactive';
  // SessionService reads its options on every round; mutate this object from
  // the latest settings before each round instead of freezing startup values.
  const sessionServiceOptions: {
    -readonly [K in keyof SessionServiceOptions]: SessionServiceOptions[K];
  } = {
    owner,
    core: corePort,
    runsRoot,
    sessionsRoot,
    interactionMode,
    approvalProvider,
    planApprovalPolicy: 'explicit',
    autoApprovePlans: false,
    specPatchApprovalPolicy: 'explicit',
    autoApproveSpecPatches: false,
    resolveTemplate: resolveWorkflowTemplate,
    knownTemplates: knownTemplateRegistry,
    now,
  };
  function applySessionSettings(effective: EffectiveSettings): void {
    sessionServiceOptions.roundsConfig = effective.rounds;
    const defaultModelRef = effective.modelRef ?? options.defaultModelRef;
    if (defaultModelRef !== undefined) sessionServiceOptions.defaultModelRef = defaultModelRef;
    else delete sessionServiceOptions.defaultModelRef;
    if (effective.thinking !== undefined) sessionServiceOptions.defaultThinking = effective.thinking;
    else delete sessionServiceOptions.defaultThinking;
    sessionServiceOptions.defaultPermissionMode = effective.permissionMode;
    sessionServiceOptions.defaultCompactionThreshold = effective.compaction.threshold;
    sessionServiceOptions.defaultCommandTimeoutMs = effective.command.timeoutMs;
    if (effective.contextTokenBudget !== undefined) {
      sessionServiceOptions.contextTokenBudget = effective.contextTokenBudget;
    } else {
      delete sessionServiceOptions.contextTokenBudget;
    }
    if (effective.memory.enabled) sessionServiceOptions.roleMemory = roleMemory;
    else delete sessionServiceOptions.roleMemory;
    sessionServiceOptions.disableExec = effective.disableExec;
  }
  const initialSettingsSnapshot = settings.snapshot();
  applySessionSettings(
    initialSettingsSnapshot.valid ? initialSettingsSnapshot.settings : DEFAULT_EFFECTIVE_SETTINGS,
  );
  const sessionService = new SessionService(sessionServiceOptions);
  function refreshSessionSettings(): void {
    const snapshot = settings.snapshot();
    applySessionSettings(snapshot.valid ? snapshot.settings : DEFAULT_EFFECTIVE_SETTINGS);
  }
  function sessionRoleMemoryAttached(): boolean {
    return sessionServiceOptions.roleMemory !== undefined;
  }

  // -------------------------------------------------------------------------
  // SSE bridge
  // -------------------------------------------------------------------------
  const unsubscribeRunEvents = bridgeRunEvents({ broker, logger });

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
  const runDetail = createRunDetailService({
    owner,
    now,
    logger,
    sanitize,
    approvals,
    deletions,
    knownTemplates: knownTemplateRegistry,
    runDirOf,
    getEffectiveWorkflowSpec,
    isActiveRun: (runId) => activeRuns.has(runId),
  });
  const {
    readRunRecord,
    isPossiblyInterrupted,
    listRunSummaries,
    readRunSpec,
    getRunDetail,
    envelopeForRow,
    listRunEvents,
  } = runDetail;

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
    const runtimeSettings = settings.readStrict();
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
  ): ActiveTask {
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
    return task;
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
    const effectiveSettings = settings.readStrict();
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

  async function startSessionRound(input: {
    readonly sessionId: string;
    readonly message: string;
    readonly cliRound?: number;
    readonly cliRoundsMode?: 'up-to' | 'exact';
    readonly severeOnly?: boolean;
  }): Promise<StartedSessionRound> {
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
    const activeSettings = settings.readStrict();
    applySessionSettings(activeSettings);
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
    const task = registerTask(runId, 'session_round', controller, promise, input.sessionId);
    // Only answer 202 once the round has been accepted (run record persisted or
    // still running). Immediate pre-acceptance failures (lock/validation/hash)
    // reject before any run exists; surface them as a 4xx/5xx error envelope
    // instead of returning a runId that can never be fetched.
    let failure: { readonly error: unknown } | undefined;
    const settled = promise.then(
      () => undefined,
      (error) => {
        failure = { error };
      },
    );
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 0);
        const handle = timer as { unref?: () => void };
        handle.unref?.();
      }),
    ]);
    if (failure !== undefined && readRunRecord(runId) === undefined) {
      cleanupTask(task);
      throw failure.error;
    }
    void promise.catch(() => undefined);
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
    const effectiveSettings = settings.readStrict();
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
      ...(request.modelRef !== undefined ? { modelRef: request.modelRef } : {}),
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
    let promise: Promise<RunWorkflowResult>;
    try {
      const effectiveSettings = settings.readStrict();
      promise = resumeWorkflow({
        ...commonRunOptions(),
        runId,
        resumeValue,
        defaultModelRef: effectiveSettings.modelRef ?? options.defaultModelRef ?? 'default',
        signal: controller.signal,
        now,
      });
    } catch (error) {
      logger.error(
        `恢复运行失败：${runId}`,
        sanitize(error instanceof Error ? error.message : String(error)),
      );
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
    refreshSessionSettings,
    sessionRoleMemoryAttached,
    refreshWorkflows,
    getWorkflowFileErrors,
    getWorkflow,
    listWorkflows,
    getEffectiveWorkflowSpec,
    getKnownTemplates,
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
