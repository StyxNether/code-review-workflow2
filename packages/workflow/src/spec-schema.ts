import { z } from 'zod';

/** Identifier format shared by workflow, role and node ids. */
export const IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

/** State key format: JS-friendly identifier used by safe `state.<key>` expressions. */
export const STATE_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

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

/** Built-in contract names usable without adding a `contracts` entry. */
export const BUILTIN_CONTRACT_IDS = [
  'review_result',
  'fix_result',
  'code_result',
  'orchestrator_plan',
  'orchestrator_route',
] as const;

/** Default tool allowlists for built-in roles (Design §5.2). */
export const BUILTIN_ROLE_TOOLS: Record<BuiltinRoleId, readonly string[]> = {
  encoder: ['read_file', 'write_file', 'edit_file', 'apply_patch', 'glob', 'grep', 'run_command'],
  reviewer: ['read_file', 'glob', 'grep', 'memory_search', 'remember'],
  fixer: [
    'read_file',
    'write_file',
    'edit_file',
    'apply_patch',
    'glob',
    'grep',
    'run_command',
    'memory_search',
    'remember',
  ],
  orchestrator: [],
};

/** Error categories shared by retry policies, WorkLogRecord and DTOs (Design §5.5). */
export const ERROR_CATEGORIES = [
  'retryable',
  'contract',
  'denied',
  'budget',
  'cancelled',
  'fatal',
] as const;
export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

export const FORBIDDEN_OBJECT_KEYS = new Set([
  'constructor','prototype','__proto__','toString','valueOf','hasOwnProperty',
  'isPrototypeOf','propertyIsEnumerable','toLocaleString','__defineGetter__',
  '__defineSetter__','__lookupGetter__','__lookupSetter__',
]);

const WorkflowIdSchema = z
  .string()
  .regex(IDENTIFIER_PATTERN, '工作流 id 必须以字母开头，且只包含字母、数字、下划线或短横线');

const RoleIdSchema = z
  .string()
  .regex(IDENTIFIER_PATTERN, '角色 id 必须以字母开头，且只包含字母、数字、下划线或短横线');

const NodeIdSchema = z
  .string()
  .regex(IDENTIFIER_PATTERN, '节点 id 必须以字母开头，且只包含字母、数字、下划线或短横线');

const StateKeySchema = z
  .string()
  .regex(
    STATE_KEY_PATTERN,
    'state key 必须以字母或下划线开头，且只包含字母、数字或下划线',
  );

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
  /** Literal prompt text alias (equivalent to `prompt`; not a file reference). */
  promptRef: z.string().min(1).optional(),
  prompt: z.string().min(1).optional(),
  promptVersion: z.string().min(1).optional(),
  tools: z.array(z.string().min(1)).optional(),
  permissions: PermissionProfileSchema.optional(),
  memory: RoleMemorySpecSchema.optional(),
  model: z.string().min(1).optional(),
  thinking: z.string().min(1).optional(),
  /** Marks a custom role as orchestration-capable (built-in `orchestrator` is implicit). */
  orchestration: z.boolean().optional(),
});
export type RoleSpec = z.infer<typeof RoleSpecSchema>;

export const NodeLimitsSchema = z.strictObject({
  maxToolRounds: z.number().int().positive().optional(),
  maxTotalTokens: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive().optional(),
});
export type NodeLimits = z.infer<typeof NodeLimitsSchema>;

export const NodeBudgetSchema = z.strictObject({
  maxTokens: z.number().int().positive().optional(),
  maxToolRounds: z.number().int().positive().optional(),
  maxNodeExecutions: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive().optional(),
});
export type NodeBudget = z.infer<typeof NodeBudgetSchema>;

export const RetryPolicySchema = z.strictObject({
  /** Total attempts including the first (Design §5.5); >= 1. */
  maxAttempts: z.number().int().min(1).max(10).optional(),
  retryOn: z.array(z.enum(ERROR_CATEGORIES)).optional(),
  backoffMs: z.number().int().nonnegative().optional(),
});
export type RetryPolicy = z.infer<typeof RetryPolicySchema>;

export const NodeMemorySchema = z.strictObject({
  read: z.enum(['role', 'none']).optional(),
  write: z.enum(['role', 'none']).optional(),
  topK: z.number().int().min(1).max(50).optional(),
});
export type NodeMemory = z.infer<typeof NodeMemorySchema>;

