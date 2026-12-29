import type { RoleSpec, WorkflowSpec } from './spec.js';
import type { BuiltinTemplateId } from './template-meta.js';
import { BUILTIN_TEMPLATE_IDS } from './template-meta.js';

const REVIEWER_ROLE: RoleSpec = {
  id: 'reviewer',
  prompt:
    '你是代码审查员。使用只读工具检查当前代码版本，只报告可定位的问题；最终回答只包含唯一 ```json 围栏，符合 review_result 契约（findings 可为空数组，但空时必须说明检查过什么）。',
  tools: ['read_file', 'glob', 'grep', 'memory_search', 'remember'],
  permissions: 'auto',
  memory: { scope: 'project', enabled: true },
} as const;

const FIXER_ROLE: RoleSpec = {
  id: 'fixer',
  prompt:
    '你是修复工程师。根据审查 findings 修改代码，只写 staging；最终回答只包含唯一 ```json 围栏，符合 fix_result 契约（fixes 覆盖所需 finding_id：up-to 至少覆盖全部阻断 findings，exact 覆盖全部 findings）。',
  tools: ['read_file', 'write_file', 'edit_file', 'apply_patch', 'glob', 'grep', 'run_command', 'memory_search', 'remember'],
  permissions: 'auto',
  memory: { scope: 'project', enabled: true },
} as const;

const ENCODER_ROLE: RoleSpec = {
  id: 'encoder',
  prompt:
    '你是编码工程师。按需求实现代码并写入 staging；最终回答只包含唯一 ```json 围栏，符合 code_result 契约（files 为 [{path}] 对象数组）。',
  tools: ['read_file', 'write_file', 'edit_file', 'apply_patch', 'glob', 'grep', 'run_command'],
  permissions: 'auto',
  memory: { scope: 'project', enabled: true },
};

/** Built-in template 1: encode/ingest → review → gate → fix → review loop. */
export const reviewFixLoopTemplate: WorkflowSpec = {
  specVersion: 1,
  id: 'review-fix-loop',
  name: '编码-审查-修复循环',
  description: '支持需求编码或既有代码摄入，审查后按条件修复并复审，循环有上限。',
  roles: [ENCODER_ROLE, REVIEWER_ROLE, FIXER_ROLE],
  state: {
    input_kind: { reducer: { kind: 'replace' }, type: 'string', initial: 'requirement' },
    requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
    code_input: { reducer: { kind: 'replace' }, type: 'ref' },
    code_v1: { reducer: { kind: 'replace' }, type: 'ref' },
    review_result: {
      reducer: { kind: 'replace' },
      type: 'findings',
      initial: { findings: [], summary: '' },
    },
    fixes: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
  },
  nodes: [
    { id: 'start', type: 'gate', condition: "state.input_kind === 'existing'" },
    {
      id: 'encode',
      type: 'agent',
      role: 'encoder',
      task: '按需求实现代码并写入 staging',
      inputs: ['requirement'],
      outputs: ['code_v1'],
      contract: 'code_result',
      memory: { read: 'role', write: 'role', topK: 6 },
      config: { maxToolRounds: 10 },
    },
    {
      id: 'ingest',
      type: 'tool',
      tool: 'copy_version',
      outputs: ['code_input'],
      config: { params: { sourceVersion: 'code_base', targetVersion: 'code_input' } },
    },
    {
      id: 'review',
      type: 'agent',
      role: 'reviewer',
      task: '审查当前代码版本并评估是否干净',
      inputs: ['code_v1', 'code_input', 'requirement'],
      outputs: ['review_result'],
      contract: 'review_result',
      memory: { read: 'role', write: 'role', topK: 6 },
    },
    { id: 'gate', type: 'gate', condition: 'needs_fix' },
    {
      id: 'fix',
      type: 'agent',
      role: 'fixer',
      task: '修复上一轮阻塞 findings',
      inputs: ['review_result', 'code_v1', 'code_input'],
      outputs: ['fixes', 'code_v1'],
      contract: 'fix_result',
      memory: { read: 'role', write: 'role', topK: 6 },
    },
  ],
  edges: [
    { from: 'start', to: 'encode', when: "state.input_kind !== 'existing'", label: '需求输入' },
    { from: 'start', to: 'ingest', when: "state.input_kind === 'existing'", label: '既有代码输入' },
    { from: 'encode', to: 'review', label: '编码完成' },
    { from: 'ingest', to: 'review', label: '摄入完成' },
    { from: 'review', to: 'gate', label: '审查完成' },
    { from: 'gate', to: 'fix', when: 'needs_fix', label: '需要修复' },
    { from: 'gate', to: 'fix', when: "state.roundsMode === 'exact' && state.fixRounds < state.maxIterations", label: '打磨轮' },
    { from: 'fix', to: 'review', label: '修复后复审' },
  ],
  entry: 'start',
  limits: {
    maxNodeExecutions: 60,
    maxFixRounds: 10,
    maxToolRounds: 20,
    maxTotalTokens: 200_000,
    maxSteps: 100,
    maxDepth: 2,
    maxSubworkflowDepth: 2,
  },
  memory: { enabled: true, read: 'role', write: 'role', topK: 6 },
  metadata: { tags: ['builtin', 'loop'], templateOf: 'review-fix-loop' },
};

