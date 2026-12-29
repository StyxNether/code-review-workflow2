import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { IsoDateTimeSchema } from '@cra2/protocol';
import { getBuiltinTemplate } from './templates.js';
import {
  parseWorkflowSpec,
  resolveStateDeclarations,
  type RoleSpec,
  type WorkflowSpec,
} from './spec.js';
import { computeBlockingCount } from './contracts.js';
import {
  findLatestVersionLocation,
  runWorkflow,
  type RunWorkflowOptions,
  type RunWorkflowResult,
  type SeedFileVersion,
} from './engine.js';
import {
  RUN_ID_PATTERN,
  SESSION_ID_PATTERN,
  RunRecordSchema,
  assertSessionId,
  generateRunId,
  generateSessionId,
  readJsonFileSafe,
  writeFileAtomic,
  writeJsonAtomic,
  type RunRecord,
} from './records.js';
import {
  resolveRoundSettings,
  resolveRoundsConfig,
  validateCliRoundRounds,
  RoundsValidationError,
  type RoundsConfig,
  type RoundsMode,
} from './rounds.js';
import { VersionStore, type SeededVersionSpec } from './staging.js';
import { RunLockConflictError, RunLockService } from './persistence.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import type { CoreRuntimePort, ToolDefinition } from './core-port.js';
import type { MemoryNodeHooks, UserApprovalProvider } from './runtime.js';
import type { PlanApprovalPolicy } from './plans.js';
import type { RoleMemoryService } from './memory.js';
import type { ChildRunRequest, ChildRunResult } from './runtime.js';
import type { WorkflowEventType } from './event-types.js';
import { RUN_STATUSES } from './state.js';

/**
 * Chat sessions (Design §11): every round is a complete Run of the
 * `chat-session` template with its own RunRecord, WorkLogs and child runs.
 * The orchestrator node keeps session context (`contextKey = sessionId:nodeId`)
 * and session-scoped role memory; versions continue across rounds; settings
 * and version start are restored by `resumeSession`.
 */

export const SESSION_ROUND_INTENTS = ['code', 'review', 'review_fix', 'ask', 'unknown'] as const;
export type SessionRoundIntent = (typeof SESSION_ROUND_INTENTS)[number];

export const SESSION_ROUND_SOURCES = [
  'cli',
  'message',
  'session',
  'config',
  'builtin',
  'intent',
] as const;
export type SessionRoundSource = (typeof SESSION_ROUND_SOURCES)[number];

export const SessionRoundsSettingsSchema = z.strictObject({
  maxIterations: z.number().int().min(0).max(20),
  roundsMode: z.enum(['up-to', 'exact']),
});

export const SessionSettingsSchema = z.strictObject({
  rounds: SessionRoundsSettingsSchema.optional(),
  severeOnly: z.boolean().optional(),
  modelRef: z.string().min(1).optional(),
  disableExec: z.boolean().optional(),
  roundsConfig: z
    .strictObject({
      default: z.number().int().min(0).max(20),
      limit: z.number().int().min(0).max(20),
    })
    .optional(),
  projectId: z.string().min(1).optional(),
});
export type SessionSettings = z.infer<typeof SessionSettingsSchema>;

export const SessionRoundRecordSchema = z.strictObject({
  roundNo: z.number().int().min(1),
  runId: z.string().regex(RUN_ID_PATTERN),
  intent: z.enum(SESSION_ROUND_INTENTS),
  status: z.enum(RUN_STATUSES),
  message: z.string(),
  reply: z.string(),
  selectedWorkflow: z.string().min(1),
  selectionReason: z.string().min(1),
  baseVersion: z.string().min(1).optional(),
  latestVersion: z.string().min(1).optional(),
  latestVersionRunId: z.string().regex(RUN_ID_PATTERN).optional(),
  parentRunId: z.string().regex(RUN_ID_PATTERN).optional(),
  degraded: z.boolean().optional(),
  degradationReason: z.string().optional(),
  maxIterations: z.number().int().min(0).max(20),
  roundsMode: z.enum(['up-to', 'exact']),
  roundsSource: z.enum(SESSION_ROUND_SOURCES).optional(),
  roundsModeSource: z.enum(SESSION_ROUND_SOURCES).optional(),
  clampedFrom: z.number().int().min(0).optional(),
  severeOnly: z.boolean(),
  blockingCount: z.number().int().nonnegative().optional(),
  planKind: z.string().min(1).optional(),
  planStatus: z.string().min(1).optional(),
  planRecordId: z.string().min(1).optional(),
  specHash: z.string().min(1).optional(),
  error: z.string().min(1).optional(),
  startedAt: IsoDateTimeSchema,
  finishedAt: IsoDateTimeSchema,
});
export type SessionRoundRecord = z.infer<typeof SessionRoundRecordSchema>;

export const SessionLatestVersionSchema = z.strictObject({
  versionName: z.string().min(1),
  runId: z.string().regex(RUN_ID_PATTERN),
  fingerprint: z.string().min(1),
  versionNo: z.number().int().nullable().optional(),
});
export type SessionLatestVersion = z.infer<typeof SessionLatestVersionSchema>;