export const NodeToolsSchema = z.strictObject({
  allow: z.array(z.string().min(1)).optional(),
  deny: z.array(z.string().min(1)).optional(),
});
export type NodeTools = z.infer<typeof NodeToolsSchema>;

// ---------------------------------------------------------------------------
// Per-node-type strict config schemas (Design §5.1).
// Every config is strict; unknown keys are compile errors.
// ---------------------------------------------------------------------------

export const AgentNodeConfigSchema = z.strictObject({
  maxToolRounds: z.number().int().positive().optional(),
  model: z.string().min(1).optional(),
  thinking: z.string().min(1).optional(),
  compactionThreshold: z.number().gt(0).max(1).optional(),
  memoryWrite: z.boolean().optional(),
  /** Explicit base version state key (must be declared with type ref); overrides input inference. */
  baseVersion: z.string().min(1).optional(),
});
export type AgentNodeConfig = z.infer<typeof AgentNodeConfigSchema>;

/**
 * Tool node config: `params` is validated against the registered tool's own
 * strict Zod schema during Spec validation (never a free-form record).
 */
export const ToolNodeConfigSchema = z.strictObject({
  params: z.unknown(),
});
export type ToolNodeConfig = z.infer<typeof ToolNodeConfigSchema>;

export const GateNodeConfigSchema = z.strictObject({
  namedCondition: z
    .enum([
      'clean',
      'not_clean',
      'limit_reached',
      'needs_fix',
      'exact_mode',
      'approved',
      'denied',
      'interrupted',
      'always',
    ])
    .optional(),
  expression: z.string().min(1).optional(),
});
export type GateNodeConfig = z.infer<typeof GateNodeConfigSchema>;

export const MergeNodeConfigSchema = z.strictObject({
  dedupeBy: z.tuple([z.literal('location'), z.literal('issue')]).optional(),
  severityOrder: z.tuple([z.literal('严重'), z.literal('一般'), z.literal('建议')]).optional(),
});
export type MergeNodeConfig = z.infer<typeof MergeNodeConfigSchema>;

export const ApprovalNodeConfigSchema = z.strictObject({
  approvalKind: z.enum(['delete', 'manual', 'command']).default('manual'),
  autoPolicy: z.enum(['never', 'policy_allowed']).optional(),
  timeoutMs: z.number().int().positive().optional(),
});
export type ApprovalNodeConfig = z.infer<typeof ApprovalNodeConfigSchema>;

export const SubworkflowNodeConfigSchema = z.strictObject({
  depthLimit: z.number().int().min(1).max(2).optional(),
  budget: NodeBudgetSchema.optional(),
});
export type SubworkflowNodeConfig = z.infer<typeof SubworkflowNodeConfigSchema>;

export const OrchestratorNodeConfigSchema = z.strictObject({
  mode: z.enum(['route', 'plan']).default('route'),
  planContract: z.literal('OrchestratorPlan').default('OrchestratorPlan'),
  maxPlanSteps: z.number().int().min(1).max(100).optional(),
});
export type OrchestratorNodeConfig = z.infer<typeof OrchestratorNodeConfigSchema>;

// ---------------------------------------------------------------------------
// Discriminated node specs
// ---------------------------------------------------------------------------

const OutputKeysSchema = z.array(StateKeySchema);

export const AgentNodeSpecSchema = z.strictObject({
  id: NodeIdSchema,
  type: z.literal('agent'),
  role: RoleIdSchema,
  task: z.string().min(1, 'agent 节点必须提供 task'),
  inputs: z.array(StateKeySchema).optional(),
  outputs: OutputKeysSchema.optional(),
  contract: z.string().min(1).optional(),
  tools: NodeToolsSchema.optional(),
  memory: NodeMemorySchema.optional(),
  limits: NodeLimitsSchema.optional(),
  retry: RetryPolicySchema.optional(),
  budget: NodeBudgetSchema.optional(),
  config: AgentNodeConfigSchema.optional(),
});
export type AgentNodeSpec = z.infer<typeof AgentNodeSpecSchema>;

export const ToolNodeSpecSchema = z.strictObject({
  id: NodeIdSchema,
  type: z.literal('tool'),
  tool: z.string().min(1, 'tool 节点必须提供 tool 名称'),
  inputs: z.array(StateKeySchema).optional(),
  outputs: OutputKeysSchema.min(1, 'tool 节点至少需要一个 output'),
  config: ToolNodeConfigSchema.optional(),
  retry: RetryPolicySchema.optional(),
});
export type ToolNodeSpec = z.infer<typeof ToolNodeSpecSchema>;

