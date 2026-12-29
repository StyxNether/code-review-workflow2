import { z } from 'zod';

/** Identifier format shared by workflow, role and node ids. */
export const IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

/** Node types supported by the workflow engine (Design §5.1). */
export const NODE_TYPES = [
  'agent',
  'tool',
  'gate',
  'merge',
  'human_approval',
  'subworkflow',
  'orchestrator',
] as const;
export type NodeType = (typeof NODE_TYPES)[number];

/** Built-in roles always available without an explicit `roles` entry. */
export const BUILTIN_ROLE_IDS = ['encoder', 'reviewer', 'fixer', 'orchestrator'] as const;
export type BuiltinRoleId = (typeof BUILTIN_ROLE_IDS)[number];

const WorkflowIdSchema = z
  .string()
  .regex(IDENTIFIER_PATTERN, '工作流 id 必须以字母开头，且只包含字母、数字、下划线或短横线');

const RoleIdSchema = z
  .string()
  .regex(IDENTIFIER_PATTERN, '角色 id 必须以字母开头，且只包含字母、数字、下划线或短横线');

const NodeIdSchema = z
  .string()
  .regex(IDENTIFIER_PATTERN, '节点 id 必须以字母开头，且只包含字母、数字、下划线或短横线');

const StateKeySchema = z.string().min(1, 'state key 不能为空');

const PermissionModeSchema = z.enum(['ask', 'auto', 'full'], {
  error: (issue) =>
    `未知权限模式 ${JSON.stringify(issue.input)}（允许：${['ask', 'auto', 'full'].join(', ')}）`,
});

/** Permission profile shorthand (mode name) or structured profile. */
export const PermissionProfileSchema = z.union([
  PermissionModeSchema,
  z.strictObject({
    mode: PermissionModeSchema.optional(),
    allow: z.array(z.string().min(1)).optional(),
    deny: z.array(z.string().min(1)).optional(),
  }),
]);
export type PermissionProfile = z.infer<typeof PermissionProfileSchema>;

/** Role memory namespace selector: name or explicit scope/enabled override. */
export const RoleMemorySpecSchema = z.union([
  z.string().min(1),
  z.strictObject({
    scope: z.enum(['session', 'project']).optional(),
    enabled: z.boolean().optional(),
  }),
]);
export type RoleMemorySpec = z.infer<typeof RoleMemorySpecSchema>;

export const RoleSpecSchema = z.strictObject({
  id: RoleIdSchema,
  promptRef: z.string().min(1).optional(),
  prompt: z.string().min(1).optional(),
  tools: z.array(z.string().min(1)).optional(),
  permissions: PermissionProfileSchema.optional(),
  memory: RoleMemorySpecSchema.optional(),
  model: z.string().min(1).optional(),
  thinking: z.string().min(1).optional(),
});
export type RoleSpec = z.infer<typeof RoleSpecSchema>;

export const NodeLimitsSchema = z.strictObject({
  maxToolRounds: z.number().int().positive().optional(),
  maxTotalTokens: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive().optional(),
});
export type NodeLimits = z.infer<typeof NodeLimitsSchema>;

export const RetryPolicySchema = z.strictObject({
  maxAttempts: z.number().int().min(0).max(10).optional(),
  retryOn: z.array(z.enum(['contract', 'tool', 'timeout', 'error'])).optional(),
  backoffMs: z.number().int().nonnegative().optional(),
});
export type RetryPolicy = z.infer<typeof RetryPolicySchema>;

export const NodeMemorySchema = z.strictObject({
  read: z.enum(['role', 'none']).optional(),
  write: z.enum(['role', 'none']).optional(),
  topK: z.number().int().min(1).max(50).optional(),
});
export type NodeMemory = z.infer<typeof NodeMemorySchema>;

export const NodeSpecSchema = z.strictObject({
  id: NodeIdSchema,
  type: z.enum(NODE_TYPES, {
    error: (issue) =>
      `未知节点类型 ${JSON.stringify(issue.input)}（允许：${NODE_TYPES.join(', ')}）`,
  }),
  role: RoleIdSchema.optional(),
  task: z.string().min(1).optional(),
  inputs: z.array(StateKeySchema).optional(),
  outputs: z.array(StateKeySchema).optional(),
  contract: z.string().min(1).optional(),
  tools: z.array(z.string().min(1)).optional(),
  memory: NodeMemorySchema.optional(),
  limits: NodeLimitsSchema.optional(),
  retry: RetryPolicySchema.optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});
