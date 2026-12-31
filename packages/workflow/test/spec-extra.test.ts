import { describe, expect, it } from 'vitest';
import {
  applySpecOverrides,
  compileWorkflow,
  parseWorkflowSpec,
  validateWorkflowSpec,
} from '../src/index.js';

type JsonObject = Record<string, unknown>;

function nodes(spec: JsonObject): JsonObject[] {
  return spec.nodes as JsonObject[];
}
function edges(spec: JsonObject): JsonObject[] {
  return spec.edges as JsonObject[];
}
function state(spec: JsonObject): JsonObject {
  return spec.state as JsonObject;
}

/** Compact valid spec used as a mutation base for negative validation tests. */
function baseSpec(): JsonObject {
  return {
    specVersion: 1,
    id: 'extra-demo',
    name: '额外校验演示',
    roles: [
      { id: 'encoder', prompt: '编码', tools: ['read_file', 'write_file'] },
      { id: 'reviewer', prompt: '审查' },
      { id: 'fixer', prompt: '修复' },
    ],
    state: {
      code_ref: { reducer: { kind: 'replace' }, type: 'ref' },
      review_state: {
        reducer: { kind: 'replace' },
        type: 'findings',
        initial: { findings: [], summary: '' },
      },
      fixes: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
    },
    nodes: [
      { id: 'encode', type: 'agent', role: 'encoder', task: '编码', outputs: ['code_ref'], contract: 'code_result' },
      {
        id: 'review',
        type: 'agent',
        role: 'reviewer',
        task: '审查',
        inputs: ['code_ref'],
        outputs: ['review_state'],
        contract: 'review_result',
      },
      { id: 'gate', type: 'gate', condition: 'needs_fix' },
      {
        id: 'fix',
        type: 'agent',
        role: 'fixer',
        task: '修复',
        inputs: ['review_state'],
        outputs: ['fixes'],
        contract: 'fix_result',
      },
    ],
    edges: [
      { from: 'encode', to: 'review' },
      { from: 'review', to: 'gate' },
      { from: 'gate', to: 'fix', when: 'needs_fix' },
      { from: 'fix', to: 'review', when: 'state.fixRounds < state.maxIterations' },
    ],
    entry: 'encode',
    limits: { maxNodeExecutions: 50, maxFixRounds: 3, maxToolRounds: 20, maxTotalTokens: 200_000, maxSteps: 80, maxDepth: 2 },
  };
}

