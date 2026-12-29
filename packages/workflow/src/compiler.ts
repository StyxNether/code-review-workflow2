import { createHash } from 'node:crypto';
import { Annotation, Command, END, START, StateGraph, interrupt } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import { canonicalJson } from '@cra2/protocol';
import { BudgetExhaustedError } from './contracts.js';
import {
  compileCondition,
  evaluateCondition,
  type CompiledCondition,
  type ConditionState,
} from './conditions.js';
import { unwrapCheckpointerSaver, type WorkflowCheckpointer } from './checkpoint.js';
import {
  createInitialState,
  createReducer,
  assertJsonSerializable,
  mergeFindingsReducer,
  sumUsageReducer,
  validateStateUpdate,
  type FindingsState,
  type FixesState,
  type WorkflowState,
} from './state.js';
import {
  BUILTIN_STATE_KEYS,
  parseWorkflowSpec,
  resolveStateDeclarations,
  WorkflowSpecError,
  WorkflowSpecSchema,
  type NodeSpec,
  type ResolvedStateDeclaration,
  type WorkflowSpec,
} from './spec.js';

/** Framework-neutral node executor used by the compiler wrapper. */
export interface NodeExecutionInput {
  readonly node: NodeSpec;
  readonly spec: WorkflowSpec;
  readonly state: WorkflowState;
  /** LangGraph runnable config (kept opaque at the boundary). */
  readonly runtimeConfig: unknown;
}