export type NodeSpec = z.infer<typeof NodeSpecSchema>;

export const EdgeSpecSchema = z.strictObject({
  from: z.string().min(1, '边起点不能为空'),
  to: z.string().min(1, '边终点不能为空'),
  when: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
});
export type EdgeSpec = z.infer<typeof EdgeSpecSchema>;

export const WorkflowLimitsSchema = z.strictObject({
  maxNodeExecutions: z.number().int().positive().optional(),
  maxFixRounds: z.number().int().min(0).max(10).optional(),
  maxToolRounds: z.number().int().positive().optional(),
  maxTotalTokens: z.number().int().positive().optional(),
  maxParallelBranches: z.number().int().positive().optional(),
  maxSubworkflowDepth: z.number().int().min(1).max(2).optional(),
  timeoutMs: z.number().int().positive().optional(),
});
export type WorkflowLimits = z.infer<typeof WorkflowLimitsSchema>;

/** Contract reference: string name or inline JSON-schema-like object. */
export const JsonSchemaRefSchema = z.union([z.string().min(1), z.record(z.string(), z.unknown())]);
export type JsonSchemaRef = z.infer<typeof JsonSchemaRefSchema>;

/** Workflow-level memory policy (Design §5.1). */
export const WorkflowMemorySchema = z.strictObject({
  enabled: z.boolean(),
  read: z.enum(['role', 'none']),
  write: z.enum(['role', 'none']),
  topK: z.number().int().min(1).max(50).optional(),
});
export type WorkflowMemory = z.infer<typeof WorkflowMemorySchema>;

export const WorkflowMetadataSchema = z.strictObject({
  tags: z.array(z.string().min(1)).optional(),
  templateOf: z.string().min(1).optional(),
});
export type WorkflowMetadata = z.infer<typeof WorkflowMetadataSchema>;

export const WorkflowSpecSchema = z.strictObject({
  specVersion: z.literal(1, { error: 'specVersion 必须为 1' }),
  id: WorkflowIdSchema,
  name: z.string().min(1, 'name 不能为空'),
  description: z.string().min(1).optional(),
  roles: z.array(RoleSpecSchema),
  nodes: z.array(NodeSpecSchema).min(1, { error: 'nodes 至少包含一个节点' }),
  edges: z.array(EdgeSpecSchema),
  entry: z.string().min(1, 'entry 不能为空'),
  limits: WorkflowLimitsSchema,
  contracts: z.record(z.string().min(1), JsonSchemaRefSchema).optional(),
  memory: WorkflowMemorySchema.optional(),
  metadata: WorkflowMetadataSchema.optional(),
});
export type WorkflowSpec = z.infer<typeof WorkflowSpecSchema>;

export interface WorkflowSpecIssue {
  path: string;
  message: string;
}

export interface WorkflowSpecValidationResult {
  valid: boolean;
  issues: WorkflowSpecIssue[];
  errors: string[];
}

