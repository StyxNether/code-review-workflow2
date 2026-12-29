import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import {
  BUILTIN_TEMPLATES,
  getBuiltinTemplate,
} from './templates.js';
import {
  NODE_TYPES,
  parseWorkflowSpec,
  type NodeSpec,
  type RoleSpec,
  type StateKeySpec,
  type WorkflowSpec,
} from './spec.js';
import { computeSpecHash, exportWorkflowMermaid } from './compiler.js';
import { BudgetExhaustedError, CrashSignalError, NodeExecutionError } from './contracts.js';
import { CappedBudget, type BudgetPort, type BudgetLimits } from './persistence.js';
import type { SeededVersionSpec } from './staging.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import type { ApprovalDecisionValue, ApprovalService } from './persistence.js';
import { generateRunId, readStateSnapshotSafe } from './records.js';
import { validateWorkflowSpec, IDENTIFIER_PATTERN } from './spec.js';

/**
 * Restricted dynamic planning (Design §5.7): plans are Zod discriminated
 * unions that only reference the Spec's orchestration whitelist. Approved plans
 * are materialized into an immutable child Spec snapshot with its own
 * specHash + parent provenance and executed as a bounded child run; the
 * running graph is never modified.
 */

const RationaleSchema = z.string().min(1, 'rationale 不能为空').max(2000);

export const TemplateParamsSchema = z.strictObject({
  requirement: z.string().optional(),
  /** Model-provided rounds follow the message-extraction clamp ceiling (10). */
  maxIterations: z.number().int().min(0).max(10).optional(),
  roundsMode: z.enum(['up-to', 'exact']).optional(),
  severeOnly: z.boolean().optional(),
});
export type TemplateParams = z.infer<typeof TemplateParamsSchema>;

export const PlanBudgetSchema = z.strictObject({
  maxTokens: z.number().int().positive().optional(),
  maxToolRounds: z.number().int().positive().optional(),
  maxNodeExecutions: z.number().int().positive().optional(),
});
export type PlanBudget = z.infer<typeof PlanBudgetSchema>;

export const PlannedNodeRefSchema = z.strictObject({
  ref: z.string().min(1, 'PlannedNodeRef.ref 不能为空'),
  id: z.string().regex(IDENTIFIER_PATTERN, '计划节点 id 格式无效').optional(),
  type: z.enum(NODE_TYPES),
  role: z.string().min(1).optional(),
});
export type PlannedNodeRef = z.infer<typeof PlannedNodeRefSchema>;

export const PlannedEdgeSchema = z.strictObject({
  from: z.string().min(1),
  to: z.string().min(1),
  when: z.string().min(1).optional(),
});
export type PlannedEdge = z.infer<typeof PlannedEdgeSchema>;

export const OrchestratorPlanSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('run_template'),
    template: z.string().min(1),
    params: TemplateParamsSchema.optional(),
    rationale: RationaleSchema,
  }),
  z.strictObject({
    kind: z.literal('run_nodes'),
    nodes: z.array(PlannedNodeRefSchema).min(1),
    edges: z.array(PlannedEdgeSchema),
    budget: PlanBudgetSchema.optional(),
    rationale: RationaleSchema,
  }),
  z.strictObject({ kind: z.literal('ask'), reply: z.string().min(1) }),
  z.strictObject({ kind: z.literal('finish'), reply: z.string().min(1) }),
]);
export type OrchestratorPlan = z.infer<typeof OrchestratorPlanSchema>;

export const OrchestratorRouteSchema = z
  .strictObject({
    intent: z.enum(['code', 'review', 'review_fix', 'ask']),
    /** Message-extracted round count; clamped to 10 by the round resolver. */
    round: z.number().int().min(0).optional(),
    rounds_mode: z.enum(['up-to', 'exact']).optional(),
    /** Legacy camelCase alias accepted for compatibility with route prompts. */
    roundsMode: z.enum(['up-to', 'exact']).optional(),
    reply: z.string(),
    plan: OrchestratorPlanSchema.optional(),
  })
  .superRefine((route, ctx) => {
    if (
      route.rounds_mode !== undefined &&
      route.roundsMode !== undefined &&
      route.rounds_mode !== route.roundsMode
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['rounds_mode'],
        message: `rounds_mode=${route.rounds_mode} 与 roundsMode=${route.roundsMode} 冲突`,
      });
    }
  });
export type OrchestratorRoute = z.infer<typeof OrchestratorRouteSchema>;

export interface PlanValidationResult {
  readonly ok: boolean;
  readonly value?: OrchestratorPlan;
  readonly errors: readonly string[];
}

function findTemplateForRef(
  ref: string,
  resolveTemplate: (id: string) => WorkflowSpec | undefined,
): { readonly template: WorkflowSpec; readonly node: NodeSpec } | undefined {
  const separator = ref.indexOf(':');
  if (separator <= 0 || separator === ref.length - 1) return undefined;
  const templateId = ref.slice(0, separator);
  const nodeId = ref.slice(separator + 1);
  const template = resolveTemplate(templateId);
  const node = template?.nodes.find((candidate) => candidate.id === nodeId);
  if (template === undefined || node === undefined) return undefined;
  return { template, node };
}

function findCycle(edges: ReadonlyArray<{ readonly from: string; readonly to: string }>, nodes: readonly string[]): string[] | undefined {
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge.to);
    adjacency.set(edge.from, list);
  }
  const state = new Map<string, 'visiting' | 'visited'>();
  const stack: string[] = [];
  const visit = (node: string): string[] | undefined => {
    state.set(node, 'visiting');
    stack.push(node);
    for (const next of adjacency.get(node) ?? []) {
      if (state.get(next) === 'visiting') return [...stack.slice(stack.indexOf(next)), next];
      if (state.get(next) === undefined) {
        const cycle = visit(next);
        if (cycle !== undefined) return cycle;
      }
    }
    stack.pop();
    state.set(node, 'visited');
    return undefined;
  };
  for (const node of nodes) {
    if (state.get(node) === undefined) {
      const cycle = visit(node);
      if (cycle !== undefined) return cycle;
    }
  }
  return undefined;
}

