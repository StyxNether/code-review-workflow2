import path from 'node:path';
import type { ContextBuilder } from '../context/builder.js';
import { buildRequest, compactHistory, fingerprint } from '../context/builder.js';
import {
  createConfigService,
  type ConfigService,
  type EnvVarWriterPort,
  type ResolvedModel,
} from '../config/service.js';
import { createModel as createLlmModel, type ChatModelPort } from '../llm/model.js';
import { probe, type ProbeResult } from '../llm/probe.js';
import {
  listProviderModels as fetchProviderModels,
  type ListProviderModelsOptions,
} from '../llm/provider-models.js';
import { createMemoryService, type MemoryService, type MemoryServiceOptions } from '../memory/service.js';
import { createMemoryStore } from '../memory/store.js';
import type { MemoryStore } from '../memory/types.js';
import {
  createPermissionEngine,
  type PermissionEngine,
  type PermissionEngineOptions,
} from '../permissions/engine.js';
import type { ApprovalStore as ApprovalStorePort } from '../storage/approval-store.js';
import {
  createStorage,
  openStorageDatabase,
  type Storage,
  type StorageOptions,
} from '../storage/index.js';
import { createBuiltinTools } from '../tools/builtin.js';
import { createToolExecutor, type ToolExecutor } from '../tools/executor.js';
import { createToolRegistry, type ToolRegistry } from '../tools/types.js';
import { createWorkspace, type Workspace } from '../workspace/workspace.js';
import type { TaskRuntime, TaskRuntimeOptions } from './contracts.js';
import { createTaskRuntime } from './task-runtime.js';

export interface CoreOptions {
  /** Data root directory (H1: CRA2_HOME/~/.cra2; H2 passes its own directory). */
  appHome: string;
  /** Environment variable prefix (default CRA2). */
  envPrefix?: string;
  /** Injected environment (core never reads process.env globally). */
  env?: Record<string, string | undefined>;
  clock?: () => Date;
  fetch?: typeof fetch;
  /** Optional OS-level env persistence hooks for env-stored API keys (server/CLI). */
  envWriter?: EnvVarWriterPort;
  /** Run startup recovery when opening storage (default true; CLI passes false while a server is live). */
  recoverOnOpen?: boolean;
  /** Optional storage factory override (H2 may inject its own SQLite adapter). */
  storage?: SqliteStorageFactory;
  /** Observability sink for best-effort session artifact cleanup failures. */
  onArtifactCleanupError?: StorageOptions['onArtifactCleanupError'];
}

export type PermissionEngineFactory = (
  options?: Omit<PermissionEngineOptions, 'store' | 'clock'> & { store?: ApprovalStorePort },
) => PermissionEngine;

export interface SqliteStorageFactory {
  openStorageDatabase: typeof openStorageDatabase;
  createStorage: typeof createStorage;
  /** Open a storage instance for the default dataDir or an override. */
  open(options?: Partial<StorageOptions>): Storage;
  /** Default storage opened by createCore. */
  current: Storage;
}

export interface CoreMemoryPort {
  store: MemoryStore;
  createService(
    options?: Omit<MemoryServiceOptions, 'database' | 'store' | 'appHome' | 'clock'> & {
      appHome?: string;
      clock?: () => Date;
    },
  ): MemoryService;
}

/** CoreRuntimePort v1 (Design §19.1) implemented by core only. */
export interface CoreRuntime {
  config: ConfigService;
  llm: {
    createModel(resolved: ResolvedModel): ChatModelPort;
    probe(resolved: ResolvedModel): Promise<ProbeResult>;
    listProviderModels(
      resolved: ResolvedModel,
      options?: Omit<ListProviderModelsOptions, 'fetch'>,
    ): Promise<string[]>;
  };
  tools: {
    registry: ToolRegistry;
    workspaceFactory(root: string): Workspace;
    executor: ToolExecutor;
  };
  permission: PermissionEngineFactory;
  memory: CoreMemoryPort;
  storage: SqliteStorageFactory;
  context: ContextBuilder;
  createTaskRuntime(options: TaskRuntimeOptions): TaskRuntime;
  close(): Promise<void>;
}