export const SessionRecordSchema = z.strictObject({
  recordVersion: z.literal(1),
  id: z.string().regex(SESSION_ID_PATTERN),
  status: z.enum(['active', 'closed']),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
  settings: SessionSettingsSchema,
  latestVersion: SessionLatestVersionSchema.optional(),
  rounds: z.array(SessionRoundRecordSchema),
  totalUsage: z
    .strictObject({
      calls: z.number().int().nonnegative().optional(),
      inputTokens: z.number().int().nonnegative().optional(),
      outputTokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

export type SessionErrorCode =
  | 'not_found'
  | 'exists'
  | 'corrupt'
  | 'hash_mismatch'
  | 'invalid_settings'
  | 'conflict';

export class SessionError extends Error {
  readonly code: SessionErrorCode;
  constructor(code: SessionErrorCode, message: string) {
    super(message);
    this.name = 'SessionError';
    this.code = code;
  }
}

interface SessionDbRow {
  id: string;
  status: string;
  latest_version: string | null;
  settings_json: string;
  record_json: string;
  created_at: string;
  updated_at: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getSessionRow(
  owner: SqliteConnectionOwner,
  sessionId: string,
): SessionDbRow | undefined {
  return owner
    .prepare('SELECT * FROM sessions WHERE id = ?')
    .get(sessionId) as SessionDbRow | undefined;
}

function upsertSessionRow(owner: SqliteConnectionOwner, record: SessionRecord): void {
  owner
    .prepare(
      `INSERT INTO sessions
        (id, status, latest_version, settings_json, record_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         latest_version = excluded.latest_version,
         settings_json = excluded.settings_json,
         record_json = excluded.record_json,
         updated_at = excluded.updated_at`,
    )
    .run(
      record.id,
      record.status,
      record.latestVersion?.versionName ?? null,
      JSON.stringify(record.settings),
      JSON.stringify(record),
      record.createdAt,
      record.updatedAt,
    );
}

export interface SessionServiceOptions {
  readonly owner: SqliteConnectionOwner;
  readonly core: CoreRuntimePort;
  readonly runsRoot: string;
  readonly sessionsRoot?: string;
  readonly roleMemory?: RoleMemoryService;
  readonly memoryHooks?: MemoryNodeHooks;
  readonly projectId?: string;
  readonly defaultModelRef?: string;
  readonly defaultThinking?: string;
  readonly defaultPermissionMode?: 'ask' | 'auto' | 'full';
  readonly defaultCompactionThreshold?: number;
  readonly defaultCommandTimeoutMs?: number;
  readonly contextTokenBudget?: number;
  readonly interactionMode?: 'interactive' | 'non_interactive';
  readonly approvalProvider?: UserApprovalProvider;
  readonly planApprovalPolicy?: PlanApprovalPolicy;
  readonly autoApprovePlans?: boolean;
  readonly autoApproveApprovals?: boolean;
  readonly specPatchApprovalPolicy?: PlanApprovalPolicy;
  readonly autoApproveSpecPatches?: boolean;
  readonly toolOverrides?: Readonly<Record<string, NonNullable<ToolDefinition['execute']>>>;
  readonly disableExec?: boolean;
  readonly roundsConfig?: RoundsConfig | unknown;
  readonly maxIterations?: number;
  readonly roundsMode?: RoundsMode;
  readonly severeOnly?: boolean;
  readonly resolveRole?: (roleId: string) => RoleSpec | undefined;
  readonly resolveTemplate?: (id: string) => WorkflowSpec | undefined;
  readonly knownTemplates?: Readonly<Record<string, WorkflowSpec>>;
  readonly executeChildRun?: (request: ChildRunRequest) => Promise<ChildRunResult>;
  readonly emitEvent?: (type: WorkflowEventType, data?: unknown) => void;
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
}

export interface CreateSessionOptions {
  readonly sessionId?: string;
  readonly maxIterations?: number;
  readonly roundsMode?: RoundsMode;
  readonly severeOnly?: boolean;
  readonly modelRef?: string;
  readonly disableExec?: boolean;
  readonly roundsConfig?: RoundsConfig | unknown;
}

export interface SessionResumeState {
  readonly session: SessionRecord;
  readonly settings: SessionSettings;
  readonly latestVersion?: SessionLatestVersion;
  readonly lastRunId?: string;
  readonly rounds: readonly SessionRoundRecord[];
  readonly memory: {
    readonly sessionId: string;
    readonly projectId?: string;
    readonly roleMemoryAttached: boolean;
  };
  readonly runs: readonly {
    readonly runId: string;
    readonly roundNo: number;
    readonly status: string;
    readonly intent: SessionRoundIntent;
    readonly runDir: string;
  }[];
}

export interface RunRoundOptions {
  readonly sessionId?: string;
  readonly message: string;
  /** CLI round override, strictly 0–10 (out of range is a parameter error). */
  readonly cliRound?: number;
  readonly cliRoundsMode?: RoundsMode;
  readonly severeOnly?: boolean;
  readonly roundsConfig?: RoundsConfig | unknown;
  readonly runId?: string;
  /** Per-round cancellation signal (Web cancel); combined with the service-level signal. */
  readonly signal?: AbortSignal;
  /** Initial code files seeded as `code_base` in the first round (`chat -f`). */
  readonly seedFiles?: readonly SeedFileVersion[];
  /** Per-round thinking override (CLI `--thinking`). */
  readonly thinking?: string;
  /** Per-round model override (CLI `--model`/`--provider`). */
  readonly modelRef?: string;
  /** Per-round disable-exec override (CLI `--no-exec`). */
  readonly disableExec?: boolean;
  /** Per-round session workflow Spec override (CLI `chat --spec`). */
  readonly spec?: WorkflowSpec;
}

export interface SessionRoundResult {
  readonly session: SessionRecord;
  readonly round: SessionRoundRecord;
  readonly run: RunWorkflowResult;
  readonly runRecord?: RunRecord;
  readonly reply: string;
  readonly intent: SessionRoundIntent;
}

function validateSettingInt(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new SessionError(
      'invalid_settings',
      `会话 ${name} 必须是 ${min}–${max} 的整数，收到 ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * Session record/projection store + multi-round orchestrator runner.
 * SQLite `sessions` is the authority; `sessions/<id>/session.json` and
 * `session.md` are readable projections refreshed on every save.
 */
export class SessionService {
  readonly owner: SqliteConnectionOwner;
  readonly runsRoot: string;
  readonly sessionsRoot: string;
  private readonly core: CoreRuntimePort;
  private readonly options: SessionServiceOptions;
  private readonly now: () => Date;
  private readonly chatSpec: WorkflowSpec;
  private readonly roundsConfig: RoundsConfig;

  constructor(options: SessionServiceOptions) {
    this.options = options;
    this.owner = options.owner;
    this.core = options.core;
    this.runsRoot = path.resolve(options.runsRoot);
    this.sessionsRoot = path.resolve(
      options.sessionsRoot ?? path.join(path.dirname(this.runsRoot), 'sessions'),
    );
    this.now = options.now ?? (() => new Date());
    this.chatSpec = parseWorkflowSpec(getBuiltinTemplate('chat-session'));
    let config: RoundsConfig;
    try {
      config = resolveRoundsConfig(options.roundsConfig);
    } catch (error) {
      if (error instanceof RoundsValidationError) {
        throw new SessionError('invalid_settings', error.message);
      }
      throw error;
    }
    this.roundsConfig = config;
  }

  private sessionDir(sessionId: string): string {
    return path.join(this.sessionsRoot, sessionId);
  }

  private sessionJsonPath(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), 'session.json');
  }

  private renderSessionMarkdown(record: SessionRecord): string {
    const lines: string[] = [
      `# 会话 ${record.id}`,
      '',
      `- 状态：${record.status}`,
      `- 创建：${record.createdAt}`,
      `- 更新：${record.updatedAt}`,
      `- 轮次：${record.rounds.length}`,
      `- 最新版本：${record.latestVersion?.versionName ?? '无'}`,
      '',
      '## 轮次',
      '',
    ];
    for (const round of record.rounds) {
      lines.push(
        `- 第 ${round.roundNo} 轮 [${round.intent}] ${round.status} (run ${round.runId})`,
        `  - 用户：${round.message.slice(0, 200)}`,
        `  - 回复：${round.reply.slice(0, 300)}`,
        `  - 工作流：${round.selectedWorkflow}（${round.selectionReason}）`,
        `  - 轮次设置：${round.maxIterations} / ${round.roundsMode}${
          round.baseVersion !== undefined ? `，起点版本 ${round.baseVersion}` : ''
        }${round.latestVersion !== undefined ? `，终点版本 ${round.latestVersion}` : ''}`,
      );
    }
    lines.push('');
    return lines.join('\n');
  }

  /** Persists a session record to SQLite (authority) and JSON/Markdown projections. */
  saveSession(record: SessionRecord): SessionRecord {
    const validated = SessionRecordSchema.parse(record);
    const dir = this.sessionDir(validated.id);
    fs.mkdirSync(dir, { recursive: true });
    // SQLite is the commit authority; session.json/session.md are idempotent
    // projections written afterwards (repaired on the next save if needed).
    upsertSessionRow(this.owner, validated);
    writeJsonAtomic(this.sessionJsonPath(validated.id), validated);
    writeFileAtomic(path.join(dir, 'session.md'), this.renderSessionMarkdown(validated));
    return validated;
  }

  /** Reads a session from the SQLite index or the session.json projection. */
  readSession(sessionId: string): SessionRecord | undefined {
    assertSessionId(sessionId);
    const row = getSessionRow(this.owner, sessionId);
    let needsRepair = row === undefined;
    if (row !== undefined) {
      try {
        const parsed = SessionRecordSchema.safeParse(JSON.parse(row.record_json));
        if (parsed.success) return parsed.data;
      } catch {
        // fall through to the file projection
      }
      needsRepair = true;
    }
    const fileRead = readJsonFileSafe<unknown>(this.sessionJsonPath(sessionId));
    if (fileRead.ok) {
      const parsed = SessionRecordSchema.safeParse(fileRead.data);
      if (parsed.success) {
        if (needsRepair) upsertSessionRow(this.owner, parsed.data);
        return parsed.data;
      }
    }
    if (row !== undefined) {
      throw new SessionError('corrupt', `会话 ${sessionId} 的记录损坏`);
    }
    return undefined;
  }

  /** Lists sessions ordered by last update (newest first). */
  listSessions(): SessionRecord[] {
    const rows = this.owner
      .prepare('SELECT * FROM sessions ORDER BY updated_at DESC, id DESC')
      .all() as SessionDbRow[];
    const sessions = new Map<string, SessionRecord>();
    for (const row of rows) {
      try {
        const parsed = SessionRecordSchema.safeParse(JSON.parse(row.record_json));
        if (parsed.success) sessions.set(parsed.data.id, parsed.data);
      } catch {
        // fall through to file projection below
      }
    }
    if (fs.existsSync(this.sessionsRoot)) {
      for (const entry of fs.readdirSync(this.sessionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || sessions.has(entry.name)) continue;
        if (!SESSION_ID_PATTERN.test(entry.name)) continue;
        const fileRead = readJsonFileSafe<unknown>(this.sessionJsonPath(entry.name));
        if (!fileRead.ok) continue;
        const parsed = SessionRecordSchema.safeParse(fileRead.data);
        if (parsed.success) sessions.set(parsed.data.id, parsed.data);
      }
    }
    return [...sessions.values()].sort((left, right) => {
      if (left.updatedAt !== right.updatedAt) return left.updatedAt < right.updatedAt ? 1 : -1;
      return left.id < right.id ? 1 : left.id > right.id ? -1 : 0;
    });
  }

  /** Creates and persists a new session (or fails when the id already exists). */
  createSession(options: CreateSessionOptions = {}): SessionRecord {
    const nowIso = this.now().toISOString();
    const sessionId = options.sessionId ?? generateSessionId(this.now());
    assertSessionId(sessionId);
    if (this.readSession(sessionId) !== undefined) {
      throw new SessionError('exists', `会话 ${sessionId} 已存在`);
    }
    let config: RoundsConfig | undefined;
    if (options.roundsConfig !== undefined) {
      try {
        config = resolveRoundsConfig(options.roundsConfig);
      } catch (error) {
        if (error instanceof RoundsValidationError) {
          throw new SessionError('invalid_settings', error.message);
        }
        throw error;
      }
    }
    const settings: SessionSettings = {};
    if (options.maxIterations !== undefined || options.roundsMode !== undefined) {
      const maxIterations = validateSettingInt(
        options.maxIterations ?? 3,
        'maxIterations',
        0,
        20,
      );
      const roundsMode = options.roundsMode ?? 'up-to';
      if (roundsMode !== 'up-to' && roundsMode !== 'exact') {
        throw new SessionError('invalid_settings', `无效的 roundsMode：${JSON.stringify(roundsMode)}`);
      }
      settings.rounds = { maxIterations, roundsMode };
    }
    if (options.severeOnly !== undefined) settings.severeOnly = options.severeOnly === true;
    if (options.modelRef !== undefined) settings.modelRef = options.modelRef;
    if (options.disableExec !== undefined) settings.disableExec = options.disableExec === true;
    if (config !== undefined) settings.roundsConfig = config;
    if (this.options.projectId !== undefined) settings.projectId = this.options.projectId;
    const record = SessionRecordSchema.parse({
      recordVersion: 1,
      id: sessionId,
      status: 'active',
      createdAt: nowIso,
      updatedAt: nowIso,
      settings,
      rounds: [],
    });
    return this.saveSession(record);
  }

  /**
   * Restores a session for `chat --resume`: settings, version start and memory
   * index scope, verifying the latest version's manifest hash first.
   */
  resumeSession(sessionId: string): SessionResumeState {
    const session = this.readSession(sessionId);
    if (session === undefined) {
      throw new SessionError('not_found', `会话不存在：${sessionId}`);
    }
    if (session.latestVersion !== undefined) {
      const sourceRunDir = path.join(this.runsRoot, session.latestVersion.runId);
      const store = new VersionStore({
        runDir: sourceRunDir,
        runId: session.latestVersion.runId,
        owner: this.owner,
        now: this.now,
      });
      let read: ReturnType<VersionStore['readVersion']>;
      try {
        read = store.readVersion(session.latestVersion.versionName);
      } catch (error) {
        throw new SessionError(
          'hash_mismatch',
          `会话 ${sessionId} 版本起点校验失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (read === undefined) {
        throw new SessionError(
          'hash_mismatch',
          `会话 ${sessionId} 的最新版本 ${session.latestVersion.versionName} 缺失`,
        );
      }
      if (read.manifest.fingerprint !== session.latestVersion.fingerprint) {
        throw new SessionError(
          'hash_mismatch',
          `会话 ${sessionId} 的最新版本 ${session.latestVersion.versionName} 指纹不一致`,
        );
      }
    }
    const lastRound = session.rounds[session.rounds.length - 1];
    return {
      session,
      settings: session.settings,
      ...(session.latestVersion !== undefined ? { latestVersion: session.latestVersion } : {}),
      ...(lastRound !== undefined ? { lastRunId: lastRound.runId } : {}),
      rounds: session.rounds,
      memory: {
        sessionId: session.id,
        ...(session.settings.projectId !== undefined
          ? { projectId: session.settings.projectId }
          : {}),
        roleMemoryAttached: this.options.roleMemory !== undefined,
      },
      runs: session.rounds.map((round) => ({
        runId: round.runId,
        roundNo: round.roundNo,
        status: round.status,
        intent: round.intent,
        runDir: path.join(this.runsRoot, round.runId),
      })),
    };
  }

  private buildSeedVersions(
    base: SessionLatestVersion | undefined,
  ): SeededVersionSpec[] {
    if (base === undefined) return [];
    const sourceRunDir = path.join(this.runsRoot, base.runId);
    if (!fs.existsSync(sourceRunDir)) {
      throw new SessionError(
        'hash_mismatch',
        `会话版本起点来源 run ${base.runId} 不存在`,
      );
    }
    const store = new VersionStore({
      runDir: sourceRunDir,
      runId: base.runId,
      owner: this.owner,
      now: this.now,
    });
    let read: ReturnType<VersionStore['readVersion']>;
    try {
      read = store.readVersion(base.versionName);
    } catch (error) {
      throw new SessionError(
        'hash_mismatch',
        `会话版本起点校验失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (read === undefined) {
      throw new SessionError('hash_mismatch', `会话版本起点 ${base.versionName} 缺失`);
    }
    if (read.manifest.fingerprint !== base.fingerprint) {
      throw new SessionError(
        'hash_mismatch',
        `会话版本起点 ${base.versionName} 指纹不一致`,
      );
    }
    const seeds: SeededVersionSpec[] = [
      {
        sourceRunDir,
        sourceVersion: base.versionName,
        targetName: base.versionName,
      },
    ];
    if (base.versionName !== 'code_base') {
      seeds.push({
        sourceRunDir,
        sourceVersion: base.versionName,
        targetName: 'code_base',
      });
    }
    return seeds;
  }

  private buildRunOptions(input: {
    readonly spec: WorkflowSpec;
    readonly runId: string;
    readonly sessionId: string;
    readonly parentRunId?: string;
    readonly kind: string;
    readonly runInput: Record<string, unknown>;
    readonly seedVersions: readonly SeededVersionSpec[];
    readonly seedFiles?: readonly SeedFileVersion[];
    readonly modelRef?: string;
    readonly thinking?: string;
    readonly disableExec?: boolean;
    readonly projectId?: string;
    readonly signal?: AbortSignal;
  }): RunWorkflowOptions {
    const options = this.options;
    const extra: Record<string, unknown> = {};
    if (options.roleMemory !== undefined) extra.roleMemory = options.roleMemory;
    if (options.memoryHooks !== undefined) extra.memoryHooks = options.memoryHooks;
    const effectiveThinking = input.thinking ?? options.defaultThinking;
    if (effectiveThinking !== undefined) {
      extra.defaultThinking = effectiveThinking;
    }
    if (options.defaultPermissionMode !== undefined) {
      extra.defaultPermissionMode = options.defaultPermissionMode;
    }
    if (options.defaultCompactionThreshold !== undefined) {
      extra.defaultCompactionThreshold = options.defaultCompactionThreshold;
    }
    if (options.defaultCommandTimeoutMs !== undefined) {
      extra.defaultCommandTimeoutMs = options.defaultCommandTimeoutMs;
    }
    if (options.contextTokenBudget !== undefined) {
      extra.contextTokenBudget = options.contextTokenBudget;
    }
    if (options.toolOverrides !== undefined) extra.toolOverrides = options.toolOverrides;
    if (options.interactionMode !== undefined) extra.interactionMode = options.interactionMode;
    if (options.approvalProvider !== undefined) extra.approvalProvider = options.approvalProvider;
    if (options.planApprovalPolicy !== undefined) {
      extra.planApprovalPolicy = options.planApprovalPolicy;
    }
    if (options.autoApprovePlans !== undefined) extra.autoApprovePlans = options.autoApprovePlans;
    if (options.autoApproveApprovals !== undefined) {
      extra.autoApproveApprovals = options.autoApproveApprovals;
    }
    if (options.specPatchApprovalPolicy !== undefined) {
      extra.specPatchApprovalPolicy = options.specPatchApprovalPolicy;
    }
    if (options.autoApproveSpecPatches !== undefined) {
      extra.autoApproveSpecPatches = options.autoApproveSpecPatches;
    }
    if (options.resolveRole !== undefined) extra.resolveRole = options.resolveRole;
    if (options.resolveTemplate !== undefined) extra.resolveTemplate = options.resolveTemplate;
    if (options.knownTemplates !== undefined) extra.knownTemplates = options.knownTemplates;
    if (options.executeChildRun !== undefined) extra.executeChildRun = options.executeChildRun;
    if (options.emitEvent !== undefined) extra.emitEvent = options.emitEvent;
    if (input.signal !== undefined && options.signal !== undefined) {
      extra.signal = AbortSignal.any([options.signal, input.signal]);
    } else if (input.signal !== undefined) {
      extra.signal = input.signal;
    } else if (options.signal !== undefined) {
      extra.signal = options.signal;
    }
    return {
      owner: this.owner,
      core: this.core,
      runsRoot: this.runsRoot,
      spec: input.spec,
      runId: input.runId,
      kind: input.kind,
      sessionId: input.sessionId,
      ...(input.parentRunId !== undefined ? { parentRunId: input.parentRunId } : {}),
      input: input.runInput,
      ...(input.seedVersions.length > 0 ? { seedVersions: input.seedVersions } : {}),
      ...(input.seedFiles !== undefined && input.seedFiles.length > 0
        ? { seedFiles: input.seedFiles }
        : {}),
      ...(input.modelRef !== undefined ? { defaultModelRef: input.modelRef } : {}),
      ...(input.disableExec !== undefined ? { disableExec: input.disableExec } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...extra,
      now: this.now,
    } as RunWorkflowOptions;
  }

  /**
   * Runs one session round as a complete Run of the `chat-session` template.
   * Restores/updates session settings, seeds cross-round version numbering,
   * records the route/selection/version endpoints and appends the round record.
   */
  async runRound(options: RunRoundOptions): Promise<SessionRoundResult> {
    if (typeof options.message !== 'string' || options.message.trim().length === 0) {
      throw new SessionError('invalid_settings', '会话消息不能为空');
    }
    let cliRound: number | undefined;
    if (options.cliRound !== undefined) {
      try {
        cliRound = validateCliRoundRounds(options.cliRound);
      } catch (error) {
        if (error instanceof RoundsValidationError) {
          throw new SessionError('invalid_settings', error.message);
        }
        throw error;
      }
    }
    if (
      options.cliRoundsMode !== undefined &&
      options.cliRoundsMode !== 'up-to' &&
      options.cliRoundsMode !== 'exact'
    ) {
      throw new SessionError(
        'invalid_settings',
        `无效的 roundsMode：${JSON.stringify(options.cliRoundsMode)}`,
      );
    }
    if (options.sessionId === undefined) {
      return this.runRoundLocked(options, cliRound);
    }
    assertSessionId(options.sessionId);
    const locks = new RunLockService(this.owner, this.now);
    const lockKey = `session:${options.sessionId}`;
    const lockOwnerId = `session-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      locks.acquire(lockKey, lockOwnerId);
    } catch (error) {
      if (error instanceof RunLockConflictError) {
        throw new SessionError('conflict', `会话 ${options.sessionId} 正在运行另一轮`);
      }
      throw error;
    }
    const heartbeat = setInterval(() => {
      try {
        locks.renew(lockKey, lockOwnerId);
      } catch {
        // Renewal failures are non-fatal; the lock is still released below.
      }
    }, 60_000);
    const timer = heartbeat as { unref?: () => void };
    timer.unref?.();
    try {
      return await this.runRoundLocked(options, cliRound);
    } finally {
      clearInterval(heartbeat);
      locks.release(lockKey, lockOwnerId);
    }
  }

  private async runRoundLocked(
    options: RunRoundOptions,
    cliRound: number | undefined,
  ): Promise<SessionRoundResult> {
    let session: SessionRecord;
    if (options.sessionId === undefined) {
      let initialConfig: RoundsConfig;
      try {
        initialConfig = resolveRoundsConfig(options.roundsConfig ?? this.roundsConfig);
      } catch (error) {
        if (error instanceof RoundsValidationError) {
          throw new SessionError('invalid_settings', error.message);
        }
        throw error;
      }
      session = this.createSession({
        ...(options.severeOnly !== undefined ? { severeOnly: options.severeOnly } : {}),
        ...(this.options.maxIterations !== undefined
          ? { maxIterations: this.options.maxIterations }
          : {}),
        ...(this.options.roundsMode !== undefined ? { roundsMode: this.options.roundsMode } : {}),
        ...(this.options.defaultModelRef !== undefined
          ? { modelRef: this.options.defaultModelRef }
          : {}),
        ...(this.options.disableExec !== undefined ? { disableExec: this.options.disableExec } : {}),
        roundsConfig: initialConfig,
      });
    } else {
      const existing = this.readSession(options.sessionId);
      if (existing === undefined) {
        throw new SessionError('not_found', `会话不存在：${options.sessionId}`);
      }
      session = existing;
    }
    let config: RoundsConfig;
    try {
      config = resolveRoundsConfig(
        options.roundsConfig ?? session.settings.roundsConfig ?? this.roundsConfig,
      );
    } catch (error) {
      if (error instanceof RoundsValidationError) {
        throw new SessionError('invalid_settings', error.message);
      }
      throw error;
    }

    const now = this.now();
    const nowIso = now.toISOString();
    const roundNo = session.rounds.length + 1;
    const base = session.latestVersion;
    const seedVersions = this.buildSeedVersions(base);
    const seedFiles = base === undefined ? options.seedFiles : undefined;
    const initialSeedName =
      seedFiles !== undefined && seedFiles.length > 0 ? seedFiles[0]!.targetName : undefined;
    const sessionRounds = session.settings.rounds;
    const severeOnly = options.severeOnly === true || session.settings.severeOnly === true;
    const baseline = resolveRoundSettings({
      ...(cliRound !== undefined ? { cliRound } : {}),
      ...(options.cliRoundsMode !== undefined ? { cliRoundsMode: options.cliRoundsMode } : {}),
      ...(sessionRounds !== undefined
        ? { sessionRound: sessionRounds.maxIterations, sessionRoundsMode: sessionRounds.roundsMode }
        : {}),
      config,
    });
    const roundContext: Record<string, unknown> = {
      ...(cliRound !== undefined ? { cliRound } : {}),
      ...(options.cliRoundsMode !== undefined ? { cliRoundsMode: options.cliRoundsMode } : {}),
      ...(sessionRounds !== undefined
        ? {
            sessionRound: sessionRounds.maxIterations,
            sessionRoundsMode: sessionRounds.roundsMode,
          }
        : {}),
      config: { default: config.default, limit: config.limit },
    };
    const chatSpec = options.spec ?? this.chatSpec;
    const chatDeclarations = resolveStateDeclarations(chatSpec);
    const runInput: Record<string, unknown> = {};
    if (chatDeclarations.has('user_message')) runInput.user_message = options.message;
    if (chatDeclarations.has('requirement')) runInput.requirement = options.message;
    if (chatDeclarations.has('input_kind')) {
      runInput.input_kind = base !== undefined || initialSeedName !== undefined ? 'existing' : 'requirement';
    }
    if (chatDeclarations.has('round_context')) runInput.round_context = roundContext;
    if (chatDeclarations.has('maxIterations')) runInput.maxIterations = baseline.rounds;
    if (chatDeclarations.has('roundsMode')) runInput.roundsMode = baseline.roundsMode;
    if (chatDeclarations.has('severeOnly')) runInput.severeOnly = severeOnly;
    if (chatDeclarations.has('code_ref')) {
      if (base !== undefined) {
        runInput.code_ref = {
          kind: 'version',
          ref: base.versionName,
          sha256: base.fingerprint,
        };
      } else if (initialSeedName !== undefined) {
        runInput.code_ref = { kind: 'version', ref: initialSeedName };
      }
    }
    const runId = options.runId ?? generateRunId(now);
    const previousRound = session.rounds[session.rounds.length - 1];
    const modelRef =
      options.modelRef ?? session.settings.modelRef ?? this.options.defaultModelRef;
    const disableExec =
      options.disableExec !== undefined
        ? options.disableExec
        : session.settings.disableExec !== undefined
          ? session.settings.disableExec
          : this.options.disableExec;
    const projectId = session.settings.projectId ?? this.options.projectId;
    const run = await runWorkflow(
      this.buildRunOptions({
        spec: chatSpec,
        runId,
        sessionId: session.id,
        ...(previousRound !== undefined ? { parentRunId: previousRound.runId } : {}),
        kind: 'session_round',
        runInput,
        seedVersions,
        ...(seedFiles !== undefined && seedFiles.length > 0 ? { seedFiles } : {}),
        ...(modelRef !== undefined ? { modelRef } : {}),
        ...(options.thinking !== undefined ? { thinking: options.thinking } : {}),
        ...(disableExec !== undefined ? { disableExec } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      }),
    );

    const runRecordRead = readJsonFileSafe<unknown>(path.join(run.runDir, 'run.json'));
    let runRecord: RunRecord | undefined;
    if (runRecordRead.ok) {
      const parsedRecord = RunRecordSchema.safeParse(runRecordRead.data);
      if (parsedRecord.success) runRecord = parsedRecord.data;
    }
    const state = run.state as Record<string, unknown>;
    const route = isRecord(state.orchestrator_route) ? state.orchestrator_route : undefined;
    const routeIntent = route?.intent;
    const intent: SessionRoundIntent =
      routeIntent === 'code' ||
      routeIntent === 'review' ||
      routeIntent === 'review_fix' ||
      routeIntent === 'ask'
        ? routeIntent
        : 'unknown';
    const resolution = isRecord(state.round_resolution) ? state.round_resolution : undefined;
    const effectiveRounds =
      typeof state.maxIterations === 'number' ? state.maxIterations : baseline.rounds;
    const effectiveRoundsMode: RoundsMode =
      state.roundsMode === 'exact'
        ? 'exact'
        : state.roundsMode === 'up-to'
          ? 'up-to'
          : baseline.roundsMode;
    const degraded = route?.degraded === true;
    const degradationReason =
      typeof route?.degradation_reason === 'string' ? route.degradation_reason : undefined;
    const planResult = isRecord(route?.plan_result) ? route.plan_result : undefined;
    const planRejected = route?.plan_rejected === true;
    let selectedWorkflow = 'none';
    let selectionReason = 'no_route';
    if (route?.plan_handled === true) {
      if (planRejected) {
        selectedWorkflow = 'none';
        selectionReason = `plan_rejected:${typeof route.plan_reason === 'string' ? route.plan_reason : 'rejected'}`;
      } else {
        const planKind =
          typeof route.plan_kind === 'string'
            ? route.plan_kind
            : typeof planResult?.kind === 'string'
              ? planResult.kind
              : 'plan';
        selectedWorkflow = `plan:${planKind}`;
        selectionReason = `plan_${String(route.plan_status ?? 'executed')}:${String(planResult?.planRecordId ?? '')}`;
      }
    } else if (intent === 'code' || intent === 'review_fix') {
      selectedWorkflow = 'review-fix-loop';
      selectionReason =
        intent === 'code'
          ? 'intent:code → review-fix-loop（需求输入）'
          : 'intent:review_fix → review-fix-loop（exact/轮次）';
    } else if (intent === 'review') {
      selectedWorkflow = 'single-review';
      selectionReason = 'intent:review → single-review';
    } else if (intent === 'ask') {
      selectedWorkflow = 'none';
      selectionReason = degraded ? 'degraded_to_ask' : 'ask_reply';
    }
    const planChildState =
      planResult !== undefined && isRecord(planResult.childState)
        ? planResult.childState
        : undefined;
    const findingsState =
      planChildState !== undefined && isRecord(planChildState.review_result)
        ? planChildState.review_result
        : isRecord(state.review_result)
          ? state.review_result
          : undefined;
    const findingList =
      findingsState !== undefined && Array.isArray(findingsState.findings)
        ? (findingsState.findings as Array<{ severity: '严重' | '一般' | '建议' }>)
        : undefined;
    const findingCount = findingList?.length ?? 0;
    let roundBlockingCount: number | undefined;
    if (planChildState !== undefined && typeof planChildState.blockingCount === 'number') {
      // A plan child's own blockingCount is authoritative even when its state
      // carries no review_result (custom plan nodes); do not fall back to 0.
      roundBlockingCount = planChildState.blockingCount;
    } else if (findingList !== undefined) {
      roundBlockingCount = computeBlockingCount(findingList, severeOnly);
    } else if (typeof state.blockingCount === 'number') {
      roundBlockingCount = state.blockingCount;
    }
    let reply =
      typeof route?.reply === 'string' && route.reply.length > 0 ? route.reply : '';
    if (reply.length === 0) {
      if (intent === 'code' || intent === 'review' || intent === 'review_fix') {
        reply = `本轮 ${intent} 结束（status=${run.status}，findings=${findingCount}，versions=${run.versions.length}）`;
      } else {
        reply = run.error?.message ?? `本轮结束（status=${run.status}）`;
      }
    }
    const latestLocation = findLatestVersionLocation(this.owner, this.runsRoot, run.runId);
    let nextLatest: SessionLatestVersion | undefined;
    if (latestLocation !== undefined) {
      nextLatest = {
        versionName: latestLocation.versionName,
        runId: latestLocation.runId,
        fingerprint: latestLocation.fingerprint,
        versionNo: latestLocation.versionNo,
      };
    } else if (base !== undefined) {
      nextLatest = base;
    } else if (initialSeedName !== undefined) {
      const seeded = run.versions.find((version) => version.versionName === initialSeedName);
      if (seeded !== undefined) {
        nextLatest = {
          versionName: seeded.versionName,
          runId: run.runId,
          fingerprint: seeded.fingerprint,
          versionNo: seeded.versionNo,
        };
      }
    }
    const roundRecord = SessionRoundRecordSchema.parse({
      roundNo,
      runId: run.runId,
      intent,
      status: run.status,
      message: options.message,
      reply,
      selectedWorkflow,
      selectionReason,
      ...(base !== undefined ? { baseVersion: base.versionName } : {}),
      ...(nextLatest !== undefined
        ? { latestVersion: nextLatest.versionName, latestVersionRunId: nextLatest.runId }
        : {}),
      ...(previousRound !== undefined ? { parentRunId: previousRound.runId } : {}),
      ...(degraded ? { degraded: true } : {}),
      ...(degradationReason !== undefined ? { degradationReason } : {}),
      maxIterations: effectiveRounds,
      roundsMode: effectiveRoundsMode,
      ...(typeof resolution?.roundsSource === 'string' &&
      (resolution.roundsSource as string) !== ''
        ? { roundsSource: resolution.roundsSource as SessionRoundSource }
        : {}),
      ...(typeof resolution?.roundsModeSource === 'string' &&
      (resolution.roundsModeSource as string) !== ''
        ? { roundsModeSource: resolution.roundsModeSource as SessionRoundSource }
        : {}),
      ...(typeof resolution?.clampedFrom === 'number'
        ? { clampedFrom: resolution.clampedFrom }
        : {}),
      severeOnly,
      ...(roundBlockingCount !== undefined ? { blockingCount: roundBlockingCount } : {}),
      ...(typeof route?.plan_kind === 'string'
        ? { planKind: route.plan_kind }
        : typeof planResult?.kind === 'string'
          ? { planKind: planResult.kind }
          : {}),
      ...(typeof route?.plan_status === 'string'
        ? { planStatus: route.plan_status }
        : typeof planResult?.status === 'string'
          ? { planStatus: planResult.status }
          : {}),
      ...(typeof planResult?.planRecordId === 'string'
        ? { planRecordId: planResult.planRecordId }
        : {}),
      specHash: run.specHash,
      ...(run.error !== undefined
        ? { error: `${run.error.code}: ${run.error.message}` }
        : {}),
      startedAt: runRecord?.startedAt ?? nowIso,
      finishedAt: runRecord?.finishedAt ?? this.now().toISOString(),
    });
    const usageTotals = isRecord(state.usage) ? state.usage : undefined;
    const previousUsage = session.totalUsage ?? {};
    const totalUsage =
      usageTotals !== undefined && typeof usageTotals.calls === 'number'
        ? {
            calls: (previousUsage.calls ?? 0) + usageTotals.calls,
            inputTokens:
              (previousUsage.inputTokens ?? 0) +
              (typeof usageTotals.inputTokens === 'number' ? usageTotals.inputTokens : 0),
            outputTokens:
              (previousUsage.outputTokens ?? 0) +
              (typeof usageTotals.outputTokens === 'number' ? usageTotals.outputTokens : 0),
          }
        : session.totalUsage;
    const updatedSession = SessionRecordSchema.parse({
      ...session,
      updatedAt: this.now().toISOString(),
      settings: {
        ...session.settings,
        severeOnly,
        rounds: { maxIterations: effectiveRounds, roundsMode: effectiveRoundsMode },
        roundsConfig: { default: config.default, limit: config.limit },
        ...(options.modelRef !== undefined ? { modelRef: options.modelRef } : {}),
        ...(options.disableExec !== undefined ? { disableExec: options.disableExec } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
      },
      ...(nextLatest !== undefined ? { latestVersion: nextLatest } : {}),
      rounds: [...session.rounds, roundRecord],
      ...(totalUsage !== undefined ? { totalUsage } : {}),
    });
    const saved = this.saveSession(updatedSession);
    return {
      session: saved,
      round: roundRecord,
      run,
      ...(runRecord !== undefined ? { runRecord } : {}),
      reply,
      intent,
    };
  }
}