/**
 * Validates a plan against the parent Spec's orchestration whitelist: Zod
 * discriminated union, allowed templates/nodes/types, step/cycle limits and
 * plan budget ceilings. Never executes anything.
 */
export function validateOrchestratorPlan(
  input: unknown,
  parentSpec: WorkflowSpec,
  options: {
    readonly maxPlanSteps?: number;
    readonly resolveTemplate?: (id: string) => WorkflowSpec | undefined;
  } = {},
): PlanValidationResult {
  const orchestration = parentSpec.orchestration;
  if (orchestration === undefined) {
    return { ok: false, errors: ['Spec 未声明 orchestration 白名单，禁止动态计划'] };
  }
  const parsed = OrchestratorPlanSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map(
        (issue) => `plan.${issue.path.join('.') || '(root)'}: ${issue.message}`,
      ),
    };
  }
  const plan = parsed.data;
  const errors: string[] = [];
  const resolveTemplate = options.resolveTemplate ?? ((id: string) => getBuiltinTemplate(id));
  const maxSteps = Math.min(
    orchestration.maxSteps,
    options.maxPlanSteps !== undefined ? options.maxPlanSteps : Number.MAX_SAFE_INTEGER,
  );
  if (plan.kind === 'ask' || plan.kind === 'finish') return { ok: true, value: plan, errors };
  if (plan.kind === 'run_template') {
    if (!orchestration.allowedTemplates.includes(plan.template)) {
      errors.push(
        `模板 "${plan.template}" 不在 orchestration.allowedTemplates 白名单（${orchestration.allowedTemplates.join(', ') || '空'}）`,
      );
    } else {
      const template = resolveTemplate(plan.template);
      if (template === undefined) {
        errors.push(`模板 "${plan.template}" 未注册或不可解析`);
      } else if (template.nodes.length > maxSteps) {
        errors.push(
          `模板 "${plan.template}" 含 ${template.nodes.length} 个节点，超过 maxSteps=${maxSteps}`,
        );
      }
    }
    return { ok: errors.length === 0, ...(errors.length === 0 ? { value: plan } : {}), errors };
  }
  // run_nodes
  if (plan.nodes.length > maxSteps) {
    errors.push(`计划节点数 ${plan.nodes.length} 超过 maxSteps=${maxSteps}`);
  }
  const plannedIds: string[] = [];
  const allowedRefs = new Map(orchestration.allowedNodes.map((entry) => [entry.ref, entry]));
  plan.nodes.forEach((planned, index) => {
    const allowed = allowedRefs.get(planned.ref);
    if (allowed === undefined) {
      errors.push(
        `plan.nodes[${index}].ref "${planned.ref}" 不在 orchestration.allowedNodes 白名单`,
      );
    } else {
      if (allowed.type !== planned.type) {
        errors.push(
          `plan.nodes[${index}].type "${planned.type}" 与白名单节点类型 "${allowed.type}" 不一致`,
        );
      }
      if (allowed.role !== undefined && planned.role !== undefined && allowed.role !== planned.role) {
        errors.push(
          `plan.nodes[${index}].role "${planned.role}" 与白名单角色 "${allowed.role}" 不一致`,
        );
      }
    }
    if (!orchestration.allowedNodeTypes.includes(planned.type)) {
      errors.push(
        `plan.nodes[${index}].type "${planned.type}" 不在 allowedNodeTypes（${orchestration.allowedNodeTypes.join(', ')}）`,
      );
    }
    const resolved = findTemplateForRef(planned.ref, resolveTemplate);
    if (resolved === undefined) {
      errors.push(`plan.nodes[${index}].ref "${planned.ref}" 无法解析为已注册模板节点`);
    } else if (resolved.node.type !== planned.type) {
      errors.push(
        `plan.nodes[${index}].type "${planned.type}" 与引用节点实际类型 "${resolved.node.type}" 不一致`,
      );
    }
    const nodeId = planned.id ?? planned.ref.replace(':', '_');
    plannedIds.push(nodeId);
  });
  const idSet = new Set(plannedIds);
  if (idSet.size !== plannedIds.length) errors.push('计划节点 id 存在重复');
  plan.edges.forEach((edge, index) => {
    if (!idSet.has(edge.from)) errors.push(`plan.edges[${index}].from 引用了未知节点 "${edge.from}"`);
    if (!idSet.has(edge.to)) errors.push(`plan.edges[${index}].to 引用了未知节点 "${edge.to}"`);
  });
  if (errors.length === 0) {
    const cycle = findCycle(plan.edges, plannedIds);
    if (cycle !== undefined) {
      errors.push(`计划图不允许循环：${cycle.join(' -> ')}`);
    }
  }
  if (plan.budget !== undefined) {
    const cap = orchestration.maxPlanBudget;
    if (plan.budget.maxTokens !== undefined && cap.maxTokens !== undefined && plan.budget.maxTokens > cap.maxTokens) {
      errors.push(`plan.budget.maxTokens=${plan.budget.maxTokens} 超过 maxPlanBudget.maxTokens=${cap.maxTokens}`);
    }
    if (
      plan.budget.maxToolRounds !== undefined &&
      cap.maxToolRounds !== undefined &&
      plan.budget.maxToolRounds > cap.maxToolRounds
    ) {
      errors.push(
        `plan.budget.maxToolRounds=${plan.budget.maxToolRounds} 超过 maxPlanBudget.maxToolRounds=${cap.maxToolRounds}`,
      );
    }
    if (
      plan.budget.maxNodeExecutions !== undefined &&
      cap.maxNodeExecutions !== undefined &&
      plan.budget.maxNodeExecutions > cap.maxNodeExecutions
    ) {
      errors.push(
        `plan.budget.maxNodeExecutions=${plan.budget.maxNodeExecutions} 超过 maxPlanBudget.maxNodeExecutions=${cap.maxNodeExecutions}`,
      );
    }
  }
  return {
    ok: errors.length === 0,
    ...(errors.length === 0 ? { value: plan } : {}),
    errors,
  };
}