export const GateNodeSpecSchema = z.strictObject({
  id: NodeIdSchema,
  type: z.literal('gate'),
  condition: z.string().min(1, 'gate 节点必须提供 condition'),
  config: GateNodeConfigSchema.optional(),
});
export type GateNodeSpec = z.infer<typeof GateNodeSpecSchema>;

export const MergeNodeSpecSchema = z.strictObject({
  id: NodeIdSchema,
  type: z.literal('merge'),
  strategy: z.enum(['findings', 'fixes', 'usage']),
  inputs: z.array(StateKeySchema).min(1, 'merge 节点至少需要一个 input'),
  outputs: OutputKeysSchema.min(1, 'merge 节点至少需要一个 output'),
  config: MergeNodeConfigSchema.optional(),
});
export type MergeNodeSpec = z.infer<typeof MergeNodeSpecSchema>;

export const HumanApprovalNodeSpecSchema = z.strictObject({
  id: NodeIdSchema,
  type: z.literal('human_approval'),
  prompt: z.string().min(1, 'human_approval 节点必须提供 prompt'),
  onDeny: NodeIdSchema.optional(),
  config: ApprovalNodeConfigSchema.optional(),
});
export type HumanApprovalNodeSpec = z.infer<typeof HumanApprovalNodeSpecSchema>;

export const SubworkflowNodeSpecSchema = z.strictObject({
  id: NodeIdSchema,
  type: z.literal('subworkflow'),
  specRef: z.string().min(1, 'subworkflow 节点必须提供 specRef'),
  inputs: z.array(StateKeySchema).optional(),
  outputs: OutputKeysSchema.optional(),
  config: SubworkflowNodeConfigSchema.optional(),
});
export type SubworkflowNodeSpec = z.infer<typeof SubworkflowNodeSpecSchema>;

export const OrchestratorNodeSpecSchema = z.strictObject({
  id: NodeIdSchema,
  type: z.literal('orchestrator'),
  role: RoleIdSchema,
  task: z.string().min(1).optional(),
  inputs: z.array(StateKeySchema).optional(),
  outputs: OutputKeysSchema.min(1, 'orchestrator 节点至少需要一个 output'),
  config: OrchestratorNodeConfigSchema.optional(),
});
export type OrchestratorNodeSpec = z.infer<typeof OrchestratorNodeSpecSchema>;

export const NodeSpecSchema = z.discriminatedUnion('type', [
  AgentNodeSpecSchema,
  ToolNodeSpecSchema,
  GateNodeSpecSchema,
  MergeNodeSpecSchema,
  HumanApprovalNodeSpecSchema,
  SubworkflowNodeSpecSchema,
  OrchestratorNodeSpecSchema,
]);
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
  maxSteps: z.number().int().positive().optional(),
  maxDepth: z.number().int().min(1).max(5).optional(),
  maxSubworkflowDepth: z.number().int().min(1).max(2).optional(),
  timeoutMs: z.number().int().positive().optional(),
});
export type WorkflowLimits = z.infer<typeof WorkflowLimitsSchema>;

// ---------------------------------------------------------------------------
// State declarations & reducers (Design §5.3)
// ---------------------------------------------------------------------------

export const STATE_VALUE_TYPES = [
  'json',
  'string',
  'number',
  'boolean',
  'array',
  'object',
  'findings',
  'fixes',
  'usage',
  'error',
  'ref',
  'route',
] as const;
export type StateValueType = (typeof STATE_VALUE_TYPES)[number];

export const StateReducerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('replace') }),
  z.strictObject({
    kind: z.literal('append'),
    dedupeBy: z.array(z.string().min(1)).min(1).optional(),
  }),
  z.strictObject({ kind: z.literal('mergeFindings') }),
  z.strictObject({ kind: z.literal('sumUsage') }),
  z.strictObject({ kind: z.literal('errorLatch') }),
]);
export type StateReducerSpec = z.infer<typeof StateReducerSchema>;

export const StateKeySpecSchema = z.strictObject({
  reducer: StateReducerSchema,
  type: z.enum(STATE_VALUE_TYPES).optional(),
  initial: z.unknown().optional(),
  description: z.string().min(1).optional(),
});
export type StateKeySpec = z.infer<typeof StateKeySpecSchema>;

// ---------------------------------------------------------------------------
// Orchestration whitelist (Design §5.1/§5.7)
// ---------------------------------------------------------------------------