/** Built-in template 2: parallel correctness ∥ security review → merge → fix loop. */
export const parallelReviewTemplate: WorkflowSpec = {
  specVersion: 1,
  id: 'parallel-review',
  name: '并行双视角审查',
  description: '正确性与安全性两个视角并行审查，确定性合并后进入修复循环。',
  roles: [REVIEWER_ROLE, FIXER_ROLE],
  state: {
    requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
    code_ref: { reducer: { kind: 'replace' }, type: 'ref' },
    findings_correctness: {
      reducer: { kind: 'replace' },
      type: 'findings',
      initial: { findings: [], summary: '' },
    },
    findings_security: {
      reducer: { kind: 'replace' },
      type: 'findings',
      initial: { findings: [], summary: '' },
    },
    review: {
      reducer: { kind: 'replace' },
      type: 'findings',
      initial: { findings: [], summary: '' },
    },
    fixes: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
  },
  nodes: [
    { id: 'prepare', type: 'gate', condition: 'always' },
    {
      id: 'review_correctness',
      type: 'agent',
      role: 'reviewer',
      task: '从正确性视角审查代码，关注逻辑缺陷与边界条件',
      inputs: ['code_ref', 'requirement'],
      outputs: ['findings_correctness'],
      contract: 'review_result',
      memory: { read: 'role', write: 'role', topK: 6 },
    },
    {
      id: 'review_security',
      type: 'agent',
      role: 'reviewer',
      task: '从安全性视角审查代码，关注注入、越权与敏感信息处理',
      inputs: ['code_ref', 'requirement'],
      outputs: ['findings_security'],
      contract: 'review_result',
      memory: { read: 'role', write: 'role', topK: 6 },
    },
    {
      id: 'merge_reviews',
      type: 'merge',
      strategy: 'findings',
      inputs: ['findings_correctness', 'findings_security'],
      outputs: ['review'],
      config: { dedupeBy: ['location', 'issue'], severityOrder: ['严重', '一般', '建议'] },
    },
    { id: 'gate', type: 'gate', condition: 'needs_fix' },
    {
      id: 'fix',
      type: 'agent',
      role: 'fixer',
      task: '修复合并后的阻塞 findings',
      inputs: ['review', 'code_ref'],
      outputs: ['fixes', 'code_ref'],
      contract: 'fix_result',
      memory: { read: 'role', write: 'role', topK: 6 },
    },
  ],
  edges: [
    { from: 'prepare', to: 'review_correctness' },
    { from: 'prepare', to: 'review_security' },
    { from: 'review_correctness', to: 'merge_reviews' },
    { from: 'review_security', to: 'merge_reviews' },
    { from: 'merge_reviews', to: 'gate' },
    { from: 'gate', to: 'fix', when: 'needs_fix' },
    { from: 'gate', to: 'fix', when: "state.roundsMode === 'exact' && state.fixRounds < state.maxIterations", label: '打磨轮' },
    { from: 'fix', to: 'review_correctness' },
    { from: 'fix', to: 'review_security' },
  ],
  entry: 'prepare',
  limits: {
    maxNodeExecutions: 80,
    maxFixRounds: 10,
    maxToolRounds: 20,
    maxTotalTokens: 260_000,
    maxSteps: 120,
    maxDepth: 2,
  },
  memory: { enabled: true, read: 'role', write: 'role', topK: 6 },
  metadata: { tags: ['builtin', 'parallel'], templateOf: 'parallel-review' },
};

