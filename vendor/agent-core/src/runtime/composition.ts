import type { PermissionRule } from '@cra2/protocol';
import {
  createSessionAgent,
  type AgentEvent,
  type SessionAgent,
  type SessionAgentDiagnostic,
} from '../agent/session-agent.js';
import type { EnvInput } from '../command/env.js';
import type { ConfigService } from '../config/service.js';
import { createContextManager, type ContextManager, type ContextManagerOptions } from '../context/manager.js';
import type { EnvironmentInput } from '../context/render.js';
import {
  createLlmSummarizer,
  type ContextSummarizer,
  type LlmSummarizerModelResolver,
} from '../context/summary.js';
import type { ChatModelPort } from '../llm/model.js';
import type { MemoryService } from '../memory/service.js';
import type { SessionMemoryExtractorPort } from '../memory/session-extract.js';
import {
  createPermissionEngine,
  type PermissionAuditEvent,
  type PermissionEngine,
} from '../permissions/engine.js';
import { createReviewRunner, type ReviewRunner, type ReviewRunnerOptions } from '../review/runner.js';
import {
  createSessionService,
  type SessionService,
  type SessionServiceOptions,
} from '../session/service.js';
import type { SessionStore } from '../session/store.js';
import type { SessionRecord } from '../session/types.js';
import type { Storage } from '../storage/index.js';
import type { Workspace } from '../workspace/workspace.js';

export interface RuntimeTimeoutSources {
  settingsTimeoutMs?: number;
  execTimeoutSeconds?: number;
}

type TimeoutSourceConfig = Pick<ConfigService, 'getExplicitCommandTimeoutMs' | 'getExecTimeoutSeconds'>;
interface ContextBudgetConfig {
  getMaxContextTokens(): number;
  /** Per-model budget resolver; undefined lets the manager fall back. */
  getModelBudget(modelRef: string): number | undefined;
}

/**
 * Resolves command timeout sources from the injected config (timeout priority:
 * `timeout_ms` > settings.command.timeoutMs > CRA2_EXEC_TIMEOUT×1000 > default).
 */
export function resolveTimeoutSources(config: TimeoutSourceConfig): RuntimeTimeoutSources {
  const settingsTimeoutMs = config.getExplicitCommandTimeoutMs();
  const execTimeoutSeconds = config.getExecTimeoutSeconds();
  return {
    ...(settingsTimeoutMs !== undefined ? { settingsTimeoutMs } : {}),
    ...(execTimeoutSeconds !== undefined ? { execTimeoutSeconds } : {}),
  };
}

export type RuntimeLlm = ChatModelPort | ((session: SessionRecord) => ChatModelPort);

export interface RuntimeSummarizerOptions {
  /** Fixed model port or per-session resolver (model switches apply per compaction). */
  llm: RuntimeLlm;
  sessions: Pick<SessionStore, 'getSession'>;
  timeoutMs?: number;
}

/**
 * Builds the LLM-backed archive summarizer shared by the server and CLI. When a
 * per-session resolver is given, the current session model is resolved at
 * compaction time so model switches apply to the next archive summary.
 */
