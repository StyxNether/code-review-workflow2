import { z } from 'zod';

/**
 * Tool categories used by Spec validation:
 * - `core`: filesystem / command tools reused from vendored core;
 * - `memory`: H2 role-memory wrappers (not H1 project/user memory);
 * - `workflow`: deterministic workflow tool-node operations.
 */
export type ToolCategory = 'core' | 'memory' | 'workflow';

export interface RegisteredToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly category: ToolCategory;
  readonly sideEffect: 'none' | 'staging' | 'external';
  /** Strict Zod schema for the tool params; never a free-form record. */
  readonly params: z.ZodType<Record<string, unknown>>;
}

const PathSchema = z.string().min(1, 'path 不能为空');

/** Hard upper bound for `run_command` timeouts (also caps model-provided values). */
export const MAX_COMMAND_TIMEOUT_MS = 600_000;

const TOOL_DEFINITIONS = [
  {
    name: 'read_file',
    description: '读取工作根内的文件内容',
    category: 'core',
    sideEffect: 'none',
    params: z.strictObject({
      path: PathSchema,
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
    }),
  },
  {
    name: 'write_file',
    description: '写入 staging 工作根内的文件',
    category: 'core',
    sideEffect: 'staging',
    params: z.strictObject({
      path: PathSchema,
      content: z.string(),
    }),
  },
  {
    name: 'edit_file',
    description: '在 staging 工作根内替换文本',
    category: 'core',
    sideEffect: 'staging',
    params: z.strictObject({
      path: PathSchema,
      oldText: z.string().min(1, 'oldText 不能为空'),
      newText: z.string(),
      replaceAll: z.boolean().optional(),
    }),
  },
  {
    name: 'apply_patch',
    description: '在 staging 工作根应用统一 diff 补丁',
    category: 'core',
    sideEffect: 'staging',
    params: z.strictObject({
      patch: z.string().min(1, 'patch 不能为空'),
    }),
  },
  {
    name: 'glob',
    description: '按 glob 模式列出文件',
    category: 'core',
    sideEffect: 'none',
    params: z.strictObject({
      pattern: z.string().min(1),
      path: z.string().min(1).optional(),
    }),
  },
  {
    name: 'grep',
    description: '按模式搜索文件内容',
    category: 'core',
    sideEffect: 'none',
    params: z.strictObject({
      pattern: z.string().min(1),
      path: z.string().min(1).optional(),
      glob: z.string().min(1).optional(),
      maxResults: z.number().int().min(1).max(1000).optional(),
    }),
  },
  {
    name: 'run_command',
    description: '在权限与审批约束下执行命令（--no-exec 时不注册）',
    category: 'core',
    sideEffect: 'external',
    params: z.strictObject({
      command: z.string().min(1, 'command 不能为空'),
      cwd: z.string().min(1).optional(),
      timeoutMs: z.number().int().min(1).max(MAX_COMMAND_TIMEOUT_MS).optional(),
    }),
  },
  {
    name: 'memory_search',
    description: '检索当前角色记忆（H2 角色记忆包装）',
    category: 'memory',
    sideEffect: 'none',
    params: z.strictObject({
      query: z.string().min(1),
      topK: z.number().int().min(1).max(50).optional(),
    }),
  },
  {
    name: 'remember',
    description: '向当前角色提交记忆候选（候选需校验后才提交）',
    category: 'memory',
    sideEffect: 'staging',
    params: z.strictObject({
      key: z.string().min(1).max(200),
      content: z.string().min(1).max(1000),
      kind: z.enum(['semantic', 'episodic', 'procedural']).optional(),
      importance: z.number().min(0).max(1).optional(),
      validFrom: z.string().min(1).optional(),
      validUntil: z.string().min(1).optional(),
      ttlSeconds: z.number().int().positive().max(60 * 60 * 24 * 3650).optional(),
      evidence: z
        .array(
          z.strictObject({
            type: z.enum(['run', 'round', 'finding', 'message', 'user_feedback', 'path']),
            ref: z.string().min(1),
            quote: z.string().min(1).optional(),
          }),
        )
        .min(1, '记忆候选必须带至少一条 evidence'),
    }),
  },
  {
    name: 'copy_version',
    description: '从既有版本创建 staging 工作根副本',
    category: 'workflow',
    sideEffect: 'staging',
    params: z.strictObject({
      sourceVersion: z.string().min(1),
      targetVersion: z.string().min(1),
    }),
  },
  {
    name: 'compute_manifest',
    description: '计算目录的 manifest 与版本指纹',
    category: 'workflow',
    sideEffect: 'none',
    params: z.strictObject({
      directory: z.string().min(1),
      version: z.string().min(1),
    }),
  },
  {
    name: 'validate_contract',
    description: '校验结构化产物是否符合契约',
    category: 'workflow',
    sideEffect: 'none',
    params: z.strictObject({
      contract: z.string().min(1),
      artifactRef: z.string().min(1),
    }),
  },
  {
    name: 'fingerprint',
    description: '计算文件或版本的确定性指纹',
    category: 'workflow',
    sideEffect: 'none',
    params: z.strictObject({
      manifestRef: z.string().min(1),
    }),
  },
  {
    name: 'merge_findings',
    description: '按 (location, issue) 确定性合并 findings',
    category: 'workflow',
    sideEffect: 'none',
    params: z.strictObject({
      inputs: z.array(z.string().min(1)).min(1),
      dedupeBy: z.tuple([z.literal('location'), z.literal('issue')]).optional(),
    }),
  },
  {
    name: 'propose_spec_patch',
    description: '提交 Spec 补丁提案（仅提案，需校验与审批）',
    category: 'workflow',
    sideEffect: 'none',
    params: z.strictObject({
      baseRevisionId: z.string().min(1),
      patch: z
        .array(
          z.strictObject({
            op: z.enum(['add', 'remove', 'replace', 'move', 'copy', 'test']),
            path: z.string().min(1),
            value: z.unknown().optional(),
            from: z.string().min(1).optional(),
          }),
        )
        .min(1)
        .max(200),
      rationale: z.string().min(1).max(2000),
    }),
  },
] as const satisfies readonly RegisteredToolDefinition[];