export interface PlanMaterialization {
  readonly spec: WorkflowSpec;
  readonly specHash: string;
  readonly mermaid: string;
  readonly provenance: {
    readonly parentRunId: string;
    readonly parentSpecHash: string;
    readonly planRecordId: string;
    readonly depth: number;
  };
}

function inferStateDeclaration(key: string, node: NodeSpec): StateKeySpec {
  const contract = 'contract' in node ? node.contract : undefined;
  if (contract === 'review_result' || node.type === 'merge' && node.strategy === 'findings') {
    return { reducer: { kind: 'replace' }, type: 'findings', initial: { findings: [], summary: '' } };
  }
  if (contract === 'fix_result' || node.type === 'merge' && node.strategy === 'fixes') {
    return { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } };
  }
  if (contract === 'code_result' || key.startsWith('code_')) {
    return { reducer: { kind: 'replace' }, type: 'ref', initial: null };
  }
  if (node.type === 'merge' && node.strategy === 'usage') {
    return { reducer: { kind: 'sumUsage' }, type: 'usage', initial: { calls: 0, inputTokens: 0, outputTokens: 0 } };
  }
  return { reducer: { kind: 'replace' }, type: 'json', initial: null };
}

/**
 * Materializes a validated plan into an immutable child WorkflowSpec with its
 * own specHash and parent provenance. The parent Spec is not modified.
 */
