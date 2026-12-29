import type { PlanItem, ToolKind, ToolResult } from '@cra2/protocol';
import type { z } from 'zod';
import type { EnvInput } from '../command/env.js';
import type { CommandRunner } from '../command/runner.js';
import type { ReadTracker } from '../files/read-tracker.js';
import type { MemoryPort } from '../memory/types.js';
import type { PatchJournalStore } from '../storage/patch-journal.js';
import type { SnapshotStore } from '../storage/snapshot-store.js';
import type { Workspace } from '../workspace/workspace.js';

export interface ToolContext {
  sessionId: string;
  runId?: string;
  turnId?: string;
  toolCallId?: string;
  workspace: Workspace;
  dataDir: string;
  tracker?: ReadTracker;
  snapshots?: SnapshotStore;
  patchJournals?: PatchJournalStore;
  commandRunner?: CommandRunner;
  /** Memory service port used by memory_search / remember tools. */
  memory?: MemoryPort;
  /** Current project id for project-scoped memory operations. */
  projectId?: string;
  /** Injected process environment for the default command runner. */
  env?: EnvInput;
  /** Timeout sources injected by the caller (settings + CRA2_EXEC_TIMEOUT). */
  timeoutSources?: {
    settingsTimeoutMs?: number;
    execTimeoutSeconds?: number;
  };
  signal?: AbortSignal;
  /** Runtime callback used by `update_plan` to publish plan changes. */
  updatePlan?: (items: PlanItem[]) => Promise<void> | void;
  /** Live command output callback (used for ephemeral tool.delta events). */
  onOutput?: (stream: 'stdout' | 'stderr', delta: string) => void;
}

/** Unified tool definition (Design §6.1). Permission checks happen before the handler. */
export interface ToolDef<A = unknown> {
  name: string;
  description: string;
  parameters: z.ZodType<A>;
  kind: ToolKind;
  handler(args: A, ctx: ToolContext): Promise<ToolResult>;
}

export function okResult(content: string, extra: Partial<ToolResult> = {}): ToolResult {
  return { ok: true, content, ...extra };
}

export function errorResult(message: string, extra: Partial<ToolResult> = {}): ToolResult {
  const content = message.startsWith('错误：') ? message : `错误：${message}`;
  return { ok: false, content, ...extra };
}

export interface ToolRegistry {
  register(tool: ToolDef<never> | ToolDef<unknown>): void;
  get(name: string): ToolDef<unknown> | undefined;
  has(name: string): boolean;
  list(): ToolDef<unknown>[];
  execute(name: string, rawArgs: unknown, ctx: ToolContext): Promise<ToolResult>;
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
    .join('; ');
}

/**
 * Registry with deterministic tool order and structured error handling: unknown
 * tools, schema failures and handler exceptions all become `错误：…` results.
 */
export function createToolRegistry(initial: readonly ToolDef<never>[] = []): ToolRegistry {
  const tools = new Map<string, ToolDef<unknown>>();
  const registry: ToolRegistry = {
    register(tool) {
      if (tools.has(tool.name)) {
        throw new Error(`工具已注册：${tool.name}`);
      }
      tools.set(tool.name, tool as unknown as ToolDef<unknown>);
    },
    get(name) {
      return tools.get(name);
    },
    has(name) {
      return tools.has(name);
    },
    list() {
      return [...tools.values()];
    },
    async execute(name, rawArgs, ctx) {
      const tool = tools.get(name);
      if (tool === undefined) {
        return errorResult(`未知工具：${name}`);
      }
      const parsed = tool.parameters.safeParse(rawArgs);
      if (!parsed.success) {
        return errorResult(`参数校验失败（${name}）：${formatIssues(parsed.error)}`);
      }
      try {
        const result = await tool.handler(parsed.data, ctx);
        if (typeof result.content !== 'string') {
          return errorResult(`工具 ${name} 返回了无效结果`);
        }
        return result;
      } catch (error) {
        return errorResult(`工具 ${name} 执行异常：${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
  for (const tool of initial) {
    registry.register(tool);
  }
  return registry;
}