/** All tool names registered in M1 (core tool subset + memory wrappers + workflow tools). */
export const REGISTERED_TOOL_NAMES: readonly string[] = TOOL_DEFINITIONS.map((tool) => tool.name);
export type RegisteredToolName = (typeof TOOL_DEFINITIONS)[number]['name'];

/** Built-in tool registry keyed by tool name. */
export const BUILTIN_TOOL_REGISTRY: ReadonlyMap<string, RegisteredToolDefinition> = new Map(
  TOOL_DEFINITIONS.map((tool) => [tool.name, tool as unknown as RegisteredToolDefinition]),
);

/** Returns true when `name` is a registered tool name. */
export function isRegisteredTool(name: string): name is RegisteredToolName {
  return BUILTIN_TOOL_REGISTRY.has(name);
}

/**
 * Returns the Zod params schema for a registered tool, or undefined when the
 * tool is unknown. Used by Spec validation so tool-node params stay strictly
 * typed per tool instead of falling back to free-form records.
 */
export function getToolParamsSchema(name: string): z.ZodType<Record<string, unknown>> | undefined {
  return BUILTIN_TOOL_REGISTRY.get(name)?.params;
}

/** Tool names allowed as the built-in memory wrappers for a role. */
export const MEMORY_TOOL_NAMES = ['memory_search', 'remember'] as const;

/** Tools that require `--no-exec` to be enforced at runtime (not registered when disabled). */
export const EXEC_TOOL_NAME = 'run_command' as const;

/** Deterministic tools supported directly as `tool` nodes (no LLM tool loop). */
export const DETERMINISTIC_TOOL_NODE_NAMES = [
  'copy_version',
  'compute_manifest',
  'validate_contract',
  'fingerprint',
  'merge_findings',
  'propose_spec_patch',
] as const;