export function createRuntimeLlmSummarizer(options: RuntimeSummarizerOptions): ContextSummarizer {
  const { llm } = options;
  const model: LlmSummarizerModelResolver =
    typeof llm === 'function'
      ? ({ sessionId }) => {
          const session = options.sessions.getSession(sessionId);
          return session === undefined ? undefined : llm(session);
        }
      : llm;
  return createLlmSummarizer({
    model,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
}

export interface RuntimeContextManagerOptions {
  storage: Pick<Storage, 'database' | 'sessions'>;
  config: ContextBudgetConfig;
  /** Compaction trigger fraction (or getter for live `settings.json` refresh). */
  compactionThreshold: number | (() => number);
  /** Test/fixture budget override (wins over model `context_window` metadata). */
  maxContextTokensOverride?: number;
  summarizer?: ContextSummarizer;
  onSummaryFallback?: ContextManagerOptions['onSummaryFallback'];
}

/** Creates the shared H1 ContextManager wiring (budget resolver + summarizer). */
export function createRuntimeContextManager(options: RuntimeContextManagerOptions): ContextManager {
  const override = options.maxContextTokensOverride;
  return createContextManager({
    database: options.storage.database,
    sessions: options.storage.sessions,
    maxContextTokens: override ?? options.config.getMaxContextTokens(),
    modelBudget:
      override !== undefined
        ? () => override
        : (modelRef: string) => options.config.getModelBudget(modelRef),
    compactionThreshold: options.compactionThreshold,
    ...(options.summarizer !== undefined ? { summarizer: options.summarizer } : {}),
    ...(options.onSummaryFallback !== undefined ? { onSummaryFallback: options.onSummaryFallback } : {}),
  });
}

export interface RuntimeSessionServiceOptions {
  storage: Pick<Storage, 'database' | 'sessions' | 'snapshots' | 'reviews'>;
  context: ContextManager;
  clock?: () => Date;
  memoryExtractor?: SessionMemoryExtractorPort;
  onMemoryExtractionError?: SessionServiceOptions['onMemoryExtractionError'];
}

/** Creates the shared SessionService wiring over the injected storage. */
export function createRuntimeSessionService(options: RuntimeSessionServiceOptions): SessionService {
  return createSessionService({
    database: options.storage.database,
    sessions: options.storage.sessions,
    snapshots: options.storage.snapshots,
    context: options.context,
    reviews: options.storage.reviews,
    clock: options.clock ?? options.storage.database.clock,
    ...(options.memoryExtractor !== undefined ? { memoryExtractor: options.memoryExtractor } : {}),
    ...(options.onMemoryExtractionError !== undefined
      ? { onMemoryExtractionError: options.onMemoryExtractionError }
      : {}),
  });
}

export type RuntimeReviewRunnerOptions = Omit<ReviewRunnerOptions, 'timeoutSources'> & {
  config: TimeoutSourceConfig;
};

/** Creates a ReviewRunner with timeout sources resolved from the shared config. */
export function createRuntimeReviewRunner(options: RuntimeReviewRunnerOptions): ReviewRunner {
  const { config, ...rest } = options;
  const timeoutSources = resolveTimeoutSources(config);
  return createReviewRunner({
    ...rest,
    ...(timeoutSources.settingsTimeoutMs !== undefined || timeoutSources.execTimeoutSeconds !== undefined
      ? { timeoutSources }
      : {}),
  });
}

export interface RuntimeSessionAgentOptions {
  sessionId: string;
  storage: Storage;
  context: ContextManager;
  config: ConfigService;
  workspace: Workspace;
  dataDir: string;
  llm: RuntimeLlm;
  env?: EnvInput;
  memory?: MemoryService;
  projectId?: string;
  /**
   * Custom permission factory (e.g. injected rules/approval timeout); when
   * provided it takes precedence and `rules`/`approvalTimeoutMs` are ignored.
   */
  createPermission?: (workspace: Workspace) => PermissionEngine;
  rules?: readonly PermissionRule[];
  approvalTimeoutMs?: number;
  /** Optional sink for engine-level permission audit events (allow/deny/approval). */
  onPermissionAudit?: (event: PermissionAuditEvent) => void;
  environment?: EnvironmentInput;
  eventSink?: (event: AgentEvent) => void;
  onDiagnostic?: (diagnostic: SessionAgentDiagnostic) => void;
  clock?: () => Date;
  maxRounds?: number;
}

export interface RuntimeSessionAgentBundle {
  agent: SessionAgent;
  permission: PermissionEngine;
}

/**
 * Creates the H1 SessionAgent with settings-driven memory/max-rounds,
 * current timeout sources and optional custom permission engine.
 */
export function createRuntimeSessionAgent(options: RuntimeSessionAgentOptions): RuntimeSessionAgentBundle {
  const settings = options.config.readSettings().settings;
  const clock = options.clock ?? options.storage.database.clock;
  const permission =
    options.createPermission !== undefined
      ? options.createPermission(options.workspace)
      : createPermissionEngine({
          store: options.storage.approvals,
          workspace: options.workspace,
          ...(options.rules !== undefined ? { rules: options.rules } : {}),
          ...(options.approvalTimeoutMs !== undefined
            ? { approvalTimeoutMs: options.approvalTimeoutMs }
            : {}),
          ...(options.onPermissionAudit !== undefined
            ? { audit: options.onPermissionAudit }
            : {}),
          clock,
        });
  const agent = createSessionAgent({
    sessionId: options.sessionId,
    storage: options.storage,
    context: options.context,
    permission,
    workspace: options.workspace,
    dataDir: options.dataDir,
    llm: options.llm,
    ...(settings.memory.enabled && options.memory !== undefined ? { memory: options.memory } : {}),
    ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    timeoutSources: resolveTimeoutSources(options.config),
    ...(options.environment !== undefined ? { environment: options.environment } : {}),
    maxRounds: options.maxRounds ?? settings.rounds.default,
    ...(options.eventSink !== undefined ? { eventSink: options.eventSink } : {}),
    ...(options.onDiagnostic !== undefined ? { onDiagnostic: options.onDiagnostic } : {}),
    clock,
  });
  return { agent, permission };
}

export interface RuntimeAgentCache<T extends { agent: SessionAgent }> {
  get(sessionId: string): T | undefined;
  getOrCreate(sessionId: string): T;
  remove(sessionId: string): boolean;
  clear(): void;
  values(): IterableIterator<T>;
}

/** Session-scoped agent cache shared by server runtime and embedding callers. */
export function createRuntimeAgentCache<T extends { agent: SessionAgent }>(
  factory: (sessionId: string) => T,
): RuntimeAgentCache<T> {
  const agents = new Map<string, T>();
  return {
    get(sessionId) {
      return agents.get(sessionId);
    },
    getOrCreate(sessionId) {
      const existing = agents.get(sessionId);
      if (existing !== undefined) {
        return existing;
      }
      const created = factory(sessionId);
      agents.set(sessionId, created);
      return created;
    },
    remove(sessionId) {
      return agents.delete(sessionId);
    },
    clear() {
      agents.clear();
    },
    values() {
      return agents.values();
    },
  };
}