const UNSAFE_CONDITION_PATTERN =
  /(`|;|=>|\b(?:function|class|import|require|eval|Function|process|globalThis|constructor|__proto__|prototype)\b)/;

function formatIssuePath(parts: readonly PropertyKey[]): string {
  let formatted = '';
  for (const part of parts) {
    if (typeof part === 'number') {
      formatted += `[${part}]`;
    } else if (formatted.length === 0) {
      formatted = String(part);
    } else {
      formatted += `.${String(part)}`;
    }
  }
  return formatted.length === 0 ? '(root)' : formatted;
}

function findUnsafeConditionToken(condition: string): string | undefined {
  return UNSAFE_CONDITION_PATTERN.exec(condition)?.[0];
}

function findCycle(nodes: Iterable<string>, adjacency: Map<string, string[]>): string[] | undefined {
  const state = new Map<string, 'visiting' | 'visited'>();
  const stack: string[] = [];

  const visit = (node: string): string[] | undefined => {
    state.set(node, 'visiting');
    stack.push(node);
    for (const next of adjacency.get(node) ?? []) {
      const nextState = state.get(next);
      if (nextState === 'visiting') {
        return [...stack.slice(stack.indexOf(next)), next];
      }
      if (nextState === undefined) {
        const cycle = visit(next);
        if (cycle !== undefined) return cycle;
      }
    }
    stack.pop();
    state.set(node, 'visited');
    return undefined;
  };

  for (const node of nodes) {
    if (!state.has(node)) {
      const cycle = visit(node);
      if (cycle !== undefined) return cycle;
    }
  }
  return undefined;
}

function toResult(issues: WorkflowSpecIssue[]): WorkflowSpecValidationResult {
  return {
    valid: issues.length === 0,
    issues,
    errors: issues.map((issue) => `${issue.path}: ${issue.message}`),
  };
}

/**
 * Parses a workflow spec, throwing a ZodError when the shape is invalid.
 */
export function parseWorkflowSpec(input: unknown): WorkflowSpec {
  return WorkflowSpecSchema.parse(input);
}

/**
 * Validates a workflow spec against the Zod schema and M0 semantic rules.
 * Returns readable, path-prefixed errors instead of throwing.
 */
export function validateWorkflowSpec(input: unknown): WorkflowSpecValidationResult {
  const parsed = WorkflowSpecSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: formatIssuePath(issue.path),
      message: issue.message,
    }));
    return toResult(issues);
  }

  const spec = parsed.data;
  const issues: WorkflowSpecIssue[] = [];

  const declaredRoleIds = new Set<string>();
  spec.roles.forEach((role, index) => {
    if (declaredRoleIds.has(role.id)) {
      issues.push({ path: `roles[${index}].id`, message: `角色 id "${role.id}" 重复` });
    } else {
      declaredRoleIds.add(role.id);
    }
    if (role.prompt !== undefined && role.promptRef !== undefined) {
      issues.push({
        path: `roles[${index}]`,
        message: `角色 "${role.id}" 不能同时设置 prompt 和 promptRef`,
      });
    }
  });
  const knownRoleIds = new Set<string>([...BUILTIN_ROLE_IDS, ...declaredRoleIds]);

  const nodeIds = new Set<string>();
  spec.nodes.forEach((node, index) => {
    if (nodeIds.has(node.id)) {
      issues.push({ path: `nodes[${index}].id`, message: `节点 id "${node.id}" 重复` });
    } else {
      nodeIds.add(node.id);
    }
    if ((node.type === 'agent' || node.type === 'orchestrator') && node.role === undefined) {
      issues.push({
        path: `nodes[${index}].role`,
        message: `节点 "${node.id}" 类型为 ${node.type}，必须指定 role`,
      });
    }
    if (node.role !== undefined && !knownRoleIds.has(node.role)) {
      issues.push({
        path: `nodes[${index}].role`,
        message: `节点 "${node.id}" 引用了未声明的角色 "${node.role}"`,
      });
    }
  });

  if (!nodeIds.has(spec.entry)) {
    issues.push({ path: 'entry', message: `入口节点 "${spec.entry}" 不存在` });
  }

  const adjacency = new Map<string, string[]>();
  for (const nodeId of nodeIds) {
    adjacency.set(nodeId, []);
  }
  spec.edges.forEach((edge, index) => {
    const fromExists = nodeIds.has(edge.from);
    const toExists = nodeIds.has(edge.to);
    if (!fromExists) {
      issues.push({
        path: `edges[${index}].from`,
        message: `边的起点 "${edge.from}" 不是已定义节点`,
      });
    }
    if (!toExists) {
      issues.push({
        path: `edges[${index}].to`,
        message: `边的终点 "${edge.to}" 不是已定义节点`,
      });
    }
    if (fromExists && toExists) {
      adjacency.get(edge.from)?.push(edge.to);
    }
    if (edge.when !== undefined) {
      const unsafeToken = findUnsafeConditionToken(edge.when);
      if (unsafeToken !== undefined) {
        issues.push({
          path: `edges[${index}].when`,
          message: `条件 "${edge.when}" 包含不允许的写法 "${unsafeToken}"；只能使用命名条件或受控表达式`,
        });
      }
    }
  });

  const cycle = findCycle(nodeIds, adjacency);
  if (cycle !== undefined) {
    const hasLoopBound =
      (spec.limits.maxNodeExecutions ?? 0) > 0 || (spec.limits.maxFixRounds ?? 0) > 0;
    if (!hasLoopBound) {
      issues.push({
        path: 'limits',
        message: `工作流包含循环（${cycle.join(' -> ')}），必须在 limits 中设置 maxNodeExecutions 或 maxFixRounds`,
      });
    }
  }

  return toResult(issues);
}