/** Built-in template 3: single review used by `crw2 review` / subworkflow. */
export const singleReviewTemplate: WorkflowSpec = {
  specVersion: 1,
  id: 'single-review',
  name: '单次审查',
  description: '输入代码/需求 → 单次审查 → 结束。',
  roles: [REVIEWER_ROLE],
  state: {
    requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
    code_ref: { reducer: { kind: 'replace' }, type: 'ref' },
    review_result: {
      reducer: { kind: 'replace' },
      type: 'findings',
      initial: { findings: [], summary: '' },
    },
  },
  nodes: [
    {
      id: 'review',
      type: 'agent',
      role: 'reviewer',
      task: '审查输入的代码/需求并输出 review_result',
      inputs: ['code_ref', 'requirement'],
      outputs: ['review_result'],
      contract: 'review_result',
      memory: { read: 'role', write: 'none', topK: 6 },
    },
  ],
  edges: [],
  entry: 'review',
  limits: { maxNodeExecutions: 5, maxToolRounds: 10, maxTotalTokens: 80_000 },
  memory: { enabled: true, read: 'role', write: 'none', topK: 6 },
  metadata: { tags: ['builtin', 'single'], templateOf: 'single-review' },
};

/** Built-in template 4: chat session orchestrator routing to built-in workflows, ask, or restricted plans. */
export const chatSessionTemplate: WorkflowSpec = {
  specVersion: 1,
  id: 'chat-session',
  name: '会话编排',
  description: 'orchestrator 无工具路由到内置工作流或直接回复，白名单计划受控执行；会话不提供并行审查。',
  roles: [
    {
      id: 'orchestrator',
      prompt:
        '你是会话编排器。只输出结构化 intent/reply/plan，不调用任何工具；只能引用 orchestration 白名单。',
      tools: [],
      permissions: 'ask',
      memory: { scope: 'session', enabled: true },
    },
  ],
  state: {
    user_message: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
    requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
    input_kind: { reducer: { kind: 'replace' }, type: 'string', initial: 'requirement' },
    code_ref: { reducer: { kind: 'replace' }, type: 'ref' },
    orchestrator_route: { reducer: { kind: 'replace' }, type: 'route' },
    /** Session round context (CLI/session/config/message precedence inputs). */
    round_context: { reducer: { kind: 'replace' }, type: 'json' },
    round_resolution: { reducer: { kind: 'replace' }, type: 'json' },
    review_result: {
      reducer: { kind: 'replace' },
      type: 'findings',
      initial: { findings: [], summary: '' },
    },
    fixes: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
    code_v1: { reducer: { kind: 'replace' }, type: 'ref' },
  },
  nodes: [
    {
      id: 'orchestrator',
      type: 'orchestrator',
      role: 'orchestrator',
      task: '把用户消息路由为 code/review/review_fix/ask，或给出受限计划',
      inputs: ['user_message', 'round_context'],
      outputs: ['orchestrator_route', 'round_resolution', 'input_kind'],
      config: { mode: 'route', planContract: 'OrchestratorPlan' },
    },
    {
      id: 'review_fix',
      type: 'subworkflow',
      specRef: 'review-fix-loop',
      inputs: ['requirement', 'input_kind', 'maxIterations', 'roundsMode', 'severeOnly'],
      outputs: ['review_result', 'fixes', 'code_v1'],
    },
    {
      id: 'single_review',
      type: 'subworkflow',
      specRef: 'single-review',
      inputs: ['requirement', 'code_ref'],
      outputs: ['review_result'],
    },
  ],
  edges: [
    {
      from: 'orchestrator',
      to: 'review_fix',
      when: "state.orchestrator_route.intent === 'code' && state.orchestrator_route.plan_handled !== true",
      label: '编码-审查-修复循环',
    },
    {
      from: 'orchestrator',
      to: 'review_fix',
      when: "state.orchestrator_route.intent === 'review_fix' && state.orchestrator_route.plan_handled !== true",
      label: '修复循环',
    },
    {
      from: 'orchestrator',
      to: 'single_review',
      when: "state.orchestrator_route.intent === 'review' && state.orchestrator_route.plan_handled !== true",
      label: '单次审查',
    },
  ],
  entry: 'orchestrator',
  limits: {
    maxNodeExecutions: 30,
    maxDepth: 2,
    maxSubworkflowDepth: 2,
    maxSteps: 40,
    maxTotalTokens: 200_000,
  },
  orchestration: {
    // Sessions never offer parallel review (Design §2.4/§11).
    allowedTemplates: ['review-fix-loop', 'single-review'],
    allowedNodeTypes: ['agent', 'tool', 'gate', 'merge', 'human_approval'],
    allowedNodes: [
      { ref: 'review-fix-loop:review', type: 'agent', role: 'reviewer' },
      { ref: 'review-fix-loop:fix', type: 'agent', role: 'fixer' },
      { ref: 'single-review:review', type: 'agent', role: 'reviewer' },
    ],
    maxSteps: 8,
    maxDepth: 2,
    maxPlanBudget: { maxTokens: 40_000, maxToolRounds: 10, maxNodeExecutions: 12 },
  },
  memory: { enabled: true, read: 'role', write: 'role', topK: 6 },
  metadata: { tags: ['builtin', 'session'], templateOf: 'chat-session' },
};