export const OrchestrationAllowedNodeSchema = z.strictObject({
  ref: z.string().min(1, 'allowedNodes.ref 不能为空'),
  type: z.enum(NODE_TYPES, {
    error: (issue) =>
      `未知节点类型 ${JSON.stringify(issue.input)}（允许：${NODE_TYPES.join(', ')}）`,
  }),
  role: RoleIdSchema.optional(),
});
export type OrchestrationAllowedNode = z.infer<typeof OrchestrationAllowedNodeSchema>;

export const OrchestrationBudgetSchema = z.strictObject({
  maxTokens: z.number().int().positive().optional(),
  maxToolRounds: z.number().int().positive().optional(),
  maxNodeExecutions: z.number().int().positive().optional(),
});
export type OrchestrationBudget = z.infer<typeof OrchestrationBudgetSchema>;

export const OrchestrationSpecSchema = z.strictObject({
  allowedTemplates: z.array(z.string().min(1)),
  allowedNodeTypes: z.array(z.enum(NODE_TYPES)),
  allowedNodes: z.array(OrchestrationAllowedNodeSchema),
  maxSteps: z.number().int().min(1).max(200),
  maxDepth: z.number().int().min(1).max(5),
  maxPlanBudget: OrchestrationBudgetSchema,
});
export type OrchestrationSpec = z.infer<typeof OrchestrationSpecSchema>;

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
  /** Plan child Spec provenance (Design §5.7): immutable parent source. */
  parentRunId: z.string().min(1).optional(),
  parentSpecHash: z.string().min(1).optional(),
  planRecordId: z.string().min(1).optional(),
  depth: z.number().int().min(0).optional(),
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
  /** Declared workflow state keys and reducers; engine control keys are merged in. */
  state: z.record(StateKeySchema, StateKeySpecSchema).optional(),
  orchestration: OrchestrationSpecSchema.optional(),
  contracts: z.record(z.string().min(1), JsonSchemaRefSchema).optional(),
  memory: WorkflowMemorySchema.optional(),
  metadata: WorkflowMetadataSchema.optional(),
});
export type WorkflowSpec = z.infer<typeof WorkflowSpecSchema>;

export const BUILTIN_STATE_KEYS = [
  'fixRounds',
  'maxIterations',
  'roundsMode',
  'severeOnly',
  'blockingCount',
  'approvalDecision',
  'status',
  'error',
  'usage',
  '_nodeExecutions',
  '_fixExecutions',
] as const;

export const BUILTIN_STATE_DECLARATIONS: Record<
  string,
  { reducer: StateReducerSpec; type: StateValueType; initial: unknown }
> = {
  fixRounds: { reducer: { kind: 'replace' }, type: 'number', initial: 0 },
  maxIterations: { reducer: { kind: 'replace' }, type: 'number', initial: 3 },
  roundsMode: { reducer: { kind: 'replace' }, type: 'string', initial: 'up-to' },
  severeOnly: { reducer: { kind: 'replace' }, type: 'boolean', initial: false },
  blockingCount: { reducer: { kind: 'replace' }, type: 'number', initial: 0 },
  approvalDecision: { reducer: { kind: 'replace' }, type: 'json', initial: null },
  status: { reducer: { kind: 'replace' }, type: 'string', initial: 'running' },
  error: { reducer: { kind: 'errorLatch' }, type: 'error', initial: null },
  usage: {
    reducer: { kind: 'sumUsage' },
    type: 'usage',
    initial: { calls: 0, inputTokens: 0, outputTokens: 0 },
  },
  _nodeExecutions: { reducer: { kind: 'append' }, type: 'array', initial: [] },
  _fixExecutions: { reducer: { kind: 'append' }, type: 'array', initial: [] },
};

export function defaultTypeForReducer(reducer: StateReducerSpec): StateValueType {
  switch (reducer.kind) {
    case 'replace':
      return 'json';
    case 'append':
      return 'array';
    case 'mergeFindings':
      return 'findings';
    case 'sumUsage':
      return 'usage';
    case 'errorLatch':
      return 'error';
  }
}

export function allowedTypesForReducer(reducer: StateReducerSpec): readonly StateValueType[] {
  switch (reducer.kind) {
    case 'replace':
      return STATE_VALUE_TYPES;
    case 'append':
      return ['array', 'json'];
    case 'mergeFindings':
      return ['findings', 'json'];
    case 'sumUsage':
      return ['usage', 'json'];
    case 'errorLatch':
      return ['error', 'json'];
  }
}

