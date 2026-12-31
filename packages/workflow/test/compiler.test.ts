import { describe, expect, it } from 'vitest';
import {
  BUILTIN_TEMPLATES,
  BUILTIN_TEMPLATE_IDS,
  compileWorkflow,
  computeSpecHash,
  exportWorkflowMermaid,
  getBuiltinTemplate,
  listBuiltinTemplateIds,
  parseWorkflowSpec,
  validateWorkflowSpec,
  WorkflowSpecError,
  type NodeExecutor,
} from '../src/index.js';

describe('built-in templates', () => {
  it('all built-in templates validate against the full schema', () => {
    for (const id of BUILTIN_TEMPLATE_IDS) {
      const template = getBuiltinTemplate(id)!;
      const result = validateWorkflowSpec(template);
      expect(result.valid, `${id}: ${result.errors.join('\n')}`).toBe(true);
    }
    expect(listBuiltinTemplateIds()).toEqual(BUILTIN_TEMPLATE_IDS);
    expect(Object.keys(BUILTIN_TEMPLATES).sort()).toEqual([...BUILTIN_TEMPLATE_IDS].sort());
  });

  it('all built-in templates compile and export mermaid + stable specHash', () => {
    for (const id of BUILTIN_TEMPLATE_IDS) {
      const template = getBuiltinTemplate(id)!;
      const compiled = compileWorkflow(template);
      expect(compiled.spec.id, id).toBe(id);
      expect(compiled.specHash).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(compiled.mermaid).toContain('flowchart TD');
      expect(compiled.mermaid).toContain(`%% crw2 workflow: ${id}`);
      expect(compiled.mermaid).toContain(`__start__(["START"]) --> ${template.entry}`);
      expect(compileWorkflow(template).specHash).toBe(compiled.specHash);
    }
  });

  it('review-fix-loop has encode → review → gate → fix loop with bound', () => {
    const template = BUILTIN_TEMPLATES['review-fix-loop'];
    expect(template.edges.map((edge) => `${edge.from}->${edge.to}${edge.when ? `:${edge.when}` : ''}`)).toContain(
      'gate->fix:needs_fix',
    );
    expect(template.edges.map((edge) => `${edge.from}->${edge.to}`)).toContain('fix->review');
    expect(template.limits.maxFixRounds).toBeGreaterThan(0);
  });

  it('chat-session declares orchestration whitelist and tool-less orchestrator', () => {
    const template = BUILTIN_TEMPLATES['chat-session'];
    expect(template.orchestration?.allowedTemplates).toEqual([
      'review-fix-loop',
      'single-review',
    ]);
    const orchestratorRole = template.roles.find((role) => role.id === 'orchestrator');
    expect(orchestratorRole?.tools).toEqual([]);
    const node = template.nodes.find((candidate) => candidate.id === 'orchestrator');
    expect(node?.type).toBe('orchestrator');
  });
});

describe('specHash', () => {
  function minimalSpec() {
    return {
      specVersion: 1,
      id: 'hash-demo',
      name: '哈希演示',
      roles: [],
      nodes: [{ id: 'review', type: 'agent', role: 'reviewer', task: '审查' }],
      edges: [],
      entry: 'review',
      limits: {},
    };
  }

  it('is deterministic, changes when spec content changes', () => {
    const a = parseWorkflowSpec(minimalSpec());
    const b = parseWorkflowSpec(minimalSpec());
    expect(computeSpecHash(a)).toBe(computeSpecHash(b));
    const changed = minimalSpec();
    changed.name = '哈希演示 2';
    expect(computeSpecHash(parseWorkflowSpec(changed))).not.toBe(computeSpecHash(a));
  });

  it('rejects invalid specs before hashing', () => {
    expect(() => computeSpecHash({} as never)).toThrow(WorkflowSpecError);
  });
});

