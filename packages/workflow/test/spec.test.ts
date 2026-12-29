import { describe, expect, it } from 'vitest';
import {
  NODE_TYPES,
  WorkflowSpecError,
  parseWorkflowSpec,
  parseWorkflowSpecYaml,
  validateWorkflowSpec,
} from '../src/index.js';

type JsonObject = Record<string, unknown>;

function nodesOf(spec: JsonObject): JsonObject[] {
  return spec.nodes as JsonObject[];
}
function edgesOf(spec: JsonObject): JsonObject[] {
  return spec.edges as JsonObject[];
}
function stateOf(spec: JsonObject): JsonObject {
  return spec.state as JsonObject;
}
function rolesOf(spec: JsonObject): JsonObject[] {
  return spec.roles as JsonObject[];
}

function makeValidSpec(): JsonObject {
  return {
    specVersion: 1,
    id: 'demo-workflow',
    name: '演示工作流',
    description: '编码 → 审查 → 条件修复 → 复审',
    roles: [
      {
        id: 'encoder',
        prompt: '你负责按需求实现代码。',
        tools: ['read_file', 'write_file'],
        permissions: { mode: 'auto' },
        memory: { scope: 'project', enabled: true },
        model: 'provider/model',
        thinking: 'medium',
      },
      { id: 'reviewer', promptRef: 'prompts/reviewer.md', permissions: 'ask' },
      { id: 'fixer', prompt: '你负责修复审查发现的问题。' },
    ],
    state: {
      requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      code_ref: { reducer: { kind: 'replace' }, type: 'ref' },
      review_state: {
        reducer: { kind: 'replace' },
        type: 'findings',
        initial: { findings: [], summary: '' },
      },
      findings_a: {
        reducer: { kind: 'mergeFindings' },
        type: 'findings',
        initial: { findings: [], summary: '' },
      },
      findings_b: {
        reducer: { kind: 'mergeFindings' },
        type: 'findings',
        initial: { findings: [], summary: '' },
      },
      merged: {
        reducer: { kind: 'mergeFindings' },
        type: 'findings',
        initial: { findings: [], summary: '' },
      },
      fixes: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
      history: { reducer: { kind: 'append', dedupeBy: ['id'] }, type: 'array' },
    },
    nodes: [
      {
        id: 'encode',
        type: 'agent',
        role: 'encoder',
        task: '实现需求',
        inputs: ['requirement'],
        outputs: ['code_ref'],
        contract: 'code_result',
        limits: { maxToolRounds: 10, timeoutMs: 300_000 },
        retry: { maxAttempts: 2, retryOn: ['contract'], backoffMs: 100 },
        budget: { maxTokens: 20_000 },
        config: { maxToolRounds: 8, compactionThreshold: 0.8 },
      },
      {
        id: 'review',
        type: 'agent',
        role: 'reviewer',
        task: '审查当前代码版本',
        inputs: ['code_ref'],
        outputs: ['review_state'],
        contract: 'review_result',
        memory: { read: 'role', write: 'role', topK: 6 },
      },
      { id: 'gate', type: 'gate', condition: 'needs_fix' },
      {
        id: 'fix',
        type: 'agent',
        role: 'fixer',
        task: '修复阻塞问题',
        inputs: ['review_state'],
        outputs: ['fixes'],
        contract: 'fix_result',
      },
    ],
    edges: [
      { from: 'encode', to: 'review', label: '编码完成' },
      { from: 'review', to: 'gate' },
      { from: 'gate', to: 'fix', when: 'needs_fix' },
      { from: 'fix', to: 'review', when: 'state.fixRounds < state.maxIterations' },
    ],
    entry: 'encode',
    limits: {
      maxNodeExecutions: 50,
      maxFixRounds: 3,
      maxToolRounds: 20,
      maxTotalTokens: 200_000,
      maxSteps: 80,
      maxDepth: 2,
      maxSubworkflowDepth: 2,
    },
    contracts: {
      review_result: { type: 'object', required: ['findings', 'summary'] },
    },
    memory: { enabled: true, read: 'role', write: 'role', topK: 6 },
    metadata: { tags: ['test'], templateOf: 'demo-workflow' },
  };
}