/** Public contract alias consumed by H2 (same type is re-exported at the package root). */
export type CoreRuntimePort = CoreRuntime;

/**
 * Creates the reusable core runtime facade (Design §19.1): config, LLM,
 * tools, permissions, memory, storage, pure context helper and the generic
 * TaskRuntime factory. H1's SessionAgent/ReviewRunner build on the same core.
 */
export async function createCore(options: CoreOptions): Promise<CoreRuntime> {
  const { appHome } = options;
  if (appHome.trim() === '' || !path.isAbsolute(appHome)) {
    throw new Error(`appHome 必须是非空绝对路径，得到：${appHome}`);
  }
  const clock = options.clock ?? (() => new Date());
  const config = createConfigService({
    appHome,
    ...(options.envPrefix !== undefined ? { envPrefix: options.envPrefix } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.envWriter !== undefined ? { envWriter: options.envWriter } : {}),
    clock,
  });
  const configuredDataDir = config.paths.dataDir;
  const storageFactory: SqliteStorageFactory =
    options.storage ??
    (() => {
      const open = (overrides: Partial<StorageOptions> = {}): Storage =>
        createStorage({
          dataDir: configuredDataDir,
          clock,
          ...(options.recoverOnOpen !== undefined ? { recoverOnOpen: options.recoverOnOpen } : {}),
          ...(options.onArtifactCleanupError !== undefined
            ? { onArtifactCleanupError: options.onArtifactCleanupError }
            : {}),
          ...overrides,
        });
      return {
        openStorageDatabase,
        createStorage,
        open,
        current: open(),
      };
    })();
  const storage = storageFactory.current;
  const dataDir = storage.database.dataDir;
  const registry = createToolRegistry(createBuiltinTools());
  const executor = createToolExecutor();
  const memoryStore = createMemoryStore(storage.database);

  const permissionFactory: PermissionEngineFactory = (engineOptions = {}) => {
    const { store, ...rest } = engineOptions;
    return createPermissionEngine({
      ...rest,
      store: store ?? storage.approvals,
      clock,
    });
  };

  const memoryPort: CoreMemoryPort = {
    store: memoryStore,
    createService(serviceOptions = {}) {
      const { appHome: serviceAppHome, clock: serviceClock, ...rest } = serviceOptions;
      return createMemoryService({
        ...rest,
        database: storage.database,
        store: memoryStore,
        appHome: serviceAppHome ?? appHome,
        clock: serviceClock ?? clock,
      });
    },
  };

  const context: ContextBuilder = { buildRequest, compact: compactHistory, fingerprint };

  const runtime: CoreRuntime = {
    config,
    llm: {
      createModel(resolved) {
        return createLlmModel(resolved, {
          ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        });
      },
      probe(resolved) {
        return probe(resolved, {
          ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        });
      },
      listProviderModels(resolved, listOptions = {}) {
        return fetchProviderModels(resolved, {
          ...listOptions,
          ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        });
      },
    },
    tools: {
      registry,
      workspaceFactory(root) {
        return createWorkspace({ root, dataDir, appHome });
      },
      executor,
    },
    permission: permissionFactory,
    memory: memoryPort,
    storage: storageFactory,
    context,
    createTaskRuntime(taskOptions) {
      return createTaskRuntime({
        ...taskOptions,
        tools: taskOptions.tools ?? registry.list(),
        storage: taskOptions.storage ?? storageFactory,
        context: taskOptions.context ?? context,
        dataDir: taskOptions.dataDir ?? dataDir,
        executor: taskOptions.executor ?? executor,
        ...(taskOptions.env !== undefined
          ? { env: taskOptions.env }
          : options.env !== undefined
            ? { env: options.env }
            : {}),
      });
    },
    async close() {
      storage.close();
    },
  };
  return runtime;
}