describe('mermaid export', () => {
  it('renders deterministic node shapes, edge labels, orchestration and state metadata', () => {
    const spec = parseWorkflowSpec(BUILTIN_TEMPLATES['parallel-review']);
    const mermaid = exportWorkflowMermaid(spec, 'sha256:test');
    expect(mermaid).toContain('%% specHash: sha256:test');
    expect(mermaid).toContain('%% state.findings_correctness: reducer=replace type=findings');
    expect(mermaid).toContain('merge_reviews{{"merge_reviews<br/>merge · findings"}}');
    expect(mermaid).toContain('reviewer');
    expect(mermaid).toContain('prepare --> review_correctness');
    expect(mermaid).toContain('prepare --> review_security');
    expect(mermaid).toContain('review_correctness --> merge_reviews');
    expect(mermaid).toContain('gate -->|"needs_fix"| fix');
    expect(mermaid).toBe(exportWorkflowMermaid(spec, 'sha256:test'));
  });

  it('renders orchestration metadata when present', () => {
    const mermaid = exportWorkflowMermaid(parseWorkflowSpec(BUILTIN_TEMPLATES['chat-session']));
    expect(mermaid).toContain('%% orchestration.allowedTemplates: review-fix-loop, single-review');
    expect(mermaid).toContain('%% orchestration.maxSteps: 8 maxDepth: 2');
    expect(mermaid).toContain('orchestrator[/"orchestrator<br/>orchestrator · orchestrator"/]');
  });
});