describe('WorkflowSpec schema and validation', () => {
  it('accepts a complete spec with all state reducers and node configs', () => {
    const spec = makeValidSpec();
    const result = validateWorkflowSpec(spec);
    expect(result.valid, result.errors.join('\n')).toBe(true);
    const parsed = parseWorkflowSpec(spec);
    expect(parsed.id).toBe('demo-workflow');
    expect(parsed.nodes.map((node) => node.type)).toEqual(['agent', 'agent', 'gate', 'agent']);
  });

  it('exposes all documented node types', () => {
    expect(NODE_TYPES).toEqual([
      'agent',
      'tool',
      'gate',
      'merge',
      'human_approval',
      'subworkflow',
      'orchestrator',
    ]);
  });

  it('accepts a minimal spec with built-in roles and no state section', () => {
    const minimal = {
      specVersion: 1,
      id: 'single-review',
      name: '单次审查',
      roles: [],
      nodes: [{ id: 'review', type: 'agent', role: 'reviewer', task: '审查代码' }],
      edges: [],
      entry: 'review',
      limits: {},
    };
    const result = validateWorkflowSpec(minimal);
    expect(result.valid, result.errors.join('\n')).toBe(true);
  });

  it('rejects unknown node types with a readable error', () => {
    const spec = makeValidSpec();
    nodesOf(spec)[0]!.type = 'script';
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('nodes[0].type');
    expect(result.errors.join('\n')).toContain('未知节点类型');
    expect(result.errors.join('\n')).toContain('script');
  });

  it('rejects invalid specVersion and unknown fields', () => {
    const badVersion = { ...makeValidSpec(), specVersion: 2 };
    expect(validateWorkflowSpec(badVersion).errors.join('\n')).toContain('specVersion 必须为 1');

    const spec = makeValidSpec();
    nodesOf(spec)[0]!.typo = true;
    const fieldResult = validateWorkflowSpec(spec);
    expect(fieldResult.valid).toBe(false);
    expect(fieldResult.errors.join('\n')).toContain('nodes[0]');
    expect(fieldResult.errors.join('\n')).toContain('typo');
  });

  it('rejects per-type unknown config keys and free-form config records', () => {
    const spec = makeValidSpec();
    nodesOf(spec)[0]!.config = { maxToolRounds: 5, free: 'anything' };
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('nodes[0].config');
    expect(result.errors.join('\n')).toContain('free');

    const gateSpec = makeValidSpec();
    nodesOf(gateSpec)[2]!.config = { condition: 'clean' };
    const gateResult = validateWorkflowSpec(gateSpec);
    expect(gateResult.valid).toBe(false);
    expect(gateResult.errors.join('\n')).toContain('nodes[2].config');
  });

  it('validates tool node params against the registered tool strict schema', () => {
    const spec = makeValidSpec();
    Object.assign(stateOf(spec), { copy_ref: { reducer: { kind: 'replace' }, type: 'ref' } });
    nodesOf(spec).push({
      id: 'copy',
      type: 'tool',
      tool: 'copy_version',
      outputs: ['copy_ref'],
      config: { params: { sourceVersion: 'code_v1', targetVersion: 'code_v2', extra: true } },
    });
    const bad = validateWorkflowSpec(spec);
    expect(bad.valid).toBe(false);
    expect(bad.errors.join('\n')).toContain('nodes[4].config.params');
    expect(bad.errors.join('\n')).toContain('extra');

    const missing = makeValidSpec();
    Object.assign(stateOf(missing), { copy_ref: { reducer: { kind: 'replace' }, type: 'ref' } });
    nodesOf(missing).push({
      id: 'copy',
      type: 'tool',
      tool: 'run_command',
      outputs: ['copy_ref'],
      config: { params: {} },
    });
    const missingResult = validateWorkflowSpec(missing);
    expect(missingResult.valid).toBe(false);
    expect(missingResult.errors.join('\n')).toContain('command');
  });

  it('rejects unknown tools on tool nodes and role tool lists', () => {
    const spec = makeValidSpec();
    nodesOf(spec).push({
      id: 'mystery',
      type: 'tool',
      tool: 'not_a_tool',
      outputs: ['code_ref'],
    });
    rolesOf(spec)[0]!.tools = ['read_file', 'not_a_tool'];
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('未注册的工具 "not_a_tool"');
  });

  it('rejects duplicate node and role ids', () => {
    const spec = makeValidSpec();
    rolesOf(spec).push({ id: 'fixer', prompt: '重复角色' });
    nodesOf(spec).push({ id: 'review', type: 'gate', condition: 'clean' });
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('roles[3].id: 角色 id "fixer" 重复');
    expect(result.errors).toContain('nodes[4].id: 节点 id "review" 重复');
  });

  it('rejects invalid node ids', () => {
    const spec = makeValidSpec();
    nodesOf(spec)[0]!.id = '1bad id';
    const result = validateWorkflowSpec(spec);
    expect(result.errors.join('\n')).toContain('nodes[0].id');
    expect(result.errors.join('\n')).toContain('节点 id 必须以字母开头');
  });

  it('rejects edges whose endpoints do not exist and missing entry', () => {
    const spec = makeValidSpec();
    edgesOf(spec).push({ from: 'missing_from', to: 'missing_to' });
    spec.entry = 'ghost';
    const result = validateWorkflowSpec(spec);
    expect(result.errors).toContain('edges[4].from: 边的起点 "missing_from" 不是已定义节点');
    expect(result.errors).toContain('edges[4].to: 边的终点 "missing_to" 不是已定义节点');
    expect(result.errors).toContain('entry: 入口节点 "ghost" 不存在');
  });

  it('rejects duplicate edges and mixed conditional/unconditional outgoing edges', () => {
    const spec = makeValidSpec();
    edgesOf(spec).push({ from: 'encode', to: 'review', label: '重复' });
    const dup = validateWorkflowSpec(spec);
    expect(dup.valid).toBe(false);
    expect(dup.errors.join('\n')).toContain('重复的边');

    const mixed = makeValidSpec();
    edgesOf(mixed).push({ from: 'gate', to: 'encode', label: '无条件' });
    const mixedResult = validateWorkflowSpec(mixed);
    expect(mixedResult.valid).toBe(false);
    expect(mixedResult.errors.join('\n')).toContain('不能同时使用无条件边与条件边');
  });

  it('requires roles for agent/orchestrator and validates role references', () => {
    const spec = makeValidSpec();
    spec.roles = [];
    nodesOf(spec)[0]!.role = 'ghost_role';
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('引用了未声明的角色 "ghost_role"');
  });

  it('rejects a role that sets both prompt and promptRef', () => {
    const spec = makeValidSpec();
    rolesOf(spec)[0] = { ...rolesOf(spec)[0]!, id: 'encoder', prompt: 'a', promptRef: 'b.md' };
    const result = validateWorkflowSpec(spec);
    expect(result.errors.join('\n')).toContain('不能同时设置 prompt 和 promptRef');
  });

  it('requires a loop bound when the graph contains a cycle', () => {
    const unbounded = makeValidSpec();
    unbounded.limits = {};
    const result = validateWorkflowSpec(unbounded);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('limits');
    expect(result.errors.join('\n')).toContain('循环');

    const bounded = makeValidSpec();
    bounded.limits = { maxNodeExecutions: 20 };
    expect(validateWorkflowSpec(bounded).valid).toBe(true);
  });

  it('rejects unsafe condition expressions and unknown named conditions', () => {
    const spec = makeValidSpec();
    edgesOf(spec)[2]!.when = 'eval(process.env.SECRET)';
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('edges[2].when');
    expect(result.errors.join('\n')).toContain('只能使用命名条件或受控表达式');

    const unknownNamed = makeValidSpec();
    edgesOf(unknownNamed)[2]!.when = 'is_awesome';
    const namedResult = validateWorkflowSpec(unknownNamed);
    expect(namedResult.valid).toBe(false);
    expect(namedResult.errors.join('\n')).toContain('edges[2].when');
  });

  it('validates gate node conditions and config consistency', () => {
    const spec = makeValidSpec();
    nodesOf(spec)[2]!.condition = 'state.fixRounds >= 5';
    nodesOf(spec)[2]!.config = { expression: 'state.fixRounds >= 5' };
    edgesOf(spec)[2]!.when = 'state.fixRounds >= 5';
    const exprResult = validateWorkflowSpec(spec);
    expect(exprResult.valid, exprResult.errors.join('\n')).toBe(true);

    const mismatch = makeValidSpec();
    nodesOf(mismatch)[2]!.config = { namedCondition: 'clean' };
    const result = validateWorkflowSpec(mismatch);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('config.namedCondition');
  });

  it('detects parallel branch write-key conflicts unless reducer is merge-safe', () => {
    const conflict = makeValidSpec();
    Object.assign(stateOf(conflict), {
      left: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
    });
    nodesOf(conflict).push(
      {
        id: 'branch_a',
        type: 'tool',
        tool: 'fingerprint',
        outputs: ['left'],
        config: { params: { manifestRef: 'm1' } },
      },
      {
        id: 'branch_b',
        type: 'tool',
        tool: 'fingerprint',
        outputs: ['left'],
        config: { params: { manifestRef: 'm2' } },
      },
    );
    edgesOf(conflict).push({ from: 'review', to: 'branch_a' }, { from: 'review', to: 'branch_b' });
    const result = validateWorkflowSpec(conflict);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('并行分支');
    expect(result.errors.join('\n')).toContain('left');

    const mergeSafe = makeValidSpec();
    Object.assign(stateOf(mergeSafe), {
      shared: {
        reducer: { kind: 'mergeFindings' },
        type: 'findings',
        initial: { findings: [], summary: '' },
      },
    });
    nodesOf(mergeSafe).push(
      {
        id: 'branch_a',
        type: 'tool',
        tool: 'merge_findings',
        outputs: ['shared'],
        config: { params: { inputs: ['review_state'] } },
      },
      {
        id: 'branch_b',
        type: 'tool',
        tool: 'merge_findings',
        outputs: ['shared'],
        config: { params: { inputs: ['review_state'] } },
      },
    );
    edgesOf(mergeSafe).push({ from: 'review', to: 'branch_a' }, { from: 'review', to: 'branch_b' });
    const safeResult = validateWorkflowSpec(mergeSafe);
    expect(safeResult.valid, safeResult.errors.join('\n')).toBe(true);
  });

  it('checks reducer matching for merge nodes, tools and contracts', () => {
    const spec = makeValidSpec();
    Object.assign(stateOf(spec), {
      bad_target: { reducer: { kind: 'replace' }, type: 'json', initial: null },
    });
    nodesOf(spec).push({
      id: 'merge_bad',
      type: 'merge',
      strategy: 'findings',
      inputs: ['review_state'],
      outputs: ['bad_target'],
    });
    edgesOf(spec).push({ from: 'fix', to: 'merge_bad' });
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('mergeFindings reducer');

    const contractBad = makeValidSpec();
    Object.assign(stateOf(contractBad), {
      bad_review: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
    });
    nodesOf(contractBad).push({
      id: 'review_bad',
      type: 'agent',
      role: 'reviewer',
      task: '审查',
      outputs: ['bad_review'],
      contract: 'review_result',
    });
    const contractResult = validateWorkflowSpec(contractBad);
    expect(contractResult.valid).toBe(false);
    expect(contractResult.errors.join('\n')).toContain('至少需要一个类型为 findings 或 json 的输出');
  });

  it('validates state declarations, undeclared keys and built-in control keys', () => {
    const spec = makeValidSpec();
    nodesOf(spec)[0]!.outputs = ['missing_key'];
    const undeclared = validateWorkflowSpec(spec);
    expect(undeclared.valid).toBe(false);
    expect(undeclared.errors.join('\n')).toContain('未声明的 state key "missing_key"');

    const badReducer = makeValidSpec();
    Object.assign(stateOf(badReducer), {
      weird: { reducer: { kind: 'mergeFindings' }, type: 'string' },
    });
    const reducerResult = validateWorkflowSpec(badReducer);
    expect(reducerResult.valid).toBe(false);
    expect(reducerResult.errors.join('\n')).toContain('reducer "mergeFindings" 不支持类型 "string"');

    const builtinOverride = makeValidSpec();
    Object.assign(stateOf(builtinOverride), {
      fixRounds: { reducer: { kind: 'replace' }, type: 'string' },
    });
    const builtinResult = validateWorkflowSpec(builtinOverride);
    expect(builtinResult.valid).toBe(false);
    expect(builtinResult.errors.join('\n')).toContain('内置控制键 "fixRounds"');

    const badInitial = makeValidSpec();
    Object.assign(stateOf(badInitial), {
      requirement: { reducer: { kind: 'replace' }, type: 'string', initial: 42 },
    });
    const initialResult = validateWorkflowSpec(badInitial);
    expect(initialResult.valid).toBe(false);
    expect(initialResult.errors.join('\n')).toContain('初始值必须是字符串');
  });

  it('validates tool subsets against registered tools and role allowlists', () => {
    const spec = makeValidSpec();
    nodesOf(spec)[0]!.tools = { allow: ['write_file', 'run_command'] };
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('不在角色 "encoder" 允许的工具集内');

    const overlap = makeValidSpec();
    nodesOf(overlap)[0]!.tools = { allow: ['read_file'], deny: ['read_file'] };
    const overlapResult = validateWorkflowSpec(overlap);
    expect(overlapResult.valid).toBe(false);
    expect(overlapResult.errors.join('\n')).toContain('同时出现在 allow 与 deny');

    const ok = makeValidSpec();
    nodesOf(ok)[0]!.tools = { allow: ['read_file'], deny: ['write_file'] };
    const okResult = validateWorkflowSpec(ok);
    expect(okResult.valid, okResult.errors.join('\n')).toBe(true);
  });

  it('validates contracts existence and retry/budget ranges', () => {
    const contractSpec = makeValidSpec();
    nodesOf(contractSpec)[0]!.contract = 'ghost_contract';
    const contractResult = validateWorkflowSpec(contractSpec);
    expect(contractResult.valid).toBe(false);
    expect(contractResult.errors.join('\n')).toContain('未定义的契约 "ghost_contract"');

    const retrySpec = makeValidSpec();
    nodesOf(retrySpec)[0]!.retry = { maxAttempts: 0 };
    const retryResult = validateWorkflowSpec(retrySpec);
    expect(retryResult.valid).toBe(false);
    expect(retryResult.errors.join('\n')).toContain('maxAttempts');

    const budgetSpec = makeValidSpec();
    nodesOf(budgetSpec)[0]!.budget = { maxTokens: -1 };
    const budgetResult = validateWorkflowSpec(budgetSpec);
    expect(budgetResult.valid).toBe(false);
    expect(budgetResult.errors.join('\n')).toContain('maxTokens');
  });

  it('validates orchestrator nodes: no tools, orchestration whitelist required, plan mode', () => {
    const base = makeValidSpec();
    Object.assign(base, {
      id: 'chat',
      roles: [{ id: 'orchestrator', prompt: '路由', tools: [] }],
      state: { route: { reducer: { kind: 'replace' }, type: 'route' } },
      nodes: [
        {
          id: 'orchestrator',
          type: 'orchestrator',
          role: 'orchestrator',
          outputs: ['route'],
          config: { mode: 'route', planContract: 'OrchestratorPlan' },
        },
      ],
      edges: [],
      entry: 'orchestrator',
      limits: { maxNodeExecutions: 5 },
    });
    delete base.contracts;
    const missingOrch = validateWorkflowSpec(base);
    expect(missingOrch.valid).toBe(false);
    expect(missingOrch.errors.join('\n')).toContain('orchestration 白名单');

    const withOrch = makeValidSpec();
    Object.assign(withOrch, {
      id: 'chat',
      roles: [{ id: 'orchestrator', prompt: '路由', tools: ['read_file'] }],
      state: { route: { reducer: { kind: 'replace' }, type: 'route' } },
      nodes: [
        {
          id: 'orchestrator',
          type: 'orchestrator',
          role: 'orchestrator',
          outputs: ['route'],
        },
      ],
      edges: [],
      entry: 'orchestrator',
      limits: { maxNodeExecutions: 5 },
      orchestration: {
        allowedTemplates: ['single-review'],
        allowedNodeTypes: ['agent'],
        allowedNodes: [{ ref: 'single-review:review', type: 'agent', role: 'reviewer' }],
        maxSteps: 5,
        maxDepth: 2,
        maxPlanBudget: { maxTokens: 1000 },
      },
    });
    const roleToolsResult = validateWorkflowSpec(withOrch);
    expect(roleToolsResult.valid).toBe(false);
    expect(roleToolsResult.errors.join('\n')).toContain('不允许暴露工具注册表');

    const badWhitelist = makeValidSpec();
    Object.assign(badWhitelist, {
      orchestration: {
        allowedTemplates: ['ghost-template'],
        allowedNodeTypes: ['agent'],
        allowedNodes: [{ ref: 'ghost:node', type: 'agent' }],
        maxSteps: 5,
        maxDepth: 2,
        maxPlanBudget: {},
      },
    });
    const whitelistResult = validateWorkflowSpec(badWhitelist);
    expect(whitelistResult.valid).toBe(false);
    expect(whitelistResult.errors.join('\n')).toContain('未注册的模板 "ghost-template"');
    expect(whitelistResult.errors.join('\n')).toContain('ghost:node');
  });

  it('validates subworkflow specRef and depth limits', () => {
    const spec = makeValidSpec();
    nodesOf(spec).push({
      id: 'sub',
      type: 'subworkflow',
      specRef: 'missing-template',
      config: { depthLimit: 2 },
    });
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('未注册的模板 "missing-template"');

    const depth = makeValidSpec();
    depth.limits = { maxNodeExecutions: 10, maxDepth: 1 };
    nodesOf(depth).push({
      id: 'sub',
      type: 'subworkflow',
      specRef: 'single-review',
      config: { depthLimit: 2 },
    });
    const depthResult = validateWorkflowSpec(depth);
    expect(depthResult.valid).toBe(false);
    expect(depthResult.errors.join('\n')).toContain('超过工作流 limits.maxDepth');
  });

  it('validates human_approval onDeny targets and approval config', () => {
    const spec = makeValidSpec();
    nodesOf(spec).push({
      id: 'approve',
      type: 'human_approval',
      prompt: '确认？',
      onDeny: 'ghost_target',
      config: { approvalKind: 'manual' },
    });
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('onDeny 目标 "ghost_target" 不存在');
  });

  it('collects multiple readable errors at once', () => {
    const spec = makeValidSpec();
    nodesOf(spec)[0]!.role = 'ghost';
    edgesOf(spec)[0]!.to = 'ghost_node';
    spec.entry = 'nope';
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.issues.length).toBeGreaterThanOrEqual(3);
    expect(result.errors.length).toBe(result.issues.length);
  });

  it('parses YAML specs and reports YAML errors readably', () => {
    const yamlText = `
specVersion: 1
id: yaml-demo
name: YAML 演示
roles: []
nodes:
  - id: review
    type: agent
    role: reviewer
    task: 审查代码
edges: []
entry: review
limits: {}
`;
    const parsed = parseWorkflowSpecYaml(yamlText);
    expect(parsed.id).toBe('yaml-demo');

    expect(() => parseWorkflowSpecYaml('specVersion: [unclosed')).toThrow(WorkflowSpecError);
    expect(() => parseWorkflowSpec({ specVersion: 2 })).toThrow(WorkflowSpecError);
  });
});