export function materializePlanSpec(input: {
  readonly parentSpec: WorkflowSpec;
  readonly parentSpecHash: string;
  readonly parentRunId: string;
  readonly plan: OrchestratorPlan;
  readonly planRecordId: string;
  readonly depth: number;
  readonly resolveTemplate?: (id: string) => WorkflowSpec | undefined;
  readonly knownTemplates?: Readonly<Record<string, WorkflowSpec>>;
}): PlanMaterialization {
  const parent = input.parentSpec;
  const orchestration = parent.orchestration;
  if (orchestration === undefined) {
    throw new NodeExecutionError('fatal', 'plan_not_allowed', 'Spec 未声明 orchestration');
  }
  const resolveTemplate = input.resolveTemplate ?? ((id: string) => getBuiltinTemplate(id));
  let childSpec: WorkflowSpec;
  if (input.plan.kind === 'run_template') {
    const template = resolveTemplate(input.plan.template);
    if (template === undefined) {
      throw new NodeExecutionError('fatal', 'plan_template_missing', `模板 "${input.plan.template}" 不可解析`);
    }
    const cloned = structuredClone(template) as WorkflowSpec;
    const state = { ...(cloned.state ?? {}) };
    const params = input.plan.params;
    if (params?.requirement !== undefined) {
      state.requirement = { ...(state.requirement ?? { reducer: { kind: 'replace' }, type: 'string' }), initial: params.requirement };
    }
    if (params?.maxIterations !== undefined) {
      const maxIterations = Math.min(Math.max(0, Math.floor(params.maxIterations)), 10);
      state.maxIterations = { reducer: { kind: 'replace' }, type: 'number', initial: maxIterations };
    }
    if (params?.roundsMode !== undefined) {
      state.roundsMode = { reducer: { kind: 'replace' }, type: 'string', initial: params.roundsMode };
    }
    if (params?.severeOnly !== undefined) {
      state.severeOnly = { reducer: { kind: 'replace' }, type: 'boolean', initial: params.severeOnly };
    }
    cloned.state = state;
    cloned.id = `${parent.id}-plan-${input.planRecordId}`;
    cloned.name = `${template.name}（计划 ${input.planRecordId}）`;
    cloned.metadata = {
      tags: [...new Set([...(template.metadata?.tags ?? []), 'plan'])],
      ...(template.metadata?.templateOf !== undefined ? { templateOf: template.metadata.templateOf } : {}),
      parentRunId: input.parentRunId,
      parentSpecHash: input.parentSpecHash,
      planRecordId: input.planRecordId,
      depth: input.depth,
    };
    childSpec = cloned;
  } else if (input.plan.kind === 'run_nodes') {
    const roles = new Map<string, RoleSpec>();
    for (const role of parent.roles) roles.set(role.id, structuredClone(role) as RoleSpec);
    const state: Record<string, StateKeySpec> = {};
    for (const [key, declaration] of Object.entries(parent.state ?? {})) {
      state[key] = structuredClone(declaration) as StateKeySpec;
    }
    const nodes: NodeSpec[] = [];
    const refToNodeId = new Map<string, string>();
    input.plan.nodes.forEach((planned, index) => {
      const resolved = findTemplateForRef(planned.ref, resolveTemplate);
      if (resolved === undefined) {
        throw new NodeExecutionError('fatal', 'plan_node_missing', `计划节点引用不可解析：${planned.ref}`);
      }
      for (const role of resolved.template.roles) {
        if (!roles.has(role.id)) roles.set(role.id, structuredClone(role) as RoleSpec);
      }
      const nodeId = planned.id ?? planned.ref.replace(':', '_');
      const uniqueId = nodes.some((node) => node.id === nodeId) ? `${nodeId}_${index + 1}` : nodeId;
      const cloned = structuredClone(resolved.node) as NodeSpec;
      (cloned as { id: string }).id = uniqueId;
      if (planned.type === 'agent' || planned.type === 'orchestrator') {
        if (planned.role !== undefined) (cloned as { role: string }).role = planned.role;
      }
      const refKey = planned.ref;
      const plannedKey = planned.id ?? planned.ref.replace(':', '_');
      refToNodeId.set(refKey, uniqueId);
      refToNodeId.set(plannedKey, uniqueId);
      const nodeInputs = 'inputs' in cloned && cloned.inputs !== undefined ? cloned.inputs : [];
      const nodeOutputs = 'outputs' in cloned && cloned.outputs !== undefined ? cloned.outputs : [];
      for (const key of nodeInputs) {
        if (state[key] === undefined) {
          state[key] = key.startsWith('code_')
            ? { reducer: { kind: 'replace' }, type: 'ref', initial: null }
            : key === 'requirement' || key.endsWith('_message')
              ? { reducer: { kind: 'replace' }, type: 'string', initial: '' }
              : { reducer: { kind: 'replace' }, type: 'json', initial: null };
        }
      }
      for (const key of nodeOutputs) {
        if (state[key] === undefined) state[key] = inferStateDeclaration(key, cloned);
      }
      nodes.push(cloned);
    });
    const edges = input.plan.edges.map((edge) => ({
      from: refToNodeId.get(edge.from) ?? edge.from,
      to: refToNodeId.get(edge.to) ?? edge.to,
      ...(edge.when !== undefined ? { when: edge.when } : {}),
    }));
    const entry = nodes[0]?.id;
    if (entry === undefined) throw new NodeExecutionError('fatal', 'plan_empty', '计划没有节点');
    const limits = {
      ...parent.limits,
      maxSteps: Math.min(parent.limits.maxSteps ?? orchestration.maxSteps, orchestration.maxSteps),
      maxNodeExecutions: Math.min(
        parent.limits.maxNodeExecutions ?? orchestration.maxPlanBudget.maxNodeExecutions ?? nodes.length * 2,
        orchestration.maxPlanBudget.maxNodeExecutions ?? Number.MAX_SAFE_INTEGER,
      ),
      ...(parent.limits.maxToolRounds !== undefined
        ? { maxToolRounds: parent.limits.maxToolRounds }
        : {}),
    };
    childSpec = {
      specVersion: 1,
      id: `${parent.id}-plan-${input.planRecordId}`,
      name: `动态计划 ${input.planRecordId}`,
      description: input.plan.rationale,
      roles: [...roles.values()],
      nodes,
      edges,
      entry,
      limits,
      ...(Object.keys(state).length > 0 ? { state } : {}),
      ...(parent.contracts !== undefined ? { contracts: parent.contracts } : {}),
      metadata: {
        tags: ['plan'],
        templateOf: 'dynamic-plan',
        parentRunId: input.parentRunId,
        parentSpecHash: input.parentSpecHash,
        planRecordId: input.planRecordId,
        depth: input.depth,
      },
    };
  } else {
    throw new NodeExecutionError('fatal', 'plan_not_runnable', `计划类型 ${input.plan.kind} 不可物化`);
  }

  const validationOptions =
    input.knownTemplates !== undefined ? { knownTemplates: input.knownTemplates } : {};
  const validation = validateWorkflowSpec(childSpec, validationOptions);
  if (!validation.valid) {
    throw new NodeExecutionError(
      'fatal',
      'plan_materialization_invalid',
      `计划子 Spec 校验失败：${validation.errors.join('; ')}`,
      { details: validation.errors },
    );
  }
  const parsed = parseWorkflowSpec(childSpec, validationOptions);
  const nodeIds = new Set(parsed.nodes.map((node) => node.id));
  const collisions = Object.keys(parsed.state ?? {}).filter((key) => nodeIds.has(key));
  if (collisions.length > 0) {
    throw new NodeExecutionError(
      'fatal',
      'plan_materialization_invalid',
      `计划子 Spec 节点 id 与 state key 同名：${collisions.join(', ')}`,
    );
  }
  const specHash = computeSpecHash(parsed);
  return {
    spec: parsed,
    specHash,
    mermaid: exportWorkflowMermaid(parsed, specHash),
    provenance: {
      parentRunId: input.parentRunId,
      parentSpecHash: input.parentSpecHash,
      planRecordId: input.planRecordId,
      depth: input.depth,
    },
  };
}

// ---------------------------------------------------------------------------
// Plan records (SQLite)
// ---------------------------------------------------------------------------

export type PlanRecordStatus = 'proposed' | 'approved' | 'rejected' | 'executed' | 'failed';

export interface PlanRecord {
  readonly id: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly kind: string;
  readonly status: PlanRecordStatus;
  readonly plan: unknown;
  readonly specHash?: string;
  readonly spec?: WorkflowSpec;
  readonly childRunId?: string;
  readonly parentRunId?: string;
  readonly parentSpecHash?: string;
  readonly depth: number;
  readonly decision?: unknown;
  readonly reason?: string;
  readonly createdAt: string;
  readonly decidedAt?: string;
}

interface PlanRecordDbRow {
  id: string;
  run_id: string;
  node_id: string;
  kind: string;
  status: PlanRecordStatus;
  plan_json: string;
  spec_hash: string | null;
  spec_json: string | null;
  child_run_id: string | null;
  parent_run_id: string | null;
  parent_spec_hash: string | null;
  depth: number;
  decision_json: string | null;
  reason: string | null;
  created_at: string;
  decided_at: string | null;
}

function rowToPlanRecord(row: PlanRecordDbRow): PlanRecord {
  return {
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    kind: row.kind,
    status: row.status,
    plan: JSON.parse(row.plan_json) as unknown,
    ...(row.spec_hash !== null ? { specHash: row.spec_hash } : {}),
    ...(row.spec_json !== null ? { spec: JSON.parse(row.spec_json) as WorkflowSpec } : {}),
    ...(row.child_run_id !== null ? { childRunId: row.child_run_id } : {}),
    ...(row.parent_run_id !== null ? { parentRunId: row.parent_run_id } : {}),
    ...(row.parent_spec_hash !== null ? { parentSpecHash: row.parent_spec_hash } : {}),
    depth: row.depth,
    ...(row.decision_json !== null ? { decision: JSON.parse(row.decision_json) as unknown } : {}),
    ...(row.reason !== null ? { reason: row.reason } : {}),
    createdAt: row.created_at,
    ...(row.decided_at !== null ? { decidedAt: row.decided_at } : {}),
  };
}

