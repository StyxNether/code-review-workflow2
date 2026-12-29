import { describe, expect, it } from 'vitest';
import {
  NODE_TYPES,
  parseWorkflowSpec,
  validateWorkflowSpec,
  type WorkflowSpec,
} from '../src/index.js';

function makeValidSpec(): WorkflowSpec {
  return {
    specVersion: 1,
    id: 'review-fix-loop',
    name: '编码审查修复循环',
    description: '编码 → 审查 → 条件修复 → 复审',
    roles: [
      {
        id: 'encoder',
        prompt: '你负责按需求实现代码。',
        tools: ['read_file', 'write_file'],
        permissions: { mode: 'auto' },
        memory: { scope: 'project', enabled: true },
        model: 'DeepSeek/deepseek-flash',
        thinking: 'medium',
      },
      {
        id: 'reviewer',
        promptRef: 'prompts/reviewer.md',
        permissions: 'ask',
        memory: 'reviewer',
      },
      { id: 'fixer', prompt: '你负责修复审查发现的问题。' },
    ],
    nodes: [
      {
        id: 'encode',
        type: 'agent',
        role: 'encoder',
        task: '实现用户需求',
        inputs: ['requirement'],
        outputs: ['code_v1'],
        contract: 'code_result',
        limits: { maxToolRounds: 10, timeoutMs: 300_000 },
        retry: { maxAttempts: 1, retryOn: ['contract'] },
      },
      {
        id: 'review',
        type: 'agent',
        role: 'reviewer',
        task: '审查当前代码版本',
        inputs: ['code_v1'],
        outputs: ['review'],
        contract: 'review_result',
        memory: { read: 'role', write: 'role', topK: 6 },
      },
      { id: 'gate', type: 'gate', config: { condition: 'clean' } },
      { id: 'fix', type: 'agent', role: 'fixer', task: '修复阻塞问题', contract: 'fix_result' },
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
      maxSubworkflowDepth: 2,
    },
    contracts: {
      code_result: 'builtin:code_result',
      review_result: { type: 'object', required: ['findings', 'summary'] },
    },
    memory: { enabled: true, read: 'role', write: 'role', topK: 6 },
    metadata: { tags: ['builtin', 'loop'], templateOf: 'review-fix-loop' },
  };
}

describe('WorkflowSpec schema and validation', () => {
  it('accepts a complete review-fix-loop style spec', () => {
    const spec = makeValidSpec();
    const result = validateWorkflowSpec(spec);
    expect(result.valid, result.errors.join('\n')).toBe(true);
    expect(result.issues).toEqual([]);
    expect(parseWorkflowSpec(spec).id).toBe('review-fix-loop');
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

  it('accepts a minimal spec and built-in roles without declarations', () => {
    const minimal = {
      specVersion: 1,
      id: 'single-review',
      name: '单次审查',
      roles: [],
      nodes: [
        { id: 'review', type: 'agent', role: 'reviewer' },
        { id: 'done', type: 'gate' },
      ],
      edges: [{ from: 'review', to: 'done' }],
      entry: 'review',
      limits: {},
    };
    const result = validateWorkflowSpec(minimal);
    expect(result.valid, result.errors.join('\n')).toBe(true);
  });

  it('rejects unknown node types with a readable error', () => {
    const spec = makeValidSpec();
    (spec.nodes[0] as unknown as { type: string }).type = 'script';
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('nodes[0].type');
    expect(result.errors.join('\n')).toContain('未知节点类型');
    expect(result.errors.join('\n')).toContain('script');
  });

  it('rejects invalid specVersion and unknown fields', () => {
    const badVersion = { ...makeValidSpec(), specVersion: 2 };
    const versionResult = validateWorkflowSpec(badVersion);
    expect(versionResult.valid).toBe(false);
    expect(versionResult.errors.join('\n')).toContain('specVersion 必须为 1');

    const spec = makeValidSpec();
    (spec.nodes[0] as unknown as Record<string, unknown>).typo = true;
    const fieldResult = validateWorkflowSpec(spec);
    expect(fieldResult.valid).toBe(false);
    expect(fieldResult.errors.join('\n')).toContain('nodes[0]');
    expect(fieldResult.errors.join('\n')).toContain('typo');
  });

  it('rejects duplicate node and role ids', () => {
    const spec = makeValidSpec();
    spec.roles.push({ id: 'fixer', prompt: '重复角色' });
    spec.nodes.push({ id: 'review', type: 'gate' });
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('roles[3].id: 角色 id "fixer" 重复');
    expect(result.errors).toContain('nodes[4].id: 节点 id "review" 重复');
  });

  it('rejects invalid node ids', () => {
    const spec = makeValidSpec();
    spec.nodes[0] = { ...spec.nodes[0], id: '1bad id' } as WorkflowSpec['nodes'][number];
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('nodes[0].id');
    expect(result.errors.join('\n')).toContain('节点 id 必须以字母开头');
  });

  it('rejects edges whose endpoints do not exist', () => {
    const spec = makeValidSpec();
    spec.edges.push({ from: 'missing_from', to: 'missing_to' });
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('edges[4].from: 边的起点 "missing_from" 不是已定义节点');
    expect(result.errors).toContain('edges[4].to: 边的终点 "missing_to" 不是已定义节点');
  });

  it('rejects an unknown entry node', () => {
    const spec = makeValidSpec();
    spec.entry = 'ghost';
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('entry: 入口节点 "ghost" 不存在');
  });

  it('requires a role for agent and orchestrator nodes', () => {
    const spec = makeValidSpec();
    spec.nodes.push({ id: 'no_role_agent', type: 'agent' });
    spec.nodes.push({ id: 'no_role_orchestrator', type: 'orchestrator' });
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      'nodes[4].role: 节点 "no_role_agent" 类型为 agent，必须指定 role',
    );
    expect(result.errors).toContain(
      'nodes[5].role: 节点 "no_role_orchestrator" 类型为 orchestrator，必须指定 role',
    );
  });

  it('rejects references to undeclared roles', () => {
    const spec = makeValidSpec();
    spec.nodes.push({ id: 'unknown_role_node', type: 'agent', role: 'ghost_role' });
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      'nodes[4].role: 节点 "unknown_role_node" 引用了未声明的角色 "ghost_role"',
    );
  });

  it('rejects a role that sets both prompt and promptRef', () => {
    const spec = makeValidSpec();
    spec.roles[0] = { ...spec.roles[0]!, id: 'encoder', prompt: 'a', promptRef: 'b.md' };
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('不能同时设置 prompt 和 promptRef');
  });

  it('requires a loop bound when the graph contains a cycle', () => {
    const unbounded = makeValidSpec();
    unbounded.limits = {};
    const result = validateWorkflowSpec(unbounded);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('limits');
    expect(result.errors.join('\n')).toContain('循环');

    const boundedByNodeExecutions = makeValidSpec();
    boundedByNodeExecutions.limits = { maxNodeExecutions: 20 };
    expect(validateWorkflowSpec(boundedByNodeExecutions).valid).toBe(true);

    const boundedByFixRounds = makeValidSpec();
    boundedByFixRounds.limits = { maxFixRounds: 3 };
    expect(validateWorkflowSpec(boundedByFixRounds).valid).toBe(true);
  });

  it('rejects unsafe condition expressions but allows controlled comparisons', () => {
    const spec = makeValidSpec();
    spec.edges[2] = { ...spec.edges[2]!, when: 'eval(process.env.SECRET)' };
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('edges[2].when');
    expect(result.errors.join('\n')).toContain('只能使用命名条件或受控表达式');
  });
});