export type NodeExecutor = (
  input: NodeExecutionInput,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

export interface CompileWorkflowOptions {
  /** SQLite-backed LangGraph checkpointer (see `createSqliteCheckpointer`). */
  readonly checkpointer?: WorkflowCheckpointer;
  /** Per-node executors keyed by node id, or a resolver function. */
  readonly executors?:
    | Readonly<Record<string, NodeExecutor>>
    | ((node: NodeSpec) => NodeExecutor | undefined);
  /** Fallback executor for nodes without a registered executor. */
  readonly defaultExecutor?: NodeExecutor;
  /** Registered templates (builtins + custom) for subworkflow/orchestration validation. */
  readonly knownTemplates?: Readonly<Record<string, WorkflowSpec>>;
}

export interface WorkflowInterrupt {
  readonly nodeId: string;
  readonly value: unknown;
}

export interface WorkflowGraphSnapshot {
  readonly values: WorkflowState;
  readonly next: readonly string[];
  readonly interrupted: boolean;
  readonly interrupts: readonly WorkflowInterrupt[];
}

export interface InvokeOptions {
  readonly threadId?: string;
  readonly signal?: AbortSignal;
}

export interface CompiledWorkflow {
  readonly spec: WorkflowSpec;
  readonly specHash: string;
  readonly mermaid: string;
  readonly stateDeclarations: ReadonlyMap<string, ResolvedStateDeclaration>;
  readonly conditions: readonly CompiledEdgeInfo[];
  readonly hasCheckpointer: boolean;
  invoke(input?: Record<string, unknown>, options?: InvokeOptions): Promise<WorkflowState>;
  /**
   * Continues a previously checkpointed thread with null input (no new input
   * writes), re-executing the interrupted/crashed super-step. Used by
   * `continueWorkflow`; pending interrupts are handled before calling this.
   */
  continue(threadId: string, options?: { signal?: AbortSignal }): Promise<WorkflowState>;
  resume(threadId: string, resume: unknown, options?: { signal?: AbortSignal }): Promise<WorkflowState>;
  getState(threadId: string): Promise<WorkflowGraphSnapshot>;
}

export interface CompiledEdgeInfo {
  readonly from: string;
  readonly to: string;
  readonly when?: string;
  readonly compiled: CompiledCondition;
}

// Internal structural types keep LangGraph generics out of the public API.
interface DynamicStateGraph {
  addNode(
    name: string,
    action: (state: Record<string, unknown>, config?: unknown) => Promise<Record<string, unknown>>,
  ): DynamicStateGraph;
  addEdge(from: string, to: string | string[]): DynamicStateGraph;
  addConditionalEdges(
    from: string,
    router: (state: Record<string, unknown>) => string,
  ): DynamicStateGraph;
  compile(options?: { checkpointer?: BaseCheckpointSaver | boolean }): DynamicCompiledGraph;
}

interface RawSnapshotTask {
  readonly name?: string;
  readonly interrupts?: ReadonlyArray<{ readonly value?: unknown }>;
}

interface RawSnapshot {
  readonly values?: Record<string, unknown>;
  readonly next?: readonly string[];
  readonly tasks?: readonly RawSnapshotTask[];
}

interface DynamicCompiledGraph {
  invoke(input: unknown, config?: Record<string, unknown>): Promise<Record<string, unknown>>;
  getState(config: Record<string, unknown>): Promise<RawSnapshot>;
}

/** Computes the deterministic SHA-256 spec hash over canonical JSON of the spec shape. */
export function computeSpecHash(spec: WorkflowSpec): string {
  // Hash only normalizes the schema shape; cross-workflow reference checks happen at compile/validate time.
  let normalized: WorkflowSpec;
  try {
    normalized = WorkflowSpecSchema.parse(spec);
  } catch (error) {
    throw new WorkflowSpecError([
      {
        path: '(root)',
        message: `Spec 形状无效：${error instanceof Error ? error.message : String(error)}`,
      },
    ]);
  }
  const digest = createHash('sha256')
    .update(canonicalJson(normalized as unknown as Record<string, unknown>))
    .digest('hex');
  return `sha256:${digest}`;
}

function escapeMermaidLabel(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/"/g, '#quot;').replace(/\r?\n/g, ' ');
}

function nodeMermaidLine(node: NodeSpec): string {
  const id = node.id;
  switch (node.type) {
    case 'agent':
      return `  ${id}["${id}<br/>agent · ${escapeMermaidLabel(node.role)}"]`;
    case 'tool':
      return `  ${id}[["${id}<br/>tool · ${escapeMermaidLabel(node.tool)}"]]`;
    case 'gate':
      return `  ${id}{"${id}<br/>gate · ${escapeMermaidLabel(node.condition)}"}`;
    case 'merge':
      return `  ${id}{{"${id}<br/>merge · ${escapeMermaidLabel(node.strategy)}"}}`;
    case 'human_approval':
      return `  ${id}(["${id}<br/>human_approval · ${escapeMermaidLabel(
        node.config?.approvalKind ?? 'manual',
      )}"])`;
    case 'subworkflow':
      return `  ${id}[("${id}<br/>subworkflow · ${escapeMermaidLabel(node.specRef)}")]`;
    case 'orchestrator':
      return `  ${id}[/"${id}<br/>orchestrator · ${escapeMermaidLabel(node.role)}"/]`;
  }
}

/**
 * Exports a deterministic mermaid `flowchart TD` matching the compiled graph.
 * Includes spec metadata comments (orchestration whitelist, state reducers).
 */
export function exportWorkflowMermaid(specInput: WorkflowSpec, specHash?: string): string {
  const spec = WorkflowSpecSchema.parse(specInput);
  const lines: string[] = [];
  lines.push(`%% crw2 workflow: ${spec.id}`);
  if (specHash !== undefined) lines.push(`%% specHash: ${specHash}`);
  if (spec.orchestration !== undefined) {
    const orch = spec.orchestration;
    lines.push(`%% orchestration.allowedTemplates: ${orch.allowedTemplates.join(', ') || '(none)'}`);
    lines.push(`%% orchestration.allowedNodeTypes: ${orch.allowedNodeTypes.join(', ') || '(none)'}`);
    lines.push(`%% orchestration.maxSteps: ${orch.maxSteps} maxDepth: ${orch.maxDepth}`);
  }
  const declarations = resolveStateDeclarations(spec);
  for (const key of [...declarations.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const declaration = declarations.get(key)!;
    lines.push(
      `%% state.${key}: reducer=${declaration.reducer.kind} type=${declaration.type}${
        declaration.builtin ? ' builtin' : ''
      }`,
    );
  }
  lines.push('flowchart TD');
  lines.push(`  __start__(["START"]) --> ${spec.entry}`);
  for (const node of spec.nodes) {
    lines.push(nodeMermaidLine(node));
  }
  const outgoing = new Set<string>();
  for (const edge of spec.edges) {
    outgoing.add(edge.from);
    const label = edge.when ?? edge.label;
    if (label !== undefined) {
      lines.push(`  ${edge.from} -->|"${escapeMermaidLabel(label)}"| ${edge.to}`);
    } else {
      lines.push(`  ${edge.from} --> ${edge.to}`);
    }
  }
  for (const node of spec.nodes) {
    if (node.type === 'human_approval' && node.onDeny !== undefined) {
      lines.push(`  ${node.id} -.->|"onDeny"| ${node.onDeny}`);
    }
    if (!outgoing.has(node.id) && node.type !== 'human_approval') {
      lines.push(`  ${node.id} --> __end__(["END"])`);
    }
  }
  lines.push('  __end__(["END"])');
  return `${lines.join('\n')}\n`;
}

function normalizeApprovalResume(value: unknown): 'approve' | 'deny' {
  if (value === 'approve' || value === 'deny') return value;
  if (value !== null && typeof value === 'object') {
    const decision = (value as { decision?: unknown }).decision;
    if (decision === 'approve' || decision === 'deny') return decision;
  }
  throw new Error(
    `human_approval 恢复值无效：期望 "approve" | "deny" 或 { decision }，收到 ${JSON.stringify(value)}`,
  );
}

function mergeFixesValues(values: readonly unknown[]): FixesState {
  const fixes = new Map<string, FixesState['fixes'][number]>();
  const deleted = new Set<string>();
  for (const value of values) {
    if (value === null || value === undefined) continue;
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new TypeError('merge(fixes): 输入必须是 { fixes: [...] } 对象');
    }
    const record = value as { fixes?: unknown; deleted?: unknown };
    if (Array.isArray(record.fixes)) {
      for (const item of record.fixes) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          throw new TypeError('merge(fixes): fix item 必须是对象');
        }
        const fix = item as FixesState['fixes'][number];
        if (typeof fix.finding_id !== 'string' || fix.finding_id.length === 0) {
          throw new TypeError('merge(fixes): fix item 缺少 finding_id');
        }
        fixes.set(fix.finding_id, fix);
      }
    }
    if (Array.isArray(record.deleted)) {
      for (const path of record.deleted) {
        if (typeof path === 'string') deleted.add(path);
      }
    }
  }
  const result: FixesState = { fixes: [...fixes.values()] };
  if (deleted.size > 0) result.deleted = [...deleted].sort();
  return result;
}