export function createPlanRecord(
  owner: SqliteConnectionOwner,
  input: {
    readonly id?: string;
    readonly runId: string;
    readonly nodeId: string;
    readonly plan: OrchestratorPlan;
    readonly parentRunId?: string;
    readonly parentSpecHash?: string;
    readonly depth: number;
    readonly now?: string;
  },
): PlanRecord {
  const planRecordId = input.id ?? `pl_${randomBytes(6).toString('hex')}`;
  const now = input.now ?? new Date().toISOString();
  owner
    .prepare(
      `INSERT INTO plan_records
        (id, run_id, node_id, kind, status, plan_json, parent_run_id, parent_spec_hash, depth, created_at)
       VALUES (?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?)`,
    )
    .run(
      planRecordId,
      input.runId,
      input.nodeId,
      input.plan.kind,
      JSON.stringify(input.plan),
      input.parentRunId ?? null,
      input.parentSpecHash ?? null,
      input.depth,
      now,
    );
  return getPlanRecord(owner, planRecordId)!;
}

export function getPlanRecord(
  owner: SqliteConnectionOwner,
  planRecordId: string,
): PlanRecord | undefined {
  const row = owner
    .prepare('SELECT * FROM plan_records WHERE id = ?')
    .get(planRecordId) as PlanRecordDbRow | undefined;
  return row === undefined ? undefined : rowToPlanRecord(row);
}

export function listPlanRecords(owner: SqliteConnectionOwner, runId: string): PlanRecord[] {
  const rows = owner
    .prepare('SELECT * FROM plan_records WHERE run_id = ? ORDER BY created_at ASC, id ASC')
    .all(runId) as PlanRecordDbRow[];
  return rows.map(rowToPlanRecord);
}

export function updatePlanRecord(
  owner: SqliteConnectionOwner,
  planRecordId: string,
  patch: {
    readonly status?: PlanRecordStatus;
    readonly specHash?: string;
    readonly spec?: WorkflowSpec;
    readonly childRunId?: string;
    readonly decision?: unknown;
    readonly reason?: string;
    readonly decidedAt?: string;
  },
): PlanRecord {
  const existing = getPlanRecord(owner, planRecordId);
  if (existing === undefined) throw new Error(`计划记录不存在：${planRecordId}`);
  const now = patch.decidedAt ?? new Date().toISOString();
  owner
    .prepare(
      `UPDATE plan_records SET
         status = COALESCE(?, status),
         spec_hash = COALESCE(?, spec_hash),
         spec_json = COALESCE(?, spec_json),
         child_run_id = COALESCE(?, child_run_id),
         decision_json = COALESCE(?, decision_json),
         reason = COALESCE(?, reason),
         decided_at = COALESCE(?, decided_at)
       WHERE id = ?`,
    )
    .run(
      patch.status ?? null,
      patch.specHash ?? null,
      patch.spec !== undefined ? JSON.stringify(patch.spec) : null,
      patch.childRunId ?? null,
      patch.decision !== undefined ? JSON.stringify(patch.decision) : null,
      patch.reason ?? null,
      patch.status !== undefined || patch.decision !== undefined ? now : null,
      planRecordId,
    );
  return getPlanRecord(owner, planRecordId)!;
}

// ---------------------------------------------------------------------------
// Plan execution (approval policy + bounded child run)
// ---------------------------------------------------------------------------

export type PlanApprovalPolicy = 'explicit' | 'policy_allowed';

export interface PlanDecisionRequest {
  readonly kind: 'plan';
  readonly approvalId?: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly planRecordId: string;
  readonly plan: unknown;
  readonly specHash?: string;
  readonly prompt: string;
}

export interface PlanDecisionProvider {
  (
    request: PlanDecisionRequest,
  ):
    | Promise<{ readonly decision: ApprovalDecisionValue; readonly reason?: string; readonly actor?: string }>
    | { readonly decision: ApprovalDecisionValue; readonly reason?: string; readonly actor?: string };
}

export interface PlanChildRunRequest {
  readonly runId?: string;
  readonly spec: WorkflowSpec;
  readonly parentRunId: string;
  readonly depth: number;
  readonly budget: BudgetPort;
  readonly provenance: PlanMaterialization['provenance'];
  readonly kind: 'plan';
  /** Optional seed input/versions from the parent run (session code continuity). */
  readonly input?: Record<string, unknown>;
  readonly seedVersions?: readonly SeededVersionSpec[];
  readonly signal?: AbortSignal;
}

export interface PlanChildRunResult {
  readonly runId: string;
  readonly status: string;
  readonly state: Record<string, unknown>;
  readonly specHash: string;
  readonly error?: { readonly code: string; readonly message: string; readonly retryable?: boolean };
}

export interface PlanExecutionHost {
  readonly owner: SqliteConnectionOwner;
  readonly runId: string;
  readonly nodeId: string;
  readonly parentSpec: WorkflowSpec;
  readonly parentSpecHash: string;
  readonly depth: number;
  readonly executionNo: number;
  readonly attemptNo: number;
  readonly budget: BudgetPort;
  readonly approvalPolicy: PlanApprovalPolicy;
  readonly maxPlanSteps?: number;
  readonly autoApprovePlans?: boolean;
  readonly interactionMode: 'interactive' | 'non_interactive';
  readonly approvals: ApprovalService;
  readonly approvalProvider: PlanDecisionProvider;
  readonly resolveTemplate?: (id: string) => WorkflowSpec | undefined;
  readonly knownTemplates?: Readonly<Record<string, WorkflowSpec>>;
  readonly emitEvent: (type: string, data?: unknown) => void;
  readonly executeChildRun: (request: PlanChildRunRequest) => Promise<PlanChildRunResult>;
  /** Seed input/version sources attached to the child request (optional). */
  readonly childInput?: Record<string, unknown>;
  readonly seedVersions?: readonly SeededVersionSpec[];
  /** Runs root used to reload child state when replaying an executed plan. */
  readonly runsRoot?: string;
  readonly now?: () => Date;
}