describe('compiler graph execution', () => {
  function branchingSpec() {
    return parseWorkflowSpec({
      specVersion: 1,
      id: 'branch-demo',
      name: '分支演示',
      roles: [],
      state: {
        route: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        steps: { reducer: { kind: 'replace' }, type: 'json', initial: [] },
        result: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        { id: 'start', type: 'gate', condition: 'always' },
        {
          id: 'left',
          type: 'tool',
          tool: 'fingerprint',
          outputs: ['result'],
          config: { params: { manifestRef: 'left' } },
        },
        {
          id: 'right',
          type: 'tool',
          tool: 'fingerprint',
          outputs: ['steps'],
          config: { params: { manifestRef: 'right' } },
        },
      ],
      edges: [
        { from: 'start', to: 'left', when: "state.route === 'left'" },
        { from: 'start', to: 'right', when: "state.route === 'right'" },
      ],
      entry: 'start',
      limits: { maxNodeExecutions: 10 },
    });
  }

  it('routes by conditional edges and ends when no condition matches', async () => {
    const visited: string[] = [];
    const executors: Record<string, NodeExecutor> = {
      left: async ({ state }) => {
        visited.push('left');
        return { result: `left:${String(state.route)}` };
      },
      right: async () => {
        visited.push('right');
        return { steps: ['right'] };
      },
    };
    const compiled = compileWorkflow(branchingSpec(), { executors });
    const leftResult = await compiled.invoke({ route: 'left' });
    expect(visited).toEqual(['left']);
    expect(leftResult.result).toBe('left:left');

    const rightResult = await compiled.invoke({ route: 'right' });
    expect(visited).toEqual(['left', 'right']);
    expect(rightResult.steps).toEqual(['right']);

    const noneResult = await compiled.invoke({ route: 'other' });
    expect(visited).toEqual(['left', 'right']);
    expect(noneResult.result).toBe('');
  });

  it('validates node updates against declared state keys and value types', async () => {
    const compiled = compileWorkflow(branchingSpec(), {
      executors: {
        left: () => ({ result: 'ok' }),
        right: () => ({ undeclared: 1 }),
      },
    });
    await expect(compiled.invoke({ route: 'right' })).rejects.toThrow(/未在 outputs 中声明/);

    const badType = compileWorkflow(branchingSpec(), {
      executors: {
        left: () => ({ result: 123 }),
        right: () => ({}),
      },
    });
    await expect(badType.invoke({ route: 'left' })).rejects.toThrow(/必须是字符串/);
  });

  it('runs a bounded loop until the condition flips', async () => {
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'loop-demo',
      name: '循环演示',
      roles: [],
      state: {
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
          task: '审查',
          outputs: ['review_result'],
        },
        { id: 'gate', type: 'gate', condition: 'needs_fix' },
        {
          id: 'fix',
          type: 'agent',
          role: 'fixer',
          task: '修复',
          outputs: ['fixRounds'],
        },
      ],
      edges: [
        { from: 'review', to: 'gate' },
        { from: 'gate', to: 'fix', when: 'needs_fix' },
        { from: 'fix', to: 'review' },
      ],
      entry: 'review',
      limits: { maxNodeExecutions: 20, maxFixRounds: 3, maxSteps: 30 },
    });
    const order: string[] = [];
    const compiled = compileWorkflow(spec, {
      executors: {
        review: ({ state }) => {
          order.push(`review:${String(state.fixRounds)}`);
          const rounds = Number(state.fixRounds);
          const hasBlocking = rounds < 2;
          return {
            review_result: {
              findings: hasBlocking
                ? [{ severity: '严重', location: 'a.ts:1', issue: 'bug' }]
                : [],
              summary: `round ${rounds}`,
            },
            blockingCount: hasBlocking ? 1 : 0,
          };
        },
        fix: ({ state }) => {
          order.push(`fix:${String(state.fixRounds)}`);
          return { fixRounds: Number(state.fixRounds) + 1 };
        },
      },
    });
    const result = await compiled.invoke({});
    expect(order).toEqual([
      'review:0',
      'fix:0',
      'review:1',
      'fix:1',
      'review:2',
    ]);
    expect(result.fixRounds).toBe(2);
    expect((result.review_result as { findings: unknown[] }).findings).toEqual([]);
  });

  it('enforces recursion bounds on runaway loops', async () => {
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'runaway',
      name: '无界循环',
      roles: [],
      nodes: [
        { id: 'gate', type: 'gate', condition: 'always' },
        { id: 'loop', type: 'tool', tool: 'fingerprint', outputs: ['status'], config: { params: { manifestRef: 'm' } } },
      ],
      edges: [
        { from: 'gate', to: 'loop', when: 'always' },
        { from: 'loop', to: 'gate' },
      ],
      entry: 'gate',
      limits: { maxNodeExecutions: 5, maxSteps: 4 },
    });
    const compiled = compileWorkflow(spec, {
      executors: { loop: () => ({ status: 'again' }) },
    });
    await expect(compiled.invoke({})).rejects.toThrow();
  });

  it('executes parallel fan-out and deterministic merge of findings', async () => {
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'parallel-demo',
      name: '并行合并演示',
      roles: [],
      state: {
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
      },
      nodes: [
        { id: 'fork', type: 'gate', condition: 'always' },
        {
          id: 'review_a',
          type: 'agent',
          role: 'reviewer',
          task: 'A',
          outputs: ['findings_a'],
        },
        {
          id: 'review_b',
          type: 'agent',
          role: 'reviewer',
          task: 'B',
          outputs: ['findings_b'],
        },
        {
          id: 'merge',
          type: 'merge',
          strategy: 'findings',
          inputs: ['findings_a', 'findings_b'],
          outputs: ['merged'],
        },
      ],
      edges: [
        { from: 'fork', to: 'review_a' },
        { from: 'fork', to: 'review_b' },
        { from: 'review_a', to: 'merge' },
        { from: 'review_b', to: 'merge' },
      ],
      entry: 'fork',
      limits: { maxNodeExecutions: 10 },
    });
    const makeExecutors = (): Record<string, NodeExecutor> => ({
      review_a: () => ({
        findings_a: {
          findings: [
            { severity: '一般', location: 'a.ts:1', issue: 'same', views: ['correctness'] },
            { severity: '建议', location: 'a.ts:2', issue: 'style' },
          ],
          summary: 'correctness',
        },
      }),
      review_b: () => ({
        findings_b: {
          findings: [
            { severity: '严重', location: 'a.ts:1', issue: 'same', views: ['security'] },
            { severity: '严重', location: 'b.ts:9', issue: 'injection', views: ['security'] },
          ],
          summary: 'security',
        },
      }),
    });
    const first = await compileWorkflow(spec, { executors: makeExecutors() }).invoke({});
    const second = await compileWorkflow(spec, { executors: makeExecutors() }).invoke({});
    expect(JSON.stringify(first.merged)).toBe(JSON.stringify(second.merged));
    const merged = first.merged as {
      findings: Array<{ id: string; severity: string; location: string; issue: string; views?: string[] }>;
      summary: string;
    };
    expect(merged.findings).toHaveLength(3);
    expect(merged.findings[0]).toMatchObject({
      id: 'f-1',
      severity: '严重',
      location: 'a.ts:1',
      issue: 'same',
      views: ['correctness', 'security'],
    });
    expect(merged.findings.map((finding) => finding.id)).toEqual(['f-1', 'f-2', 'f-3']);
  });

  it('merge node supports usage summation and fixes merge deterministically', async () => {
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'merge-demo',
      name: '合并演示',
      roles: [],
      state: {
        usage_a: { reducer: { kind: 'sumUsage' }, type: 'usage' },
        usage_b: { reducer: { kind: 'sumUsage' }, type: 'usage' },
        usage: { reducer: { kind: 'sumUsage' }, type: 'usage' },
        fixes_a: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
        fixes_b: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
        fixes: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
      },
      nodes: [
        { id: 'fork', type: 'gate', condition: 'always' },
        { id: 'a', type: 'agent', role: 'reviewer', task: 'a', outputs: ['usage_a', 'fixes_a'] },
        { id: 'b', type: 'agent', role: 'reviewer', task: 'b', outputs: ['usage_b', 'fixes_b'] },
        {
          id: 'merge_usage',
          type: 'merge',
          strategy: 'usage',
          inputs: ['usage_a', 'usage_b'],
          outputs: ['usage'],
        },
        {
          id: 'merge_fixes',
          type: 'merge',
          strategy: 'fixes',
          inputs: ['fixes_a', 'fixes_b'],
          outputs: ['fixes'],
        },
      ],
      edges: [
        { from: 'fork', to: 'a' },
        { from: 'fork', to: 'b' },
        { from: 'a', to: 'merge_usage' },
        { from: 'b', to: 'merge_usage' },
        { from: 'a', to: 'merge_fixes' },
        { from: 'b', to: 'merge_fixes' },
      ],
      entry: 'fork',
      limits: { maxNodeExecutions: 10 },
    });
    const compiled = compileWorkflow(spec, {
      executors: {
        a: () => ({
          usage_a: { calls: 1, inputTokens: 10, outputTokens: 5 },
          fixes_a: { fixes: [{ finding_id: 'f-1', status: 'fixed', note: 'ok' }] },
        }),
        b: () => ({
          usage_b: { calls: 2, inputTokens: 20, outputTokens: 7, cachedTokens: 4 },
          fixes_b: {
            fixes: [{ finding_id: 'f-2', status: 'skipped', note: 'later' }],
            deleted: ['old.ts'],
          },
        }),
      },
    });
    const result = await compiled.invoke({});
    expect(result.usage).toMatchObject({
      calls: 3,
      inputTokens: 30,
      outputTokens: 12,
      cachedTokens: 4,
    });
    expect(result.fixes).toEqual({
      fixes: [
        { finding_id: 'f-1', status: 'fixed', note: 'ok' },
        { finding_id: 'f-2', status: 'skipped', note: 'later' },
      ],
      deleted: ['old.ts'],
    });
  });

  it('applies non-idempotent initial state (append/sumUsage) exactly once', async () => {
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'initial-once',
      name: '初始值仅一次',
      roles: [],
      state: {
        items: { reducer: { kind: 'append' }, type: 'array', initial: ['seed'] },
        usage: {
          reducer: { kind: 'sumUsage' },
          type: 'usage',
          initial: { calls: 2, inputTokens: 10, outputTokens: 1 },
        },
      },
      nodes: [
        { id: 'noop', type: 'gate', condition: 'always' },
      ],
      edges: [],
      entry: 'noop',
      limits: { maxNodeExecutions: 5 },
    });
    // invoke with no state input: channel defaults must not be re-applied.
    const compiled = compileWorkflow(spec);
    const result = await compiled.invoke({});
    expect(result.items).toEqual(['seed']);
    expect(result.usage).toEqual({ calls: 2, inputTokens: 10, outputTokens: 1 });

    // input overrides follow createInitialState semantics (replace initial for append/sumUsage).
    const overridden = await compiled.invoke({ items: ['more'] });
    expect(overridden.items).toEqual(['more']);
  });

  it('enforces maxNodeExecutions as a hard node-execution limit', async () => {
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'exec-limit',
      name: '执行次数上限',
      roles: [],
      nodes: [
        { id: 'gate', type: 'gate', condition: 'always' },
        {
          id: 'loop',
          type: 'tool',
          tool: 'fingerprint',
          outputs: ['status'],
          config: { params: { manifestRef: 'm' } },
        },
      ],
      edges: [
        { from: 'gate', to: 'loop', when: 'always' },
        { from: 'loop', to: 'gate' },
      ],
      entry: 'gate',
      limits: { maxNodeExecutions: 4, maxSteps: 50 },
    });
    let loopRuns = 0;
    const compiled = compileWorkflow(spec, {
      executors: {
        loop: () => {
          loopRuns += 1;
          return { status: 'again' };
        },
      },
    });
    await expect(compiled.invoke({})).rejects.toThrow(/maxNodeExecutions=4/);
    expect(loopRuns).toBeLessThanOrEqual(2);
    expect(loopRuns).toBeGreaterThan(0);
  });

  it('enforces maxFixRounds for fixer-role executions', async () => {
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'fix-limit',
      name: '修复轮次上限',
      roles: [],
      nodes: [
        { id: 'gate', type: 'gate', condition: 'always' },
        {
          id: 'repair',
          type: 'agent',
          role: 'fixer',
          task: '修复',
          outputs: ['fixRounds'],
        },
      ],
      edges: [
        { from: 'gate', to: 'repair', when: 'always' },
        { from: 'repair', to: 'gate' },
      ],
      entry: 'gate',
      limits: { maxFixRounds: 2, maxSteps: 50 },
    });
    let repairRuns = 0;
    const compiled = compileWorkflow(spec, {
      executors: {
        repair: ({ state }) => {
          repairRuns += 1;
          return { fixRounds: Number(state.fixRounds) + 1 };
        },
      },
    });
    await expect(compiled.invoke({})).rejects.toThrow(/maxFixRounds=2/);
    expect(repairRuns).toBe(2);
  });

  it('enforces maxFixRounds for fix_result-contract nodes with custom roles', async () => {
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'fix-contract-limit',
      name: '契约定界修复轮次',
      roles: [{ id: 'repairer', prompt: '修复', tools: [], permissions: 'auto' }],
      state: {
        fixes: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
      },
      nodes: [
        { id: 'gate', type: 'gate', condition: 'always' },
        {
          id: 'repair',
          type: 'agent',
          role: 'repairer',
          task: '修复',
          outputs: ['fixes'],
          contract: 'fix_result',
        },
      ],
      edges: [
        { from: 'gate', to: 'repair', when: 'always' },
        { from: 'repair', to: 'gate' },
      ],
      entry: 'gate',
      limits: { maxFixRounds: 2, maxSteps: 50 },
    });
    let repairRuns = 0;
    const compiled = compileWorkflow(spec, {
      executors: {
        repair: () => {
          repairRuns += 1;
          return { fixes: { fixes: [] } };
        },
      },
    });
    await expect(compiled.invoke({})).rejects.toThrow(/maxFixRounds=2/);
    expect(repairRuns).toBe(2);
  });

  it('rejects updates to declared state keys that are not in the node outputs (except engine control keys)', async () => {
    const compiled = compileWorkflow(branchingSpec(), {
      executors: {
        left: () => ({ steps: ['not-declared-as-output'] }),
        right: () => ({}),
      },
    });
    await expect(compiled.invoke({ route: 'left' })).rejects.toThrow(/未在 outputs 中声明/);
  });

  it('reports node id / state key collisions with a readable compile error', () => {
    const spec = {
      specVersion: 1,
      id: 'collision-demo',
      name: '命名冲突',
      roles: [],
      state: {
        review: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [{ id: 'review', type: 'agent', role: 'reviewer', task: '审查', outputs: ['review'] }],
      edges: [],
      entry: 'review',
      limits: {},
    };
    expect(() => compileWorkflow(spec)).toThrow(/同名/);
  });

  it('fails clearly when a node has no executor', async () => {
    const compiled = compileWorkflow(BUILTIN_TEMPLATES['single-review']);
    await expect(compiled.invoke({})).rejects.toThrow(/没有默认执行器/);
  });
});