function mergeFindingsValues(values: readonly unknown[]): FindingsState {
  let accumulator: unknown = null;
  for (const value of values) {
    accumulator = mergeFindingsReducer(accumulator, value);
  }
  return accumulator === null
    ? { findings: [], summary: '' }
    : (accumulator as FindingsState);
}

function mergeUsageValues(values: readonly unknown[]): unknown {
  let accumulator: unknown = null;
  for (const value of values) {
    accumulator = sumUsageReducer(accumulator, value);
  }
  return accumulator;
}

function createDefaultExecutor(node: NodeSpec): NodeExecutor {
  switch (node.type) {
    case 'gate':
      return ({ state }) => {
        compileCondition(node.condition);
        evaluateCondition(compileCondition(node.condition), state as ConditionState);
        return {};
      };
    case 'merge':
      return ({ state }) => {
        if (node.outputs.length === 0) return {};
        if (node.strategy === 'findings') {
          const merged = mergeFindingsValues(node.inputs.map((key) => state[key] ?? null));
          const update: Record<string, unknown> = {};
          for (const output of node.outputs) update[output] = merged;
          return update;
        }
        if (node.strategy === 'usage') {
          const merged = mergeUsageValues(node.inputs.map((key) => state[key] ?? null));
          const update: Record<string, unknown> = {};
          for (const output of node.outputs) update[output] = merged;
          return update;
        }
        const merged = mergeFixesValues(node.inputs.map((key) => state[key] ?? null));
        const update: Record<string, unknown> = {};
        for (const output of node.outputs) update[output] = merged;
        return update;
      };
    case 'human_approval':
      return () => {
        const approvalKind = node.config?.approvalKind ?? 'manual';
        const payload: Record<string, unknown> = {
          kind: 'approval',
          approvalKind,
          nodeId: node.id,
          prompt: node.prompt,
        };
        if (node.onDeny !== undefined) payload.onDeny = node.onDeny;
        const resumeValue = interrupt(payload);
        const decision = normalizeApprovalResume(resumeValue);
        return { approvalDecision: decision };
      };
    default:
      return ({ node: target }) => {
        throw new Error(
          `节点 "${target.id}"（${target.type}）没有默认执行器，请通过 compileWorkflow 选项传入 executors["${target.id}"]`,
        );
      };
  }
}