export function defaultInitialForType(type: StateValueType): unknown {
  switch (type) {
    case 'string':
      return '';
    case 'number':
      return 0;
    case 'boolean':
      return false;
    case 'array':
      return [];
    case 'object':
    case 'route':
      return {};
    case 'findings':
      return { findings: [], summary: '' };
    case 'fixes':
      return { fixes: [] };
    case 'usage':
      return { calls: 0, inputTokens: 0, outputTokens: 0 };
    case 'error':
    case 'ref':
    case 'json':
      return null;
  }
}

// ---------------------------------------------------------------------------
// JSON-Schema-like custom contract validation
// ---------------------------------------------------------------------------

/** JSON Schema keywords the runtime contract validator actually enforces. */
export const SUPPORTED_JSON_SCHEMA_KEYWORDS = new Set([
  'type',
  'enum',
  'required',
  'properties',
  'additionalProperties',
  'items',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'title',
  'description',
]);

export const SUPPORTED_JSON_SCHEMA_TYPES = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
]);

export interface JsonSchemaDefinitionIssue {
  readonly path: string;
  readonly message: string;
}

/**
 * Validates that a custom contract schema only uses keywords the runtime
 * validator enforces, so stricter-looking but ignored keywords (pattern,
 * anyOf, uniqueItems, ...) are rejected at Spec validation time.
 */
export function validateJsonSchemaDefinition(
  schema: unknown,
  path = 'schema',
): JsonSchemaDefinitionIssue[] {
  const issues: JsonSchemaDefinitionIssue[] = [];
  const push = (issuePath: string, message: string): void => {
    issues.push({ path: issuePath, message });
  };
  const visit = (node: unknown, current: string): void => {
    if (typeof node === 'boolean') return;
    if (node === null || typeof node !== 'object' || Array.isArray(node)) {
      push(current, 'JSON Schema 必须是布尔值或对象');
      return;
    }
    const record = node as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!SUPPORTED_JSON_SCHEMA_KEYWORDS.has(key)) {
        push(`${current}.${key}`, `不支持的 JSON Schema 关键字 "${key}"`);
      }
    }
    if (record.type !== undefined) {
      let types: string[] | undefined;
      if (typeof record.type === 'string' && record.type.length > 0) {
        types = [record.type];
      } else if (
        Array.isArray(record.type) &&
        record.type.length > 0 &&
        record.type.every((entry): entry is string => typeof entry === 'string')
      ) {
        types = record.type;
      }
      if (types === undefined) {
        push(`${current}.type`, 'type 必须是类型名或类型名数组');
      } else {
        const unknownTypes = types.filter((entry) => !SUPPORTED_JSON_SCHEMA_TYPES.has(entry));
        if (unknownTypes.length > 0) {
          push(`${current}.type`, `不支持的 JSON Schema type：${unknownTypes.join(', ')}`);
        }
      }
    }
    if (record.enum !== undefined && !Array.isArray(record.enum)) {
      push(`${current}.enum`, 'enum 必须是数组');
    }
    if (
      record.required !== undefined &&
      (!Array.isArray(record.required) ||
        !record.required.every((entry) => typeof entry === 'string'))
    ) {
      push(`${current}.required`, 'required 必须是字符串数组');
    }
    if (
      record.additionalProperties !== undefined &&
      typeof record.additionalProperties !== 'boolean'
    ) {
      push(`${current}.additionalProperties`, 'additionalProperties 仅支持布尔值');
    }
    if (record.items !== undefined) {
      if (
        record.items === null ||
        Array.isArray(record.items) ||
        (typeof record.items !== 'object' && typeof record.items !== 'boolean')
      ) {
        push(`${current}.items`, 'items 仅支持单个 schema');
      } else {
        visit(record.items, `${current}.items`);
      }
    }
    if (record.properties !== undefined) {
      if (
        record.properties === null ||
        typeof record.properties !== 'object' ||
        Array.isArray(record.properties)
      ) {
        push(`${current}.properties`, 'properties 必须是对象');
      } else {
        for (const [key, sub] of Object.entries(record.properties as Record<string, unknown>)) {
          visit(sub, `${current}.properties.${key}`);
        }
      }
    }
    for (const key of ['minimum', 'maximum'] as const) {
      const value = record[key];
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
        push(`${current}.${key}`, `${key} 必须是有限数字`);
      }
    }
    for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems'] as const) {
      const value = record[key];
      if (
        value !== undefined &&
        (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
      ) {
        push(`${current}.${key}`, `${key} 必须是非负整数`);
      }
    }
  };
  visit(schema, path);
  return issues;
}