export interface PlanExecutionResult {
  readonly ok: boolean;
  readonly status: 'executed' | 'approved' | 'rejected' | 'failed';
  readonly planRecordId: string;
  readonly planKind: OrchestratorPlan['kind'];
  readonly specHash?: string;
  readonly childRunId?: string;
  readonly childResult?: PlanChildRunResult;
  readonly reply?: string;
  readonly reason?: string;
  readonly errors?: readonly string[];
  readonly decision?: unknown;
  readonly mermaid?: string;
}

function planFallbackReply(reason: string): string {
  return `计划被拒绝：${reason}`;
}

function planHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function storedDecision(
  record: PlanRecord,
): { readonly decision: ApprovalDecisionValue; readonly reason?: string; readonly actor?: string } | undefined {
  if (record.decision === null || typeof record.decision !== 'object' || Array.isArray(record.decision)) {
    return undefined;
  }
  const value = record.decision as { decision?: unknown; reason?: unknown; actor?: unknown };
  if (value.decision !== 'approve' && value.decision !== 'deny') return undefined;
  return {
    decision: value.decision,
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
    ...(typeof value.actor === 'string' ? { actor: value.actor } : {}),
  };
}

/**
 * Validates, records, decides approval and (when approved) executes a plan as
 * an immutable bounded child run. Default policy requires explicit user
 * approval; policy_allowed auto-approves only when explicitly enabled and
 * records the actor/reason. Rejections never execute side effects. The plan
 * record id and child run id are deterministic per (run, node, execution,
 * attempt), so crash/replay never duplicates approval or child side effects.
 */
