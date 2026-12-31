import { parse as parseYaml } from 'yaml';
import { describeConditionError, listStateReferenceRoots } from './conditions.js';
import {
  DETERMINISTIC_TOOL_NODE_NAMES,
  getToolParamsSchema,
  isRegisteredTool,
  REGISTERED_TOOL_NAMES,
} from './tools.js';
import {
  BUILTIN_TEMPLATE_META,
  type BuiltinTemplateId,
} from './template-meta.js';
import { canonicalJson } from '@cra2/protocol';
import { validateStateValue } from './state.js';
import {
  allowedTypesForReducer,
  BUILTIN_CONTRACT_IDS,
  BUILTIN_ROLE_IDS,
  BUILTIN_ROLE_TOOLS,
  BUILTIN_STATE_DECLARATIONS,
  BUILTIN_STATE_KEYS,
  defaultInitialForType,
  defaultTypeForReducer,
  FORBIDDEN_OBJECT_KEYS,
  NODE_TYPES,
  WorkflowSpecSchema,
  validateJsonSchemaDefinition,
  type BuiltinRoleId,
  type NodeSpec,
  type NodeType,
  type RoleSpec,
  type StateReducerSpec,
  type StateValueType,
  type WorkflowSpec,
} from './spec-schema.js';

export * from './spec-schema.js';

export interface WorkflowSpecIssue {
  path: string;
  message: string;
}

export interface WorkflowSpecValidationResult {
  valid: boolean;
  issues: WorkflowSpecIssue[];
  errors: string[];
}

export interface ResolvedStateDeclaration {
  readonly key: string;
  readonly reducer: StateReducerSpec;
  readonly type: StateValueType;
  readonly initial: unknown;
  readonly builtin: boolean;
  readonly description?: string;
}

/**
 * Resolves the effective state declarations for a spec: built-in control keys
 * are always present, and spec-declared keys override initial/description
 * while staying compatible with control-key reducers.
 */
export function resolveStateDeclarations(spec: WorkflowSpec): Map<string, ResolvedStateDeclaration> {
  const declarations = new Map<string, ResolvedStateDeclaration>();
  for (const [key, declaration] of Object.entries(BUILTIN_STATE_DECLARATIONS)) {
    declarations.set(key, { key, ...declaration, builtin: true });
  }
  for (const [key, declared] of Object.entries(spec.state ?? {})) {
    const type = declared.type ?? defaultTypeForReducer(declared.reducer);
    const initial = declared.initial !== undefined ? declared.initial : defaultInitialForType(type);
    const existingBuiltin = declarations.get(key);
    declarations.set(key, {
      key,
      reducer: declared.reducer,
      type,
      initial,
      builtin: existingBuiltin !== undefined,
      ...(declared.description !== undefined ? { description: declared.description } : {}),
    });
  }
  return declarations;
}

export class WorkflowSpecError extends Error {
  readonly issues: WorkflowSpecIssue[];
  constructor(issues: WorkflowSpecIssue[]) {
    super(issues.map((issue) => `${issue.path}: ${issue.message}`).join('\n'));
    this.name = 'WorkflowSpecError';
    this.issues = issues;
  }
}

/** Parses raw JSON/YAML workflow text without semantic validation. */
export function parseWorkflowDocument(text: string, fileName = 'workflow.json'): unknown {
  if (/\.ya?ml$/i.test(fileName)) {
    try {
      return parseYaml(text);
    } catch (error) {
      throw new WorkflowSpecError([
        {
          path: '(root)',
          message: `YAML 解析失败：${error instanceof Error ? error.message : String(error)}`,
        },
      ]);
    }
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new WorkflowSpecError([
      {
        path: '(root)',
        message: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
      },
    ]);
  }
}

/** Parses a workflow spec and throws WorkflowSpecError with readable issues when invalid. */
export function parseWorkflowSpec(
  input: unknown,
  options: WorkflowSpecValidationOptions = {},
): WorkflowSpec {
  const result = validateWorkflowSpec(input, options);
  if (!result.valid) throw new WorkflowSpecError(result.issues);
  return WorkflowSpecSchema.parse(input);
}

/** Parses a YAML workflow spec string into a validated WorkflowSpec. */
export function parseWorkflowSpecYaml(
  yamlText: string,
  options: WorkflowSpecValidationOptions = {},
): WorkflowSpec {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (error) {
    throw new WorkflowSpecError([
      {
        path: '(root)',
        message: `YAML 解析失败：${error instanceof Error ? error.message : String(error)}`,
      },
    ]);
  }
  return parseWorkflowSpec(raw, options);
}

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

function reachabilityMap(
  nodes: readonly string[],
  adjacency: Map<string, string[]>,
): Map<string, Set<string>> {
  const reachable = new Map<string, Set<string>>();
  for (const start of nodes) {
    const seen = new Set<string>();
    const stack = [...(adjacency.get(start) ?? [])];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (seen.has(current)) continue;
      seen.add(current);
      for (const next of adjacency.get(current) ?? []) {
        if (!seen.has(next)) stack.push(next);
      }
    }
    reachable.set(start, seen);
  }
  return reachable;
}

function nodeInputKeys(node: NodeSpec): readonly string[] {
  return 'inputs' in node && node.inputs !== undefined ? node.inputs : [];
}

function nodeOutputKeys(node: NodeSpec): readonly string[] {
  return 'outputs' in node && node.outputs !== undefined ? node.outputs : [];
}

function toResult(issues: WorkflowSpecIssue[]): WorkflowSpecValidationResult {
  return {
    valid: issues.length === 0,
    issues,
    errors: issues.map((issue) => `${issue.path}: ${issue.message}`),
  };
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readPathValue(input: unknown, path: readonly PropertyKey[]): unknown {
  let current: unknown = input;
  for (const segment of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<PropertyKey, unknown>)[segment];
  }
  return current;
}