describe('Spec validation extra review cases', () => {
  it('treats mutually exclusive conditional branches as non-parallel but detects fan-out loop conflicts', () => {
    const conditional = baseSpec();
    Object.assign(conditional, {
      state: {
        route: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        { id: 'start', type: 'gate', condition: 'always' },
        { id: 'a', type: 'tool', tool: 'fingerprint', outputs: ['out'], config: { params: { manifestRef: 'a' } } },
        { id: 'b', type: 'tool', tool: 'fingerprint', outputs: ['out'], config: { params: { manifestRef: 'b' } } },
      ],
      edges: [
        { from: 'start', to: 'a', when: "state.route === 'a'" },
        { from: 'start', to: 'b', when: "state.route === 'b'" },
      ],
      entry: 'start',
      limits: { maxNodeExecutions: 10 },
    });
    const conditionalResult = validateWorkflowSpec(conditional);
    expect(conditionalResult.valid, conditionalResult.errors.join('\n')).toBe(true);

    const forkLoop = baseSpec();
    Object.assign(forkLoop, {
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [
        { id: 'fork', type: 'gate', condition: 'always' },
        { id: 'a', type: 'tool', tool: 'fingerprint', outputs: ['out'], config: { params: { manifestRef: 'a' } } },
        { id: 'b', type: 'tool', tool: 'fingerprint', outputs: ['out'], config: { params: { manifestRef: 'b' } } },
      ],
      edges: [
        { from: 'fork', to: 'a' },
        { from: 'fork', to: 'b' },
        { from: 'a', to: 'fork' },
        { from: 'b', to: 'fork' },
      ],
      entry: 'fork',
      limits: { maxNodeExecutions: 20 },
    });
    const conflictResult = validateWorkflowSpec(forkLoop);
    expect(conflictResult.valid).toBe(false);
    expect(conflictResult.errors.join('\n')).toContain('并行分支 "a" 与 "b"');
  });

  it('rejects unreachable nodes, reserved property ids and node/state name collisions', () => {
    const unreachable = baseSpec();
    nodes(unreachable).push({ id: 'orphan', type: 'gate', condition: 'always' });
    const unreachableResult = validateWorkflowSpec(unreachable);
    expect(unreachableResult.valid).toBe(false);
    expect(unreachableResult.errors.join('\n')).toContain('不可达');

    const reserved = baseSpec();
    nodes(reserved).push({ id: 'toString', type: 'gate', condition: 'always' });
    const reservedResult = validateWorkflowSpec(reserved);
    expect(reservedResult.valid).toBe(false);
    expect(reservedResult.errors.join('\n')).toContain('保留属性名');

    const collision = baseSpec();
    Object.assign(state(collision), {
      gate: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
    });
    const collisionResult = validateWorkflowSpec(collision);
    expect(collisionResult.valid).toBe(false);
    expect(collisionResult.errors.join('\n')).toContain('同名');
  });

  it('rejects prototype-key template lookups and malformed allowedNodes refs without crashing', () => {
    const proto = baseSpec();
    Object.assign(proto, {
      orchestration: {
        allowedTemplates: ['toString'],
        allowedNodeTypes: ['agent'],
        allowedNodes: [
          { ref: 'toString:review', type: 'agent' },
          { ref: 'single-review:review:junk', type: 'agent' },
        ],
        maxSteps: 5,
        maxDepth: 2,
        maxPlanBudget: {},
      },
    });
    const result = validateWorkflowSpec(proto);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('未注册的模板 "toString"');
    expect(result.errors.join('\n')).toContain('恰好一个冒号');

    const roleGap = baseSpec();
    Object.assign(roleGap, {
      orchestration: {
        allowedTemplates: [],
        allowedNodeTypes: ['merge'],
        allowedNodes: [{ ref: 'parallel-review:merge_reviews', type: 'merge', role: 'reviewer' }],
        maxSteps: 5,
        maxDepth: 2,
        maxPlanBudget: {},
      },
    });
    const roleResult = validateWorkflowSpec(roleGap);
    expect(roleResult.valid).toBe(false);
    expect(roleResult.errors.join('\n')).toContain('模板节点没有角色');
  });

  it('validates state initial values for route/ref/findings/error shapes', () => {
    const routeBad = baseSpec();
    Object.assign(state(routeBad), {
      route_x: { reducer: { kind: 'replace' }, type: 'route', initial: 'bad' },
    });
    expect(validateWorkflowSpec(routeBad).errors.join('\n')).toContain('初始值必须是路由对象');

    const refBad = baseSpec();
    Object.assign(state(refBad), {
      ref_x: { reducer: { kind: 'replace' }, type: 'ref', initial: 'bad' },
    });
    expect(validateWorkflowSpec(refBad).errors.join('\n')).toContain('ref 初始值必须是 null');

    const findingsBad = baseSpec();
    Object.assign(state(findingsBad), {
      findings_x: {
        reducer: { kind: 'mergeFindings' },
        type: 'findings',
        initial: { findings: [], summary: 42 },
      },
    });
    expect(validateWorkflowSpec(findingsBad).errors.join('\n')).toContain('summary 必须是字符串');

    const errorBad = baseSpec();
    Object.assign(state(errorBad), {
      error_x: { reducer: { kind: 'errorLatch' }, type: 'error', initial: { foo: 1 } },
    });
    expect(validateWorkflowSpec(errorBad).errors.join('\n')).toContain('code, message');
  });

  it('rejects state initial values that runtime state validation would reject', () => {
    const findingsMissingSummary = baseSpec();
    Object.assign(state(findingsMissingSummary), {
      review_state: { reducer: { kind: 'replace' }, type: 'findings', initial: { findings: [] } },
    });
    const fixInvalidItem = baseSpec();
    Object.assign(state(fixInvalidItem), {
      fixes: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [{ finding_id: 'f-1' }] } },
    });
    const refInvalidKind = baseSpec();
    Object.assign(state(refInvalidKind), {
      code_ref: { reducer: { kind: 'replace' }, type: 'ref', initial: { kind: 'bogus', ref: '' } },
    });
    for (const spec of [findingsMissingSummary, fixInvalidItem, refInvalidKind]) {
      const result = validateWorkflowSpec(spec);
      expect(result.valid).toBe(false);
      expect(result.issues.some((issue) => issue.path.endsWith('.initial'))).toBe(true);
      expect(() => parseWorkflowSpec(spec)).toThrow();
      expect(() => compileWorkflow(spec)).toThrow();
    }
  });

  it('rejects node/orchestration budgets that exceed workflow limits', () => {
    const budgetBad = baseSpec();
    budgetBad.limits = {
      maxNodeExecutions: 10,
      maxTotalTokens: 1000,
      maxToolRounds: 5,
      maxSteps: 20,
      maxDepth: 2,
    };
    nodes(budgetBad)[0]!.budget = { maxTokens: 2000 };
    nodes(budgetBad)[0]!.limits = { maxToolRounds: 8 };
    const result = validateWorkflowSpec(budgetBad);
    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toContain('budget.maxTokens');
    expect(result.errors.join('\n')).toContain('limits.maxToolRounds');

    const orchBad = baseSpec();
    orchBad.limits = { maxTotalTokens: 1000, maxSteps: 5, maxDepth: 1 };
    Object.assign(orchBad, {
      orchestration: {
        allowedTemplates: ['single-review'],
        allowedNodeTypes: [],
        allowedNodes: [],
        maxSteps: 10,
        maxDepth: 2,
        maxPlanBudget: { maxTokens: 5000 },
      },
    });
    const orchResult = validateWorkflowSpec(orchBad);
    expect(orchResult.valid).toBe(false);
    expect(orchResult.errors.join('\n')).toContain('orchestration.maxDepth');
    expect(orchResult.errors.join('\n')).toContain('orchestration.maxSteps');
    expect(orchResult.errors.join('\n')).toContain('orchestration.maxPlanBudget.maxTokens');
  });

  it('validates validate_contract references, unknown state expression keys and gate/approval edge rules', () => {
    const contractTool = baseSpec();
    Object.assign(state(contractTool), {
      check_ref: { reducer: { kind: 'replace' }, type: 'json', initial: null },
    });
    nodes(contractTool).push({
      id: 'check',
      type: 'tool',
      tool: 'validate_contract',
      outputs: ['check_ref'],
      config: { params: { contract: 'ghost_contract', artifactRef: 'ref' } },
    });
    edges(contractTool).push({ from: 'encode', to: 'check' });
    expect(validateWorkflowSpec(contractTool).errors.join('\n')).toContain(
      'validate_contract 引用了未定义的契约 "ghost_contract"',
    );

    const badKey = baseSpec();
    edges(badKey)[3]!.when = 'state.ghostKey < 3';
    expect(validateWorkflowSpec(badKey).errors.join('\n')).toContain(
      '未声明的 state key "ghostKey"',
    );

    const gateBad = baseSpec();
    edges(gateBad).push({ from: 'gate', to: 'encode' });
    expect(validateWorkflowSpec(gateBad).errors.join('\n')).toContain(
      'gate 节点 "gate" 使用无条件出边时 condition 必须为 "always"',
    );

    const approvalBad = baseSpec();
    nodes(approvalBad).push({
      id: 'approve',
      type: 'human_approval',
      prompt: '确认？',
      onDeny: 'fix',
    });
    edges(approvalBad).push({ from: 'encode', to: 'approve' }, { from: 'approve', to: 'fix' });
    expect(validateWorkflowSpec(approvalBad).errors.join('\n')).toContain(
      'onDeny 不能与无条件出边同时使用',
    );
  });

  it('detects concurrent writes from conditional targets of different parallel branches', () => {
    const spec = {
      specVersion: 1,
      id: 'conditional-parallel',
      name: '条件分支并行写冲突',
      roles: [],
      state: {
        route: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        a_out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        b_out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        { id: 'fork', type: 'gate', condition: 'always' },
        { id: 'a', type: 'tool', tool: 'fingerprint', outputs: ['a_out'], config: { params: { manifestRef: 'a' } } },
        { id: 'b', type: 'tool', tool: 'fingerprint', outputs: ['b_out'], config: { params: { manifestRef: 'b' } } },
        { id: 'c', type: 'tool', tool: 'fingerprint', outputs: ['out'], config: { params: { manifestRef: 'c' } } },
        { id: 'd', type: 'tool', tool: 'fingerprint', outputs: ['out'], config: { params: { manifestRef: 'd' } } },
      ],
      edges: [
        { from: 'fork', to: 'a' },
        { from: 'fork', to: 'b' },
        { from: 'a', to: 'c', when: "state.route === 'c'" },
        { from: 'a', to: 'd', when: "state.route === 'd'" },
        { from: 'b', to: 'c', when: "state.route !== 'c'" },
        { from: 'b', to: 'd', when: "state.route !== 'd'" },
      ],
      entry: 'fork',
      limits: { maxNodeExecutions: 20 },
    };
    const result = validateWorkflowSpec(spec);
    expect(result.valid).toBe(false);
    const errors = result.errors.join('\n');
    expect(errors).toContain('并行分支');
    expect(errors).toContain('"c" 与 "d"');
    expect(errors).toContain('"out"');
  });

  it('treats allowedTemplates as the template whitelist for allowedNodes references', () => {
    const spec = baseSpec();
    Object.assign(spec, {
      orchestration: {
        allowedTemplates: ['single-review'],
        allowedNodeTypes: ['merge'],
        allowedNodes: [{ ref: 'parallel-review:merge_reviews', type: 'merge' }],
        maxSteps: 8,
        maxDepth: 2,
        maxPlanBudget: {},
      },
    });
    const rejected = validateWorkflowSpec(spec);
    expect(rejected.valid).toBe(false);
    expect(rejected.errors.join('\n')).toContain('不在 allowedTemplates 白名单');
    spec.orchestration = {
      ...(spec.orchestration as Record<string, unknown>),
      allowedTemplates: ['single-review', 'parallel-review'],
    };
    const accepted = validateWorkflowSpec(spec);
    expect(accepted.valid, accepted.errors.join('\n')).toBe(true);
  });

  it('preserves structured allow/deny permissions when overriding permission mode', () => {
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'perm-override',
      name: '权限覆盖',
      roles: [
        {
          id: 'worker',
          prompt: '工作',
          tools: ['read_file', 'run_command'],
          permissions: { mode: 'ask', allow: ['read_file'], deny: ['run_command'] },
        },
        { id: 'reader', prompt: '只读', permissions: 'ask' },
      ],
      nodes: [
        { id: 'work', type: 'agent', role: 'worker', task: '工作', outputs: ['out'] },
        { id: 'read', type: 'agent', role: 'reader', task: '读取', outputs: ['out2'] },
      ],
      state: {
        out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        out2: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      edges: [{ from: 'work', to: 'read' }],
      entry: 'work',
      limits: { maxNodeExecutions: 5 },
    });
    const overridden = applySpecOverrides(spec, { permissionMode: 'full', modelRef: 'm1' });
    expect(overridden.roles.find((role) => role.id === 'worker')?.permissions).toEqual({
      mode: 'full',
      allow: ['read_file'],
      deny: ['run_command'],
    });
    expect(overridden.roles.find((role) => role.id === 'reader')?.permissions).toBe('full');
    expect(overridden.roles.find((role) => role.id === 'worker')?.model).toBe('m1');
  });

  it('keeps strict initial value checks aligned with validateStateValue', () => {
    const cases: Array<{ key: string; declaration: Record<string, unknown> }> = [
      {
        key: 'bad_findings',
        declaration: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: {
            findings: [{ severity: 'bogus', location: 'a.ts:1', issue: 'x', extra: true }],
            summary: 'ok',
          },
        },
      },
      {
        key: 'bad_fixes',
        declaration: {
          reducer: { kind: 'replace' },
          type: 'fixes',
          initial: { fixes: [{ finding_id: 'f-1', note: 'missing status' }] },
        },
      },
      {
        key: 'bad_ref',
        declaration: {
          reducer: { kind: 'replace' },
          type: 'ref',
          initial: { kind: 'version', ref: 'x', sha256: '' },
        },
      },
      {
        key: 'bad_ref_extra',
        declaration: {
          reducer: { kind: 'replace' },
          type: 'ref',
          initial: { kind: 'version', ref: 'x', extra: 1 },
        },
      },
    ];
    for (const { key, declaration } of cases) {
      const spec = baseSpec();
      Object.assign(state(spec), { [key]: declaration });
      const result = validateWorkflowSpec(spec);
      expect(result.valid, key).toBe(false);
      expect(result.issues.some((issue) => issue.path.endsWith('.initial')), key).toBe(true);
    }
  });
});