export async function executePlan(
  host: PlanExecutionHost,
  planInput: unknown,
): Promise<PlanExecutionResult> {
  const planRecordId = `pl_${planHash(
    `${host.runId}|${host.nodeId}|${host.executionNo}|${host.attemptNo}`,
  ).slice(0, 12)}`;
  const existingRecord = getPlanRecord(host.owner, planRecordId);
  const parsed = OrchestratorPlanSchema.safeParse(planInput);
  const recordPlan = parsed.success ? parsed.data : { kind: 'ask' as const, reply: '计划格式非法' };
  const kind: OrchestratorPlan['kind'] = parsed.success
    ? parsed.data.kind
    : ((existingRecord?.kind as OrchestratorPlan['kind'] | undefined) ?? 'ask');

  if (existingRecord !== undefined) {
    const existingMermaid =
      existingRecord.spec !== undefined && existingRecord.specHash !== undefined
        ? exportWorkflowMermaid(existingRecord.spec, existingRecord.specHash)
        : undefined;
    if (existingRecord.status === 'rejected') {
      const reason = existingRecord.reason ?? 'rejected';
      return {
        ok: false,
        status: 'rejected',
        planRecordId: existingRecord.id,
        planKind: kind,
        ...(existingRecord.specHash !== undefined ? { specHash: existingRecord.specHash } : {}),
        reason,
        decision: existingRecord.decision,
        ...(existingMermaid !== undefined ? { mermaid: existingMermaid } : {}),
        reply: planFallbackReply(reason),
      };
    }
    if (existingRecord.status === 'executed' && existingRecord.childRunId !== undefined) {
      const childSpecHash = existingRecord.specHash ?? '';
      const snapshot =
        host.runsRoot !== undefined
          ? readStateSnapshotSafe(path.join(host.runsRoot, existingRecord.childRunId))
          : undefined;
      const childState =
        snapshot !== undefined && snapshot.ok && snapshot.data !== undefined
          ? snapshot.data.state
          : {};
      return {
        ok: true,
        status: 'executed',
        planRecordId: existingRecord.id,
        planKind: kind,
        ...(existingRecord.specHash !== undefined ? { specHash: existingRecord.specHash } : {}),
        childRunId: existingRecord.childRunId,
        childResult: {
          runId: existingRecord.childRunId,
          status: 'completed',
          state: childState,
          specHash: childSpecHash,
        },
        decision: existingRecord.decision,
        ...(existingMermaid !== undefined ? { mermaid: existingMermaid } : {}),
      };
    }
    if (existingRecord.status === 'failed') {
      const reason = existingRecord.reason ?? '计划子 run 失败';
      return {
        ok: false,
        status: 'failed',
        planRecordId: existingRecord.id,
        planKind: kind,
        ...(existingRecord.specHash !== undefined ? { specHash: existingRecord.specHash } : {}),
        ...(existingRecord.childRunId !== undefined
          ? { childRunId: existingRecord.childRunId }
          : {}),
        reason,
        decision: existingRecord.decision,
        ...(existingMermaid !== undefined ? { mermaid: existingMermaid } : {}),
        reply: planFallbackReply(reason),
      };
    }
  }

  const validation = validateOrchestratorPlan(planInput, host.parentSpec, {
    ...(host.resolveTemplate !== undefined ? { resolveTemplate: host.resolveTemplate } : {}),
    ...(host.maxPlanSteps !== undefined ? { maxPlanSteps: host.maxPlanSteps } : {}),
  });
  let record: PlanRecord;
  if (existingRecord !== undefined) {
    record = existingRecord;
  } else {
    record = createPlanRecord(host.owner, {
      id: planRecordId,
      runId: host.runId,
      nodeId: host.nodeId,
      plan: recordPlan,
      parentRunId: host.runId,
      parentSpecHash: host.parentSpecHash,
      depth: host.depth + 1,
    });
    host.emitEvent('plan.proposed', {
      planRecordId: record.id,
      nodeId: host.nodeId,
      kind,
      plan: recordPlan,
    });
  }
  if (!validation.ok || validation.value === undefined) {
    const reason = validation.errors.join('; ');
    updatePlanRecord(host.owner, record.id, {
      status: 'rejected',
      reason,
      decision: { decision: 'reject', reason, actor: 'policy' },
    });
    host.emitEvent('plan.rejected', { planRecordId: record.id, nodeId: host.nodeId, reason });
    return {
      ok: false,
      status: 'rejected',
      planRecordId: record.id,
      planKind: kind,
      reason,
      errors: validation.errors,
      reply: planFallbackReply(reason),
    };
  }
  const plan = validation.value;
  if (plan.kind === 'ask' || plan.kind === 'finish') {
    updatePlanRecord(host.owner, record.id, {
      status: 'executed',
      decision: { decision: 'approve', reason: 'no_side_effect', actor: 'policy' },
    });
    host.emitEvent('plan.recorded', {
      planRecordId: record.id,
      nodeId: host.nodeId,
      kind: plan.kind,
      reply: plan.reply,
    });
    return {
      ok: true,
      status: 'executed',
      planRecordId: record.id,
      planKind: plan.kind,
      reply: plan.reply,
    };
  }
  const maxDepth = host.parentSpec.orchestration?.maxDepth ?? host.parentSpec.limits.maxDepth ?? 2;
  if (host.depth + 1 > maxDepth) {
    const reason = `计划深度 ${host.depth + 1} 超过上限 maxDepth=${maxDepth}`;
    updatePlanRecord(host.owner, record.id, {
      status: 'rejected',
      reason,
      decision: { decision: 'reject', reason, actor: 'policy' },
    });
    host.emitEvent('plan.rejected', { planRecordId: record.id, nodeId: host.nodeId, reason });
    return {
      ok: false,
      status: 'rejected',
      planRecordId: record.id,
      planKind: plan.kind,
      reason,
      reply: planFallbackReply(reason),
    };
  }
  const budgetCap = plan.kind === 'run_nodes' ? plan.budget : undefined;
  const orchestration = host.parentSpec.orchestration!;
  const effectiveBudget: BudgetLimits = {
    maxTokens: budgetCap?.maxTokens ?? orchestration.maxPlanBudget.maxTokens,
    maxToolRounds: budgetCap?.maxToolRounds ?? orchestration.maxPlanBudget.maxToolRounds,
    maxNodeExecutions: budgetCap?.maxNodeExecutions ?? orchestration.maxPlanBudget.maxNodeExecutions,
  };
  try {
    if (effectiveBudget.maxTokens !== undefined) {
      host.budget.checkHeadroom('tokens', effectiveBudget.maxTokens);
    }
    if (effectiveBudget.maxToolRounds !== undefined) {
      host.budget.checkHeadroom('tool_rounds', effectiveBudget.maxToolRounds);
    }
    if (effectiveBudget.maxNodeExecutions !== undefined) {
      host.budget.checkHeadroom('node_executions', effectiveBudget.maxNodeExecutions);
    }
  } catch (error) {
    const reason =
      error instanceof BudgetExhaustedError ? error.message : `计划预算检查失败：${String(error)}`;
    updatePlanRecord(host.owner, record.id, {
      status: 'rejected',
      reason,
      decision: { decision: 'reject', reason, actor: 'policy' },
    });
    host.emitEvent('plan.rejected', { planRecordId: record.id, nodeId: host.nodeId, reason });
    return {
      ok: false,
      status: 'rejected',
      planRecordId: record.id,
      planKind: plan.kind,
      reason,
      reply: planFallbackReply(reason),
    };
  }
  let materialized: PlanMaterialization;
  if (existingRecord?.spec !== undefined && existingRecord.specHash !== undefined) {
    materialized = {
      spec: existingRecord.spec,
      specHash: existingRecord.specHash,
      mermaid: exportWorkflowMermaid(existingRecord.spec, existingRecord.specHash),
      provenance: {
        parentRunId: host.runId,
        parentSpecHash: host.parentSpecHash,
        planRecordId: record.id,
        depth: host.depth + 1,
      },
    };
  } else {
    try {
      materialized = materializePlanSpec({
        parentSpec: host.parentSpec,
        parentSpecHash: host.parentSpecHash,
        parentRunId: host.runId,
        plan,
        planRecordId: record.id,
        depth: host.depth + 1,
        ...(host.resolveTemplate !== undefined ? { resolveTemplate: host.resolveTemplate } : {}),
        ...(host.knownTemplates !== undefined ? { knownTemplates: host.knownTemplates } : {}),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      updatePlanRecord(host.owner, record.id, {
        status: 'rejected',
        reason,
        decision: { decision: 'reject', reason, actor: 'policy' },
      });
      host.emitEvent('plan.rejected', { planRecordId: record.id, nodeId: host.nodeId, reason });
      return {
        ok: false,
        status: 'rejected',
        planRecordId: record.id,
        planKind: plan.kind,
        reason,
        reply: planFallbackReply(reason),
      };
    }
    updatePlanRecord(host.owner, record.id, {
      specHash: materialized.specHash,
      spec: materialized.spec,
    });
  }

  // Approval policy: default explicit user approval; policy_allowed only auto-approves when enabled.
  let decision: { decision: ApprovalDecisionValue; reason?: string; actor?: string };
  const priorApproved =
    existingRecord?.status === 'approved' ? storedDecision(existingRecord) : undefined;
  if (priorApproved !== undefined) {
    decision = priorApproved;
  } else if (host.approvalPolicy === 'policy_allowed' && host.autoApprovePlans === true) {
    decision = { decision: 'approve', reason: 'policy_allowed', actor: 'policy' };
  } else if (host.interactionMode === 'non_interactive') {
    decision = { decision: 'deny', reason: 'non_interactive', actor: 'system' };
  } else {
    const approval = host.approvals.getOrCreate({
      runId: host.runId,
      nodeId: host.nodeId,
      executionNo: host.executionNo,
      attemptNo: host.attemptNo,
      toolCallId: `plan:${record.id}`,
      kind: 'plan',
      payload: {
        planRecordId: record.id,
        kind: plan.kind,
        specHash: materialized.specHash,
        mermaid: materialized.mermaid,
      },
    });
    if (approval.status === 'pending') {
      host.emitEvent('approval.requested', {
        approvalId: approval.id,
        kind: 'plan',
        planRecordId: record.id,
      });
      const answer = await host.approvalProvider({
        kind: 'plan',
        approvalId: approval.id,
        runId: host.runId,
        nodeId: host.nodeId,
        planRecordId: record.id,
        plan,
        specHash: materialized.specHash,
        prompt: `批准执行动态计划 ${record.id}（${plan.kind}）？`,
      });
      decision = {
        decision: answer.decision,
        ...(answer.reason !== undefined ? { reason: answer.reason } : {}),
        actor: answer.actor ?? 'user',
      };
      const decided = host.approvals.decide(approval.id, decision);
      host.emitEvent('approval.resolved', {
        approvalId: approval.id,
        decision: decided.row.decision?.decision ?? decision.decision,
      });
      decision = {
        decision: decided.row.decision?.decision ?? decision.decision,
        ...(decided.row.decision?.reason !== undefined
          ? { reason: decided.row.decision.reason }
          : {}),
        actor: decided.row.decision?.actor ?? decision.actor,
      };
    } else {
      decision = {
        decision: approval.decision?.decision ?? 'deny',
        ...(approval.decision?.reason !== undefined ? { reason: approval.decision.reason } : {}),
        actor: approval.decision?.actor,
      };
    }
  }

  if (decision.decision !== 'approve') {
    const reason = decision.reason ?? 'denied';
    updatePlanRecord(host.owner, record.id, {
      status: 'rejected',
      reason,
      decision: { decision: 'deny', reason, actor: decision.actor },
    });
    host.emitEvent('plan.rejected', {
      planRecordId: record.id,
      nodeId: host.nodeId,
      reason,
      specHash: materialized.specHash,
    });
    return {
      ok: false,
      status: 'rejected',
      planRecordId: record.id,
      planKind: plan.kind,
      specHash: materialized.specHash,
      reason,
      decision: { decision: 'deny', reason, actor: decision.actor },
      mermaid: materialized.mermaid,
      reply: planFallbackReply(reason),
    };
  }

  const childSeed = planHash(`plan-child:${record.id}`).slice(0, 4);
  const childRunId = generateRunId(new Date(record.createdAt), childSeed);
  updatePlanRecord(host.owner, record.id, {
    status: 'approved',
    decision: {
      decision: 'approve',
      ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
      actor: decision.actor,
    },
    childRunId,
  });
  if (existingRecord === undefined || existingRecord.status === 'proposed') {
    host.emitEvent('plan.recorded', {
      planRecordId: record.id,
      nodeId: host.nodeId,
      kind: plan.kind,
      specHash: materialized.specHash,
      mermaid: materialized.mermaid,
      parentRunId: host.runId,
      parentSpecHash: host.parentSpecHash,
      depth: host.depth + 1,
      decision: {
        decision: 'approve',
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        actor: decision.actor,
      },
    });
  }
  const childBudget = new CappedBudget(host.budget, effectiveBudget);
  try {
    const childResult = await host.executeChildRun({
      runId: childRunId,
      spec: materialized.spec,
      parentRunId: host.runId,
      depth: host.depth + 1,
      budget: childBudget,
      provenance: materialized.provenance,
      kind: 'plan',
      ...(host.childInput !== undefined ? { input: host.childInput } : {}),
      ...(host.seedVersions !== undefined && host.seedVersions.length > 0
        ? { seedVersions: host.seedVersions }
        : {}),
    });
    if (childResult.status === 'completed') {
      updatePlanRecord(host.owner, record.id, {
        status: 'executed',
        childRunId: childResult.runId,
      });
      return {
        ok: true,
        status: 'executed',
        planRecordId: record.id,
        planKind: plan.kind,
        specHash: materialized.specHash,
        childRunId: childResult.runId,
        childResult,
        decision: {
          decision: 'approve',
          ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
          actor: decision.actor,
        },
        mermaid: materialized.mermaid,
      };
    }
    const reason =
      childResult.error?.message ??
      `计划子 run ${childResult.runId} 未成功（状态 ${childResult.status}）`;
    updatePlanRecord(host.owner, record.id, {
      status: 'failed',
      childRunId: childResult.runId,
      reason,
    });
    host.emitEvent('plan.rejected', {
      planRecordId: record.id,
      nodeId: host.nodeId,
      reason,
      specHash: materialized.specHash,
    });
    return {
      ok: false,
      status: 'failed',
      planRecordId: record.id,
      planKind: plan.kind,
      specHash: materialized.specHash,
      childRunId: childResult.runId,
      childResult,
      reason,
      decision: {
        decision: 'approve',
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        actor: decision.actor,
      },
      mermaid: materialized.mermaid,
      reply: planFallbackReply(reason),
    };
  } catch (error) {
    if (error instanceof CrashSignalError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    updatePlanRecord(host.owner, record.id, { status: 'failed', reason });
    host.emitEvent('plan.rejected', { planRecordId: record.id, nodeId: host.nodeId, reason });
    throw error;
  }
}

export { BUILTIN_TEMPLATES };