function validateJsonInitialValue(value: unknown): string | undefined {
  try {
    canonicalJson(value);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function validateInitialCompatibility(type: StateValueType, initial: unknown): string | undefined {
  const legacy = legacyInitialCompatibility(type, initial);
  if (legacy !== undefined) return legacy;
  return runRuntimeInitialCheck(type, initial);
}

/** Uses the runtime validator so spec validation matches createInitialState exactly. */
function runRuntimeInitialCheck(type: StateValueType, initial: unknown): string | undefined {
  try {
    validateStateValue(type, initial, 'initial');
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function legacyInitialCompatibility(type: StateValueType, initial: unknown): string | undefined {
  const isNonNegNumber = (value: unknown): boolean =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;
  switch (type) {
    case 'string':
      return typeof initial === 'string' ? undefined : '初始值必须是字符串';
    case 'number':
      return typeof initial === 'number' && Number.isFinite(initial)
        ? undefined
        : '初始值必须是有限数字';
    case 'boolean':
      return typeof initial === 'boolean' ? undefined : '初始值必须是布尔值';
    case 'array':
      return Array.isArray(initial) ? undefined : '初始值必须是数组';
    case 'object':
      return isPlainJsonObject(initial) ? undefined : '初始值必须是对象';
    case 'findings': {
      if (!isPlainJsonObject(initial) || !Array.isArray(initial.findings)) {
        return '初始值必须是 { findings: [...], summary: string }';
      }
      if (typeof initial.summary !== 'string') {
        return 'findings 初始值的 summary 必须是字符串';
      }
      return undefined;
    }
    case 'fixes': {
      if (!isPlainJsonObject(initial) || !Array.isArray(initial.fixes)) {
        return '初始值必须是 { fixes: [...] }';
      }
      if (
        initial.deleted !== undefined &&
        (!Array.isArray(initial.deleted) ||
          initial.deleted.some((item) => typeof item !== 'string'))
      ) {
        return 'fixes 初始值的 deleted 必须是字符串数组';
      }
      return undefined;
    }
    case 'usage': {
      if (
        !isPlainJsonObject(initial) ||
        !isNonNegNumber(initial.calls) ||
        !isNonNegNumber(initial.inputTokens) ||
        !isNonNegNumber(initial.outputTokens)
      ) {
        return '初始值必须是 usage 对象（calls/inputTokens/outputTokens 为非负数字）';
      }
      for (const optional of ['cachedTokens', 'reasoningTokens']) {
        if (initial[optional] !== undefined && !isNonNegNumber(initial[optional])) {
          return `usage 初始值的 ${optional} 必须是非负数字`;
        }
      }
      return undefined;
    }
    case 'error': {
      if (initial === null) return undefined;
      if (
        !isPlainJsonObject(initial) ||
        typeof initial.code !== 'string' ||
        initial.code.length === 0 ||
        typeof initial.message !== 'string' ||
        initial.message.length === 0
      ) {
        return '初始值必须是 null 或 { code, message } 错误对象';
      }
      return undefined;
    }
    case 'route':
      return isPlainJsonObject(initial) ? undefined : '初始值必须是路由对象';
    case 'ref': {
      if (initial === null) return undefined;
      if (
        !isPlainJsonObject(initial) ||
        typeof initial.kind !== 'string' ||
        typeof initial.ref !== 'string' ||
        (initial.sha256 !== undefined && typeof initial.sha256 !== 'string')
      ) {
        return 'ref 初始值必须是 null 或 { kind, ref, sha256? } 引用对象';
      }
      return undefined;
    }
    case 'json':
      return undefined;
  }
}

/**
 * Validates a workflow spec against the complete M1 Zod schema and semantic
 * rules (Design §5.1/§5.3). Returns readable path-prefixed issues instead of
 * throwing; Zod shape errors and semantic errors are combined.
 */
export interface WorkflowSpecValidationOptions {
  /** Additional registered templates (custom workflows) allowed in subworkflow / orchestration references. */
  readonly knownTemplates?: Readonly<Record<string, WorkflowSpec>>;
}

export function validateWorkflowSpec(
  input: unknown,
  options: WorkflowSpecValidationOptions = {},
): WorkflowSpecValidationResult {
  const parsed = WorkflowSpecSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const path = formatIssuePath(issue.path);
      if (issue.message.includes('Invalid discriminator value')) {
        const rawValue = readPathValue(input, issue.path);
        return {
          path,
          message: `未知节点类型 ${JSON.stringify(rawValue)}（允许：${NODE_TYPES.join(', ')}）`,
        };
      }
      return { path, message: issue.message };
    });
    return toResult(issues);
  }

  const spec = parsed.data;
  const issues: WorkflowSpecIssue[] = [];
  const push = (path: string, message: string): void => {
    issues.push({ path, message });
  };
  const templateMeta: Record<
    string,
    { nodes: readonly { id: string; type: NodeType; role?: string }[] }
  > = { ...BUILTIN_TEMPLATE_META };
  for (const [templateId, template] of Object.entries(options.knownTemplates ?? {})) {
    if (Object.hasOwn(templateMeta, templateId)) continue;
    templateMeta[templateId] = {
      nodes: template.nodes.map((node) => ({
        id: node.id,
        type: node.type,
        ...('role' in node && typeof node.role === 'string' ? { role: node.role } : {}),
      })),
    };
  }
  const isKnownTemplate = (templateId: string): boolean => Object.hasOwn(templateMeta, templateId);

  // ---- roles --------------------------------------------------------------
  const declaredRoleIds = new Set<string>();
  const rolesById = new Map<string, RoleSpec>();
  spec.roles.forEach((role, index) => {
    if (declaredRoleIds.has(role.id)) {
      push(`roles[${index}].id`, `角色 id "${role.id}" 重复`);
    } else {
      declaredRoleIds.add(role.id);
      rolesById.set(role.id, role);
    }
    if (role.prompt !== undefined && role.promptRef !== undefined) {
      push(`roles[${index}]`, `角色 "${role.id}" 不能同时设置 prompt 和 promptRef`);
    }
    if (role.tools !== undefined) {
      for (const [toolIndex, tool] of role.tools.entries()) {
        if (!isRegisteredTool(tool)) {
          push(
            `roles[${index}].tools[${toolIndex}]`,
            `角色 "${role.id}" 引用了未注册的工具 "${tool}"（已注册：${REGISTERED_TOOL_NAMES.join(', ')}）`,
          );
        }
      }
    }
  });
  const knownRoleIds = new Set<string>([...BUILTIN_ROLE_IDS, ...declaredRoleIds]);
  const isOrchestrationCapable = (roleId: string): boolean =>
    roleId === 'orchestrator' || rolesById.get(roleId)?.orchestration === true;
  const roleAllowedTools = (roleId: string): readonly string[] => {
    const declared = rolesById.get(roleId);
    if (declared?.tools !== undefined) return declared.tools;
    if ((BUILTIN_ROLE_IDS as readonly string[]).includes(roleId)) {
      return BUILTIN_ROLE_TOOLS[roleId as BuiltinRoleId];
    }
    return REGISTERED_TOOL_NAMES;
  };

  // ---- state declarations -------------------------------------------------
  const stateDeclarations = new Map<string, { reducerKind: string; type: StateValueType }>();
  for (const key of BUILTIN_STATE_KEYS) {
    const builtin = BUILTIN_STATE_DECLARATIONS[key]!;
    stateDeclarations.set(key, { reducerKind: builtin.reducer.kind, type: builtin.type });
  }
  for (const [key, declared] of Object.entries(spec.state ?? {})) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      push(`state.${key}`, `state key "${key}" 是保留属性名，不能使用`);
    }
    const type = declared.type ?? defaultTypeForReducer(declared.reducer);
    const allowed = allowedTypesForReducer(declared.reducer);
    if (!allowed.includes(type)) {
      push(
        `state.${key}.type`,
        `reducer "${declared.reducer.kind}" 不支持类型 "${type}"（允许：${allowed.join(', ')}）`,
      );
    }
    if (Object.prototype.hasOwnProperty.call(BUILTIN_STATE_DECLARATIONS, key)) {
      const builtin = BUILTIN_STATE_DECLARATIONS[key]!;
      if (declared.reducer.kind !== builtin.reducer.kind || type !== builtin.type) {
        push(
          `state.${key}`,
          `内置控制键 "${key}" 必须使用 reducer "${builtin.reducer.kind}" 与类型 "${builtin.type}"`,
        );
      }
    }
    if (declared.initial !== undefined) {
      const serializationError = validateJsonInitialValue(declared.initial);
      if (serializationError !== undefined) {
        push(`state.${key}.initial`, `初始值不可序列化为 JSON：${serializationError}`);
      }
    }
    stateDeclarations.set(key, { reducerKind: declared.reducer.kind, type });
  }
  const resolvedDeclarations = resolveStateDeclarations(spec);
  for (const [key, declaration] of resolvedDeclarations) {
    if (declaration.initial === undefined) continue;
    const error = validateInitialCompatibility(declaration.type, declaration.initial);
    if (error !== undefined) {
      push(`state.${key}.initial`, error);
    }
  }

  const knownContracts = new Set<string>([
    ...BUILTIN_CONTRACT_IDS,
    ...Object.keys(spec.contracts ?? {}),
  ]);

  // ---- nodes --------------------------------------------------------------
  const nodeIds = new Set<string>();
  spec.nodes.forEach((node, index) => {
    if (nodeIds.has(node.id)) {
      push(`nodes[${index}].id`, `节点 id "${node.id}" 重复`);
    } else {
      nodeIds.add(node.id);
    }
    if (FORBIDDEN_OBJECT_KEYS.has(node.id)) {
      push(`nodes[${index}].id`, `节点 id "${node.id}" 是保留属性名，不能使用`);
    } else if (stateDeclarations.has(node.id)) {
      push(
        `nodes[${index}].id`,
        `节点 id "${node.id}" 与 state key 同名；LangGraph 不允许节点名与状态通道同名，请重命名节点或 state key`,
      );
    }

    if (node.type === 'agent' || node.type === 'orchestrator') {
      if (!knownRoleIds.has(node.role)) {
        push(`nodes[${index}].role`, `节点 "${node.id}" 引用了未声明的角色 "${node.role}"`);
      } else if (node.type === 'orchestrator' && !isOrchestrationCapable(node.role)) {
        push(
          `nodes[${index}].role`,
          `orchestrator 节点 "${node.id}" 的角色 "${node.role}" 不具备编排能力（内置 orchestrator 或声明 orchestration: true）`,
        );
      }
    }

    for (const [inputIndex, key] of nodeInputKeys(node).entries()) {
      if (!stateDeclarations.has(key)) {
        push(
          `nodes[${index}].inputs[${inputIndex}]`,
          `节点 "${node.id}" 引用了未声明的 state key "${key}"`,
        );
      }
    }
    for (const [outputIndex, key] of nodeOutputKeys(node).entries()) {
      if (!stateDeclarations.has(key)) {
        push(
          `nodes[${index}].outputs[${outputIndex}]`,
          `节点 "${node.id}" 写入了未声明的 state key "${key}"`,
        );
      }
    }

    if (node.type === 'agent') {
      if (node.contract !== undefined && !knownContracts.has(node.contract)) {
        push(`nodes[${index}].contract`, `节点 "${node.id}" 引用了未定义的契约 "${node.contract}"`);
      }
      if (node.config?.baseVersion !== undefined) {
        const declaration = stateDeclarations.get(node.config.baseVersion);
        if (declaration === undefined) {
          push(
            `nodes[${index}].config.baseVersion`,
            `节点 "${node.id}" 的 baseVersion 引用了未声明的 state key "${node.config.baseVersion}"`,
          );
        } else if (declaration.type !== 'ref') {
          push(
            `nodes[${index}].config.baseVersion`,
            `节点 "${node.id}" 的 baseVersion "${node.config.baseVersion}" 必须是 ref 类型（当前为 ${declaration.type}）`,
          );
        }
      }
      const nodeBudget = node.budget;
      const budgetPairs: Array<[number | undefined, number | undefined, string]> = [
        [nodeBudget?.maxTokens, spec.limits.maxTotalTokens, 'budget.maxTokens'],
        [node.limits?.maxTotalTokens, spec.limits.maxTotalTokens, 'limits.maxTotalTokens'],
        [nodeBudget?.maxToolRounds, spec.limits.maxToolRounds, 'budget.maxToolRounds'],
        [node.limits?.maxToolRounds, spec.limits.maxToolRounds, 'limits.maxToolRounds'],
        [node.config?.maxToolRounds, spec.limits.maxToolRounds, 'config.maxToolRounds'],
        [
          nodeBudget?.maxNodeExecutions,
          spec.limits.maxNodeExecutions,
          'budget.maxNodeExecutions',
        ],
      ];
      for (const [value, limit, field] of budgetPairs) {
        if (value !== undefined && limit !== undefined && value > limit) {
          push(
            `nodes[${index}].${field}`,
            `节点 "${node.id}" 的 ${field} ${value} 超过工作流对应 limits 上限 ${limit}`,
          );
        }
      }
      const allowed = roleAllowedTools(node.role);
      const allow = node.tools?.allow;
      const deny = node.tools?.deny;
      if (allow !== undefined && deny !== undefined) {
        const overlap = allow.filter((tool) => deny.includes(tool));
        for (const tool of overlap) {
          push(`nodes[${index}].tools`, `节点 "${node.id}" 的工具 "${tool}" 同时出现在 allow 与 deny`);
        }
      }
      for (const [toolIndex, tool] of (allow ?? []).entries()) {
        if (!isRegisteredTool(tool)) {
          push(`nodes[${index}].tools.allow[${toolIndex}]`, `节点 "${node.id}" 引用了未注册的工具 "${tool}"`);
        } else if (!allowed.includes(tool)) {
          push(
            `nodes[${index}].tools.allow[${toolIndex}]`,
            `节点 "${node.id}" 的工具 "${tool}" 不在角色 "${node.role}" 允许的工具集内`,
          );
        }
      }
      for (const [toolIndex, tool] of (deny ?? []).entries()) {
        if (!isRegisteredTool(tool)) {
          push(`nodes[${index}].tools.deny[${toolIndex}]`, `节点 "${node.id}" 引用了未注册的工具 "${tool}"`);
        } else if (!allowed.includes(tool)) {
          push(
            `nodes[${index}].tools.deny[${toolIndex}]`,
            `节点 "${node.id}" 的工具 "${tool}" 不在角色 "${node.role}" 允许的工具集内`,
          );
        }
      }
      if (
        (node.contract === 'review_result' || node.contract === 'fix_result') &&
        (node.outputs ?? []).length > 0
      ) {
        const expectedType = node.contract === 'review_result' ? 'findings' : 'fixes';
        const outputs = node.outputs ?? [];
        const matching = outputs.some((key) => {
          const declaration = stateDeclarations.get(key);
          return declaration !== undefined && [expectedType, 'json'].includes(declaration.type);
        });
        if (!matching) {
          push(
            `nodes[${index}].outputs`,
            `节点 "${node.id}" 契约 ${node.contract} 至少需要一个类型为 ${expectedType} 或 json 的输出`,
          );
        }
      }
    }

    if (node.type === 'tool') {
      if (!isRegisteredTool(node.tool)) {
        push(
          `nodes[${index}].tool`,
          `节点 "${node.id}" 引用了未注册的工具 "${node.tool}"（已注册：${REGISTERED_TOOL_NAMES.join(', ')}）`,
        );
      } else {
        const paramsSchema = getToolParamsSchema(node.tool);
        const rawParams = node.config?.params ?? {};
        const paramsResult = paramsSchema!.safeParse(rawParams);
        if (!paramsResult.success) {
          for (const issue of paramsResult.error.issues) {
            const suffix = formatIssuePath(issue.path);
            push(
              suffix === '(root)'
                ? `nodes[${index}].config.params`
                : `nodes[${index}].config.params.${suffix}`,
              `工具 "${node.tool}" 参数无效：${issue.message}`,
            );
          }
        }
        if (!(DETERMINISTIC_TOOL_NODE_NAMES as readonly string[]).includes(node.tool)) {
          push(
            `nodes[${index}].tool`,
            `tool 节点 "${node.id}" 不支持工具 "${node.tool}"（确定性工具节点仅支持：${DETERMINISTIC_TOOL_NODE_NAMES.join(', ')}；需要该工具请改用 agent 节点）`,
          );
        }
      }
      if (node.tool === 'validate_contract' && isPlainJsonObject(node.config?.params)) {
        const contractName = node.config.params.contract;
        if (typeof contractName === 'string' && !knownContracts.has(contractName)) {
          push(
            `nodes[${index}].config.params.contract`,
            `validate_contract 引用了未定义的契约 "${contractName}"`,
          );
        }
      }
      if (node.tool === 'merge_findings') {
        for (const [outputIndex, key] of node.outputs.entries()) {
          const declaration = stateDeclarations.get(key);
          if (declaration !== undefined && declaration.reducerKind !== 'mergeFindings') {
            push(
              `nodes[${index}].outputs[${outputIndex}]`,
              `merge_findings 工具只能写入 mergeFindings reducer 的 key "${key}"（当前为 ${declaration.reducerKind}）`,
            );
          }
        }
      }
      if (node.tool === 'compute_manifest' || node.tool === 'fingerprint') {
        for (const [outputIndex, key] of node.outputs.entries()) {
          const declaration = stateDeclarations.get(key);
          if (
            declaration !== undefined &&
            !['ref', 'json', 'object', 'string'].includes(declaration.type)
          ) {
            push(
              `nodes[${index}].outputs[${outputIndex}]`,
              `工具 "${node.tool}" 的输出 "${key}" 类型应为 ref/json/object/string，实际为 ${declaration.type}`,
            );
          }
        }
      }
    }

    if (node.type === 'gate') {
      const conditionError = describeConditionError(node.condition);
      if (conditionError !== undefined) {
        push(
          `nodes[${index}].condition`,
          `条件 "${node.condition}" 无效：${conditionError}；只能使用命名条件或受控表达式`,
        );
      } else {
        for (const root of listStateReferenceRoots(node.condition)) {
          if (!stateDeclarations.has(root)) {
            push(
              `nodes[${index}].condition`,
              `条件 "${node.condition}" 引用了未声明的 state key "${root}"`,
            );
          }
        }
      }
      if (node.config?.namedCondition !== undefined && node.config.namedCondition !== node.condition) {
        push(
          `nodes[${index}].config.namedCondition`,
          `config.namedCondition "${node.config.namedCondition}" 与 condition "${node.condition}" 不一致`,
        );
      }
      if (node.config?.expression !== undefined && node.config.expression !== node.condition) {
        push(`nodes[${index}].config.expression`, 'config.expression 与 condition 不一致');
      }
    }

    if (node.type === 'merge') {
      for (const [outputIndex, key] of node.outputs.entries()) {
        const declaration = stateDeclarations.get(key);
        if (declaration === undefined) continue;
        if (
          node.strategy === 'findings' &&
          (declaration.type !== 'findings' ||
            (declaration.reducerKind !== 'mergeFindings' && declaration.reducerKind !== 'replace'))
        ) {
          push(
            `nodes[${index}].outputs[${outputIndex}]`,
            `merge 节点 "${node.id}" strategy=findings 的输出 "${key}" 必须使用 mergeFindings reducer 或 findings 类型 replace reducer（当前为 ${declaration.reducerKind}/${declaration.type}）`,
          );
        }
        if (node.strategy === 'usage' && declaration.reducerKind !== 'sumUsage') {
          push(
            `nodes[${index}].outputs[${outputIndex}]`,
            `merge 节点 "${node.id}" strategy=usage 的输出 "${key}" 必须使用 sumUsage reducer（当前为 ${declaration.reducerKind}）`,
          );
        }
        if (node.strategy === 'fixes' && !['replace', 'append'].includes(declaration.reducerKind)) {
          push(
            `nodes[${index}].outputs[${outputIndex}]`,
            `merge 节点 "${node.id}" strategy=fixes 的输出 "${key}" 必须使用 replace 或 append reducer（当前为 ${declaration.reducerKind}）`,
          );
        }
      }
    }

    if (node.type === 'subworkflow') {
      if (!isKnownTemplate(node.specRef)) {
        push(
          `nodes[${index}].specRef`,
          `subworkflow 节点 "${node.id}" 引用了未注册的模板 "${node.specRef}"（已注册：${Object.keys(templateMeta).join(', ')}）`,
        );
      } else if (node.specRef === spec.id) {
        push(`nodes[${index}].specRef`, `subworkflow 节点 "${node.id}" 不能直接引用自身 "${spec.id}"`);
      }
    }

    if (node.type === 'orchestrator') {
      if (node.config?.mode === 'plan' && spec.orchestration === undefined) {
        push(
          `nodes[${index}].config.mode`,
          `orchestrator 节点 "${node.id}" 使用 plan 模式时必须声明 orchestration 白名单`,
        );
      }
      if (
        node.config?.maxPlanSteps !== undefined &&
        spec.orchestration !== undefined &&
        node.config.maxPlanSteps > spec.orchestration.maxSteps
      ) {
        push(
          `nodes[${index}].config.maxPlanSteps`,
          `orchestrator 节点 "${node.id}" 的 maxPlanSteps ${node.config.maxPlanSteps} 超过 orchestration.maxSteps ${spec.orchestration.maxSteps}`,
        );
      }
      if (knownRoleIds.has(node.role)) {
        const roleTools = roleAllowedTools(node.role);
        if (roleTools.length > 0) {
          push(
            `nodes[${index}].role`,
            `orchestrator 节点 "${node.id}" 的角色 "${node.role}" 不允许暴露工具注册表（当前工具集非空）`,
          );
        }
      }
      for (const [outputIndex, key] of node.outputs.entries()) {
        const declaration = stateDeclarations.get(key);
        if (declaration !== undefined && declaration.reducerKind !== 'replace') {
          push(
            `nodes[${index}].outputs[${outputIndex}]`,
            `orchestrator 节点 "${node.id}" 的输出 "${key}" 必须使用 replace reducer`,
          );
        }
      }
    }
  });

  if (!nodeIds.has(spec.entry)) {
    push('entry', `入口节点 "${spec.entry}" 不存在`);
  }

  const adjacency = new Map<string, string[]>();
  for (const nodeId of nodeIds) adjacency.set(nodeId, []);
  const edgeKeys = new Set<string>();
  const outgoing = new Map<string, { unconditional: number; conditions: string[] }>();
  spec.edges.forEach((edge, index) => {
    const fromExists = nodeIds.has(edge.from);
    const toExists = nodeIds.has(edge.to);
    if (!fromExists) {
      push(`edges[${index}].from`, `边的起点 "${edge.from}" 不是已定义节点`);
    }
    if (!toExists) {
      push(`edges[${index}].to`, `边的终点 "${edge.to}" 不是已定义节点`);
    }
    if (fromExists && toExists) adjacency.get(edge.from)?.push(edge.to);
    if (edge.when !== undefined) {
      const conditionError = describeConditionError(edge.when);
      if (conditionError !== undefined) {
        push(
          `edges[${index}].when`,
          `条件 "${edge.when}" 无效：${conditionError}；只能使用命名条件或受控表达式`,
        );
      } else {
        for (const root of listStateReferenceRoots(edge.when)) {
          if (!stateDeclarations.has(root)) {
            push(
              `edges[${index}].when`,
              `条件 "${edge.when}" 引用了未声明的 state key "${root}"`,
            );
          }
        }
      }
    }
    const edgeKey = `${edge.from}\u0000${edge.to}\u0000${edge.when ?? ''}`;
    if (edgeKeys.has(edgeKey)) {
      push(
        `edges[${index}]`,
        `重复的边 "${edge.from}" -> "${edge.to}"${edge.when ? ` when ${edge.when}` : ''}`,
      );
    }
    edgeKeys.add(edgeKey);
    if (fromExists) {
      const info = outgoing.get(edge.from) ?? { unconditional: 0, conditions: [] };
      if (edge.when === undefined) info.unconditional += 1;
      else {
        if (info.conditions.includes(edge.when)) {
          push(`edges[${index}].when`, `节点 "${edge.from}" 存在重复条件 "${edge.when}"`);
        }
        info.conditions.push(edge.when);
      }
      outgoing.set(edge.from, info);
    }
  });

  for (const [from, info] of outgoing) {
    if (info.unconditional > 0 && info.conditions.length > 0) {
      push(
        'edges',
        `节点 "${from}" 不能同时使用无条件边与条件边（并行 fan-out 用无条件边，条件路由用 when）`,
      );
    }
  }

  spec.nodes.forEach((node, index) => {
    const outgoingEdges = spec.edges.filter((edge) => edge.from === node.id);
    if (node.type === 'gate' && outgoingEdges.length > 0) {
      const unconditional = outgoingEdges.filter((edge) => edge.when === undefined);
      const conditional = outgoingEdges.filter(
        (edge): edge is typeof edge & { when: string } => edge.when !== undefined,
      );
      if (unconditional.length > 0 && node.condition !== 'always') {
        push(
          `nodes[${index}].condition`,
          `gate 节点 "${node.id}" 使用无条件出边时 condition 必须为 "always"（当前 "${node.condition}"），否则请使用条件边`,
        );
      }
      if (
        conditional.length > 0 &&
        node.condition !== 'always' &&
        !conditional.some((edge) => edge.when === node.condition)
      ) {
        push(
          `nodes[${index}].condition`,
          `gate 节点 "${node.id}" 的 condition "${node.condition}" 必须与至少一条条件出边的 when 一致（或使用 "always" 作为路由占位）`,
        );
      }
    }
    if (
      node.type === 'human_approval' &&
      node.onDeny !== undefined &&
      outgoingEdges.some((edge) => edge.when === undefined)
    ) {
      push(
        `nodes[${index}].onDeny`,
        `human_approval 节点 "${node.id}" 的 onDeny 不能与无条件出边同时使用（批准分支请使用 when 条件边）`,
      );
    }
  });

  // parallel branch write-key conflicts: only unconditional fan-out forks
  // create concurrent branches; conditional edges from the same node are
  // mutually exclusive because the router picks the first matching edge.
  const unconditionalTargets = new Map<string, string[]>();
  for (const edge of spec.edges) {
    if (edge.when !== undefined) continue;
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) continue;
    const targets = unconditionalTargets.get(edge.from) ?? [];
    if (!targets.includes(edge.to)) targets.push(edge.to);
    unconditionalTargets.set(edge.from, targets);
  }
  const reachAvoiding = (start: string, blocked: string): Set<string> => {
    const seen = new Set<string>();
    const stack = [start];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current === blocked || seen.has(current)) continue;
      seen.add(current);
      for (const next of adjacency.get(current) ?? []) {
        if (next !== blocked && !seen.has(next)) stack.push(next);
      }
    }
    return seen;
  };
  const reachCache = new Map<string, Set<string>>();
  const reachMemo = (start: string, blocked: string): Set<string> => {
    const key = `${start}\u0000${blocked}`;
    const cached = reachCache.get(key);
    if (cached !== undefined) return cached;
    const computed = reachAvoiding(start, blocked);
    reachCache.set(key, computed);
    return computed;
  };
  const parallelPairs = new Map<string, { a: string; b: string }>();
  const addParallelPair = (a: string, b: string): void => {
    if (a === b) return;
    const [first, second] = a < b ? [a, b] : [b, a];
    parallelPairs.set(`${first}\u0000${second}`, { a: first, b: second });
  };
  for (const [fork, targets] of unconditionalTargets) {
    if (targets.length < 2) continue;
    for (let i = 0; i < targets.length; i += 1) {
      const t1 = targets[i]!;
      const reach1 = reachMemo(t1, fork);
      for (let j = i + 1; j < targets.length; j += 1) {
        const t2 = targets[j]!;
        if (t1 === t2) continue;
        const reach2 = reachMemo(t2, fork);
        // Compared with a plain exclusive-set difference, pairwise ordering is
        // checked directly so conditional targets of different parallel
        // branches (reachable from both sides via alternatives) are still
        // compared: two nodes ordered by reachability cannot run concurrently,
        // while unordered nodes can (even if a join reaches both).
        for (const a of reach1) {
          for (const b of reach2) {
            if (a === b) continue;
            if (reachMemo(a, fork).has(b) || reachMemo(b, fork).has(a)) continue;
            addParallelPair(a, b);
          }
        }
      }
    }
  }
  const nodesById = new Map(spec.nodes.map((node) => [node.id, node]));
  // Dynamic control keys are not declared node outputs but are written at
  // runtime (review→blockingCount, fix→fixRounds, findings merge→blockingCount,
  // human_approval→approvalDecision); account for them in parallel conflicts.
  const effectiveParallelWriteKeys = (node: NodeSpec): string[] => {
    const keys = new Set<string>(nodeOutputKeys(node));
    if (node.type === 'agent') {
      if (node.contract === 'review_result') {
        const outputs = nodeOutputKeys(node);
        const feedsFindingsMerge = spec.nodes.some(
          (candidate) =>
            candidate.type === 'merge' &&
            candidate.strategy === 'findings' &&
            candidate.inputs.some((input) => outputs.includes(input)),
        );
        if (!feedsFindingsMerge) keys.add('blockingCount');
      }
      if (node.contract === 'fix_result') keys.add('fixRounds');
    } else if (node.type === 'merge' && node.strategy === 'findings') {
      keys.add('blockingCount');
    } else if (node.type === 'human_approval') {
      keys.add('approvalDecision');
    } else if (node.type === 'orchestrator') {
      // Orchestrator round resolution always writes these builtin control keys
      // when round_context is present, even if they are not listed in outputs.
      keys.add('maxIterations');
      keys.add('roundsMode');
    }
    return [...keys];
  };
  for (const { a: aId, b: bId } of parallelPairs.values()) {
    const a = nodesById.get(aId);
    const b = nodesById.get(bId);
    if (a === undefined || b === undefined) continue;
    const aOutputs = effectiveParallelWriteKeys(a);
    const bOutputs = effectiveParallelWriteKeys(b);
    if (aOutputs.length === 0 || bOutputs.length === 0) continue;
    const shared = aOutputs.filter((key) => bOutputs.includes(key));
    for (const key of shared) {
      const declaration = stateDeclarations.get(key);
      if (declaration === undefined) continue;
      if (!['mergeFindings', 'sumUsage', 'errorLatch'].includes(declaration.reducerKind)) {
        const bIndex = spec.nodes.findIndex((candidate) => candidate.id === bId);
        push(
          `nodes[${bIndex}].outputs`,
          `并行分支 "${aId}" 与 "${bId}" 同时写入 state key "${key}"，其 reducer 为 ${declaration.reducerKind}，会产生不确定覆盖（只允许 mergeFindings/sumUsage/errorLatch 或写入独立 key）`,
        );
      }
    }
  }

  // human_approval onDeny participates in graph reachability/cycles.
  for (const node of spec.nodes) {
    if (
      node.type === 'human_approval' &&
      node.onDeny !== undefined &&
      nodeIds.has(node.id) &&
      nodeIds.has(node.onDeny)
    ) {
      adjacency.get(node.id)?.push(node.onDeny);
    }
  }

  if (nodeIds.has(spec.entry)) {
    const reachableFromEntry = reachabilityMap([...nodeIds], adjacency).get(spec.entry) ?? new Set();
    spec.nodes.forEach((node, index) => {
      if (node.id !== spec.entry && !reachableFromEntry.has(node.id)) {
        push(`nodes[${index}]`, `节点 "${node.id}" 从入口 "${spec.entry}" 不可达`);
      }
    });
  }

  spec.nodes.forEach((node, index) => {
    if (node.type === 'human_approval' && node.onDeny !== undefined && !nodeIds.has(node.onDeny)) {
      push(
        `nodes[${index}].onDeny`,
        `human_approval 节点 "${node.id}" 的 onDeny 目标 "${node.onDeny}" 不存在`,
      );
    }
  });

  const cycle = findCycle(nodeIds, adjacency);
  if (cycle !== undefined) {
    const hasLoopBound =
      (spec.limits.maxNodeExecutions ?? 0) > 0 || (spec.limits.maxFixRounds ?? 0) > 0;
    if (!hasLoopBound) {
      push(
        'limits',
        `工作流包含循环（${cycle.join(' -> ')}），必须在 limits 中设置 maxNodeExecutions 或 maxFixRounds`,
      );
    }
  }

  // subworkflow depth vs workflow limits
  spec.nodes.forEach((node, index) => {
    if (node.type === 'subworkflow') {
      const depthLimit = node.config?.depthLimit ?? spec.limits.maxSubworkflowDepth ?? 2;
      if (spec.limits.maxDepth !== undefined && depthLimit > spec.limits.maxDepth) {
        push(
          `nodes[${index}].config.depthLimit`,
          `subworkflow 节点 "${node.id}" 的 depthLimit ${depthLimit} 超过工作流 limits.maxDepth ${spec.limits.maxDepth}`,
        );
      }
    }
  });

  // orchestration whitelist validation
  if (spec.orchestration !== undefined) {
    const orch = spec.orchestration;
    const seenTemplates = new Set<string>();
    orch.allowedTemplates.forEach((template, index) => {
      if (!isKnownTemplate(template)) {
        push(
          `orchestration.allowedTemplates[${index}]`,
          `allowedTemplates 引用了未注册的模板 "${template}"`,
        );
      }
      if (seenTemplates.has(template)) {
        push(`orchestration.allowedTemplates[${index}]`, `allowedTemplates 重复项 "${template}"`);
      }
      seenTemplates.add(template);
    });
    const seenTypes = new Set<string>();
    orch.allowedNodeTypes.forEach((type, index) => {
      if (seenTypes.has(type)) {
        push(`orchestration.allowedNodeTypes[${index}]`, `allowedNodeTypes 重复项 "${type}"`);
      }
      seenTypes.add(type);
    });
    const seenRefs = new Set<string>();
    orch.allowedNodes.forEach((allowed, index) => {
      if (seenRefs.has(allowed.ref)) {
        push(`orchestration.allowedNodes[${index}].ref`, `allowedNodes 重复引用 "${allowed.ref}"`);
      }
      seenRefs.add(allowed.ref);
      if (allowed.role !== undefined && !knownRoleIds.has(allowed.role)) {
        push(
          `orchestration.allowedNodes[${index}].role`,
          `allowedNodes "${allowed.ref}" 引用了未声明的角色 "${allowed.role}"`,
        );
      }
      if (allowed.ref.includes(':')) {
        const parts = allowed.ref.split(':');
        if (parts.length !== 2 || parts[0]!.length === 0 || parts[1]!.length === 0) {
          push(
            `orchestration.allowedNodes[${index}].ref`,
            `allowedNodes 引用 "${allowed.ref}" 必须形如 <template>:<node>（恰好一个冒号）`,
          );
          return;
        }
        const [templateId, nodeId] = parts as [string, string];
        if (!seenTemplates.has(templateId)) {
          push(
            `orchestration.allowedNodes[${index}].ref`,
            `allowedNodes "${allowed.ref}" 引用的模板 "${templateId}" 不在 allowedTemplates 白名单`,
          );
        }
        const meta = Object.hasOwn(templateMeta, templateId) ? templateMeta[templateId] : undefined;
        if (meta === undefined) {
          push(
            `orchestration.allowedNodes[${index}].ref`,
            `allowedNodes "${allowed.ref}" 引用了未注册的模板 "${templateId ?? ''}"`,
          );
        } else {
          const target = meta.nodes.find((node) => node.id === nodeId);
          if (target === undefined) {
            push(
              `orchestration.allowedNodes[${index}].ref`,
              `allowedNodes "${allowed.ref}" 引用了模板 "${templateId}" 中不存在的节点 "${nodeId ?? ''}"`,
            );
          } else if (target.type !== allowed.type) {
            push(
              `orchestration.allowedNodes[${index}].type`,
              `allowedNodes "${allowed.ref}" 类型 ${allowed.type} 与模板节点类型 ${target.type} 不一致`,
            );
          } else if (allowed.role !== undefined && target.role === undefined) {
            push(
              `orchestration.allowedNodes[${index}].role`,
              `allowedNodes "${allowed.ref}" 的模板节点没有角色，不能指定 role "${allowed.role}"`,
            );
          } else if (
            allowed.role !== undefined &&
            target.role !== undefined &&
            target.role !== allowed.role
          ) {
            push(
              `orchestration.allowedNodes[${index}].role`,
              `allowedNodes "${allowed.ref}" 角色 ${allowed.role} 与模板节点角色 ${target.role} 不一致`,
            );
          }
        }
      } else {
        const local = spec.nodes.find((node) => node.id === allowed.ref);
        if (local === undefined) {
          push(
            `orchestration.allowedNodes[${index}].ref`,
            `allowedNodes "${allowed.ref}" 既不是当前 Spec 节点，也不是 "<template>:<node>" 引用`,
          );
        } else {
          if (local.type !== allowed.type) {
            push(
              `orchestration.allowedNodes[${index}].type`,
              `allowedNodes "${allowed.ref}" 类型 ${allowed.type} 与当前节点类型 ${local.type} 不一致`,
            );
          }
          if (
            allowed.role !== undefined &&
            (local.type === 'agent' || local.type === 'orchestrator') &&
            local.role !== allowed.role
          ) {
            push(
              `orchestration.allowedNodes[${index}].role`,
              `allowedNodes "${allowed.ref}" 角色 ${allowed.role} 与当前节点角色 ${local.role} 不一致`,
            );
          }
        }
      }
    });
    if (
      orch.allowedTemplates.length === 0 &&
      orch.allowedNodeTypes.length === 0 &&
      orch.allowedNodes.length === 0
    ) {
      push(
        'orchestration',
        'orchestration 至少需要声明 allowedTemplates、allowedNodeTypes 或 allowedNodes 之一',
      );
    }
    if (spec.limits.maxDepth !== undefined && orch.maxDepth > spec.limits.maxDepth) {
      push(
        'orchestration.maxDepth',
        `orchestration.maxDepth ${orch.maxDepth} 超过工作流 limits.maxDepth ${spec.limits.maxDepth}`,
      );
    }
    if (spec.limits.maxSteps !== undefined && orch.maxSteps > spec.limits.maxSteps) {
      push(
        'orchestration.maxSteps',
        `orchestration.maxSteps ${orch.maxSteps} 超过工作流 limits.maxSteps ${spec.limits.maxSteps}`,
      );
    }
    const budgetChecks: Array<{
      key: 'maxTokens' | 'maxToolRounds' | 'maxNodeExecutions';
      limitKey: 'maxTotalTokens' | 'maxToolRounds' | 'maxNodeExecutions';
    }> = [
      { key: 'maxTokens', limitKey: 'maxTotalTokens' },
      { key: 'maxToolRounds', limitKey: 'maxToolRounds' },
      { key: 'maxNodeExecutions', limitKey: 'maxNodeExecutions' },
    ];
    for (const check of budgetChecks) {
      const planValue = orch.maxPlanBudget[check.key];
      const limitValue = spec.limits[check.limitKey];
      if (planValue !== undefined && limitValue !== undefined && planValue > limitValue) {
        push(
          `orchestration.maxPlanBudget.${check.key}`,
          `orchestration.maxPlanBudget.${check.key} ${planValue} 超过工作流 limits.${check.limitKey} ${limitValue}`,
        );
      }
    }
  }

  spec.nodes.forEach((node, index) => {
    if (node.type === 'orchestrator' && spec.orchestration === undefined) {
      push(
        `nodes[${index}]`,
        `orchestrator 节点 "${node.id}" 需要 workflow 提供 orchestration 白名单`,
      );
    }
  });

  for (const [name, ref] of Object.entries(spec.contracts ?? {})) {
    if (typeof ref === 'string') {
      if (ref.trim().length === 0) {
        push(`contracts.${name}`, '契约引用不能为空白字符串');
      } else if (!knownContracts.has(ref) && !(BUILTIN_CONTRACT_IDS as readonly string[]).includes(ref)) {
        push(`contracts.${name}`, `契约 "${name}" 引用了未定义的契约 "${ref}"`);
      }
    } else {
      for (const issue of validateJsonSchemaDefinition(ref, `contracts.${name}`)) {
        push(issue.path, issue.message);
      }
    }
  }
  spec.nodes.forEach((node, index) => {
    if (
      node.type === 'agent' &&
      node.contract !== undefined &&
      !(BUILTIN_CONTRACT_IDS as readonly string[]).includes(node.contract) &&
      (node.outputs ?? []).length === 0
    ) {
      push(
        `nodes[${index}].outputs`,
        `节点 "${node.id}" 使用自定义契约 "${node.contract}" 时必须声明至少一个 output 以承接结果`,
      );
    }
  });

  return toResult(issues);
}

export type { BuiltinTemplateId };
