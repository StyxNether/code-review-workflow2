import { z } from 'zod';
import { getBuiltinTemplate } from './templates.js';
import {
  IDENTIFIER_PATTERN,
  NODE_TYPES,
  type NodeSpec,
  type WorkflowSpec,
} from './spec.js';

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

export function findTemplateForRef(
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
      if (planned.ref.includes(':')) {
        const templateId = planned.ref.slice(0, planned.ref.indexOf(':'));
        if (!orchestration.allowedTemplates.includes(templateId)) {
          errors.push(
            `plan.nodes[${index}].ref "${planned.ref}" 引用的模板 "${templateId}" 不在 orchestration.allowedTemplates 白名单`,
          );
        }
      }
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