/**
 * Compiles a validated workflow Spec into a LangGraph StateGraph with:
 * - declared state channels and deterministic reducers;
 * - named conditions / controlled expressions on conditional edges;
 * - parallel fan-out (unconditional multi-edges) and join via reducers;
 * - node wrapper validating updates against declared state keys;
 * - optional SqliteSaver checkpointer for interrupt/resume.
 */
export function compileWorkflow(
  input: unknown,
  options: CompileWorkflowOptions = {},
): CompiledWorkflow {
  const spec = parseWorkflowSpec(
    input,
    options.knownTemplates !== undefined ? { knownTemplates: options.knownTemplates } : {},
  );
  const specHash = computeSpecHash(spec);
  const declarations = resolveStateDeclarations(spec);
  const collisions = spec.nodes.filter((node) => declarations.has(node.id));
  if (collisions.length > 0) {
    throw new WorkflowSpecError(
      collisions.map((node) => ({
        path: `nodes[${spec.nodes.findIndex((candidate) => candidate.id === node.id)}].id`,
        message: `节点 id "${node.id}" 与 state key 同名；LangGraph 不允许节点名与状态通道同名，请重命名节点或 state key`,
      })),
    );
  }

  const channels: Record<string, unknown> = {};
  for (const [key, declaration] of declarations) {
    const reducer = createReducer(declaration.reducer);
    // No channel default: invoke() passes the full createInitialState() so
    // non-idempotent reducers (append/sumUsage) are applied exactly once.
    channels[key] = Annotation<unknown, unknown>({
      reducer: (left: unknown, right: unknown) => reducer(left, right),
    });
  }
  const stateAnnotation = Annotation.Root(channels as never);
  const GraphCtor = StateGraph as unknown as new (state: unknown) => DynamicStateGraph;
  let builder = new GraphCtor(stateAnnotation);

  const resolveExecutor = (node: NodeSpec): NodeExecutor => {
    if (options.executors !== undefined) {
      if (typeof options.executors === 'function') {
        const resolved = options.executors(node);
        if (resolved !== undefined) return resolved;
      } else if (Object.hasOwn(options.executors, node.id)) {
        const resolved = options.executors[node.id];
        if (resolved !== undefined) return resolved;
      }
    }
    if (options.defaultExecutor !== undefined) return options.defaultExecutor;
    return createDefaultExecutor(node);
  };

  const engineControlKeys = new Set<string>(BUILTIN_STATE_KEYS);
  for (const node of spec.nodes) {
    const executor = resolveExecutor(node);
    const nodeOutputKeys =
      'outputs' in node && Array.isArray(node.outputs) ? node.outputs : [];
    const allowedUpdateKeys = new Set<string>([...nodeOutputKeys, ...engineControlKeys]);
    builder = builder.addNode(node.id, async (state, runtimeConfig) => {
      const stateRecord = state as WorkflowState;
      const executions = Array.isArray(stateRecord._nodeExecutions)
        ? stateRecord._nodeExecutions.length
        : 0;
      if (
        spec.limits.maxNodeExecutions !== undefined &&
        executions + 1 > spec.limits.maxNodeExecutions
      ) {
        throw new BudgetExhaustedError(
          `节点执行次数超过上限 maxNodeExecutions=${spec.limits.maxNodeExecutions}（拦截节点 "${node.id}"）`,
        );
      }
      const isFixerNode = node.type === 'agent' && node.role === 'fixer';
      if (isFixerNode && spec.limits.maxFixRounds !== undefined) {
        const fixExecutions = Array.isArray(stateRecord._fixExecutions)
          ? stateRecord._fixExecutions.length
          : 0;
        if (fixExecutions + 1 > spec.limits.maxFixRounds) {
          throw new BudgetExhaustedError(
            `修复轮次超过上限 maxFixRounds=${spec.limits.maxFixRounds}（拦截节点 "${node.id}"）`,
          );
        }
      }
      const result = await executor({
        node,
        spec,
        state: stateRecord,
        runtimeConfig,
      });
      const update: Record<string, unknown> = { ...(result ?? {}) };
      for (const key of Object.keys(update)) {
        if (!allowedUpdateKeys.has(key)) {
          throw new Error(
            `节点 "${node.id}" 返回了未在 outputs 中声明的 key "${key}"（允许：${
              [...allowedUpdateKeys].join(', ') || '(无)'
            }）`,
          );
        }
      }
      validateStateUpdate(spec, update);
      update._nodeExecutions = [node.id];
      if (isFixerNode) update._fixExecutions = [node.id];
      validateStateUpdate(spec, update);
      return update;
    });
  }

  // Static edges (including parallel fan-out) and conditional routing groups.
  const conditionalEdges = new Map<
    string,
    Array<{ to: string; when: string; compiled: CompiledCondition }>
  >();
  const hasOutgoing = new Set<string>();
  for (const edge of spec.edges) {
    hasOutgoing.add(edge.from);
    if (edge.when === undefined) {
      builder = builder.addEdge(edge.from, edge.to);
    } else {
      const group = conditionalEdges.get(edge.from) ?? [];
      group.push({ to: edge.to, when: edge.when, compiled: compileCondition(edge.when) });
      conditionalEdges.set(edge.from, group);
    }
  }

  const nodesById = new Map(spec.nodes.map((node) => [node.id, node]));
  const routeGroups = new Map(conditionalEdges);
  for (const node of spec.nodes) {
    if (node.type === 'human_approval' && node.onDeny !== undefined && !routeGroups.has(node.id)) {
      routeGroups.set(node.id, []);
    }
  }
  const routedNodes = new Set<string>();
  for (const [from, routes] of routeGroups) {
    const sourceNode = nodesById.get(from);
    routedNodes.add(from);
    builder = builder.addConditionalEdges(from, (state) => {
      for (const route of routes) {
        if (evaluateCondition(route.compiled, state as ConditionState)) {
          return route.to;
        }
      }
      // human_approval onDeny fallback when no `denied` edge matched.
      if (
        sourceNode?.type === 'human_approval' &&
        sourceNode.onDeny !== undefined &&
        state.approvalDecision === 'deny'
      ) {
        return sourceNode.onDeny;
      }
      return END;
    });
  }

  for (const node of spec.nodes) {
    if (!hasOutgoing.has(node.id) && !routedNodes.has(node.id)) {
      builder = builder.addEdge(node.id, END);
    }
  }
  builder = builder.addEdge(START, spec.entry);

  const saver =
    options.checkpointer !== undefined
      ? (unwrapCheckpointerSaver(options.checkpointer) as BaseCheckpointSaver)
      : undefined;
  const compiled = builder.compile(saver !== undefined ? { checkpointer: saver } : {});

  const toWorkflowState = (raw: Record<string, unknown>): WorkflowState => {
    const { __interrupt__: _interrupt, ...rest } = raw;
    void _interrupt;
    assertJsonSerializable(rest, 'state');
    validateStateUpdate(spec, rest);
    return rest as WorkflowState;
  };

  const recursionLimit =
    spec.limits.maxSteps ??
    (spec.limits.maxNodeExecutions !== undefined
      ? Math.min(1000, spec.limits.maxNodeExecutions * 2 + 5)
      : 50);

  const baseConfig = (threadId: string | undefined, signal?: AbortSignal): Record<string, unknown> => {
    const config: Record<string, unknown> = { recursionLimit };
    if (signal !== undefined) config.signal = signal;
    if (saver !== undefined) {
      config.configurable = { thread_id: threadId ?? 'default' };
    }
    return config;
  };

  const compiledConditions: CompiledEdgeInfo[] = spec.edges
    .filter((edge): edge is typeof edge & { when: string } => edge.when !== undefined)
    .map((edge) => ({
      from: edge.from,
      to: edge.to,
      when: edge.when,
      compiled: compileCondition(edge.when),
    }));

  return {
    spec,
    specHash,
    mermaid: exportWorkflowMermaid(spec, specHash),
    stateDeclarations: declarations,
    hasCheckpointer: saver !== undefined,
    conditions: compiledConditions,
    async invoke(input = {}, invokeOptions = {}) {
      if (
        saver !== undefined &&
        (invokeOptions.threadId === undefined || invokeOptions.threadId.length === 0)
      ) {
        throw new Error('带 checkpointer 的 invoke 必须提供非空 threadId，避免不同运行共享检查点');
      }
      const initialState = createInitialState(spec, input);
      const result = await compiled.invoke(
        initialState,
        baseConfig(invokeOptions.threadId, invokeOptions.signal),
      );
      return toWorkflowState(result);
    },
    async continue(threadId, continueOptions = {}) {
      if (saver === undefined) {
        throw new Error('continue 需要 checkpointer：请用 compileWorkflow(spec, { checkpointer }) 编译');
      }
      if (threadId.length === 0) throw new Error('continue 需要非空 threadId');
      const result = await compiled.invoke(
        null as unknown,
        baseConfig(threadId, continueOptions.signal),
      );
      return toWorkflowState(result);
    },
    async resume(threadId, resumeValue, resumeOptions = {}) {
      if (saver === undefined) {
        throw new Error('resume 需要 checkpointer：请用 compileWorkflow(spec, { checkpointer }) 编译');
      }
      if (threadId.length === 0) throw new Error('resume 需要非空 threadId');
      const result = await compiled.invoke(
        new Command({ resume: resumeValue }) as unknown,
        baseConfig(threadId, resumeOptions.signal),
      );
      return toWorkflowState(result);
    },
    async getState(threadId) {
      if (saver === undefined) {
        throw new Error('getState 需要 checkpointer：请用 compileWorkflow(spec, { checkpointer }) 编译');
      }
      if (threadId.length === 0) throw new Error('getState 需要非空 threadId');
      const snapshot = await compiled.getState(baseConfig(threadId));
      const tasks = snapshot.tasks ?? [];
      const interrupts: WorkflowInterrupt[] = [];
      for (const task of tasks) {
        for (const item of task.interrupts ?? []) {
          interrupts.push({ nodeId: task.name ?? '', value: item.value });
        }
      }
      const values = (snapshot.values ?? {}) as Record<string, unknown>;
      return {
        values: toWorkflowState(values),
        next: snapshot.next ?? [],
        interrupted: interrupts.length > 0,
        interrupts,
      };
    },
  };
}