/** Built-in template 5: custom example with branch, tool, human approval and subworkflow. */
export const customTemplate: WorkflowSpec = {
  specVersion: 1,
  id: 'custom',
  name: '自定义示例',
  description: '展示工具节点、人工审批分支、子工作流与确定性 merge 的骨架。',
  roles: [REVIEWER_ROLE, FIXER_ROLE],
  state: {
    requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
    code_ref: { reducer: { kind: 'replace' }, type: 'ref' },
    manifest_ref: { reducer: { kind: 'replace' }, type: 'ref' },
    review_result: {
      reducer: { kind: 'replace' },
      type: 'findings',
      initial: { findings: [], summary: '' },
    },
    fixes: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
    sub_review: {
      reducer: { kind: 'replace' },
      type: 'findings',
      initial: { findings: [], summary: '' },
    },
    merged_review: {
      reducer: { kind: 'mergeFindings' },
      type: 'findings',
      initial: { findings: [], summary: '' },
    },
  },
  nodes: [
    {
      id: 'prepare',
      type: 'tool',
      tool: 'compute_manifest',
      inputs: ['code_ref'],
      outputs: ['manifest_ref'],
      config: { params: { directory: 'workspace/code_v1', version: 'code_v1' } },
    },
    {
      id: 'review',
      type: 'agent',
      role: 'reviewer',
      task: '审查当前代码版本',
      inputs: ['code_ref'],
      outputs: ['review_result'],
      contract: 'review_result',
    },
    {
      id: 'approve',
      type: 'human_approval',
      prompt: '是否允许对存在阻塞 findings 的代码应用修复？',
      onDeny: 'merge',
      config: { approvalKind: 'manual', autoPolicy: 'never' },
    },
    {
      id: 'fix',
      type: 'agent',
      role: 'fixer',
      task: '应用修复到 staging',
      inputs: ['review_result'],
      outputs: ['fixes'],
      contract: 'fix_result',
    },
    {
      id: 'run_sub',
      type: 'subworkflow',
      specRef: 'single-review',
      inputs: ['code_ref'],
      outputs: ['sub_review'],
    },
    {
      id: 'merge',
      type: 'merge',
      strategy: 'findings',
      inputs: ['review_result', 'sub_review'],
      outputs: ['merged_review'],
    },
  ],
  edges: [
    { from: 'prepare', to: 'review' },
    { from: 'review', to: 'approve' },
    { from: 'approve', to: 'fix', when: 'approved', label: '批准修复' },
    { from: 'approve', to: 'merge', when: 'denied', label: '拒绝后只合并报告' },
    { from: 'fix', to: 'run_sub' },
    { from: 'run_sub', to: 'merge' },
  ],
  entry: 'prepare',
  limits: {
    maxNodeExecutions: 30,
    maxSubworkflowDepth: 2,
    maxDepth: 2,
    maxToolRounds: 15,
    maxTotalTokens: 120_000,
  },
  metadata: { tags: ['builtin', 'example'], templateOf: 'custom' },
};

/** All built-in templates keyed by id. */
export const BUILTIN_TEMPLATES: Readonly<Record<BuiltinTemplateId, WorkflowSpec>> = {
  'review-fix-loop': reviewFixLoopTemplate,
  'parallel-review': parallelReviewTemplate,
  'single-review': singleReviewTemplate,
  'chat-session': chatSessionTemplate,
  custom: customTemplate,
};

/** Returns a built-in template by id (validates id against the registry). */
export function getBuiltinTemplate(id: string): WorkflowSpec | undefined {
  if (!(BUILTIN_TEMPLATE_IDS as readonly string[]).includes(id)) return undefined;
  return BUILTIN_TEMPLATES[id as BuiltinTemplateId];
}

/** Lists built-in template ids. */
export function listBuiltinTemplateIds(): readonly BuiltinTemplateId[] {
  return BUILTIN_TEMPLATE_IDS;
}
