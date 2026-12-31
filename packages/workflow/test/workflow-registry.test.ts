import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadWorkflowRegistry, parseWorkflowSpec, validateWorkflowSpec } from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
  }
});

function makeWorkflowsDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-registry-'));
  tempDirs.push(dir);
  return dir;
}

function customSpec(id: string, nodeId = 'review', extra: Record<string, unknown> = {}) {
  return {
    specVersion: 1,
    id,
    name: `工作流 ${id}`,
    roles: [{ id: 'worker', prompt: '执行任务', tools: [], permissions: 'auto' }],
    state: {
      requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
    },
    nodes: [
      { id: nodeId, type: 'agent', role: 'worker', task: '执行', outputs: ['out'] },
    ],
    edges: [],
    entry: nodeId,
    limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 10_000 },
    ...extra,
  };
}

describe('shared workflow registry', () => {
  it('uses effective approved revisions over raw files over builtins', () => {
    const dir = makeWorkflowsDir();
    const raw = customSpec('patch-template', 'review');
    const patched = customSpec('patch-template', 'patched');
    fs.writeFileSync(path.join(dir, 'patch-template.json'), JSON.stringify(raw), 'utf8');

    const rawResult = loadWorkflowRegistry({ workflowsDir: dir });
    expect(rawResult.entries.find((entry) => entry.id === 'patch-template')?.spec.nodes[0]?.id).toBe(
      'review',
    );
    expect(rawResult.knownTemplates['patch-template']?.nodes[0]?.id).toBe('review');
    expect(rawResult.knownTemplates['single-review']?.id).toBe('single-review');

    const effective = { 'patch-template': parseWorkflowSpec(patched) };
    const effectiveResult = loadWorkflowRegistry({ workflowsDir: dir, effective });
    expect(
      effectiveResult.entries.find((entry) => entry.id === 'patch-template')?.spec.nodes[0]?.id,
    ).toBe('review');
    expect(effectiveResult.knownTemplates['patch-template']?.nodes[0]?.id).toBe('patched');
  });

  it('reports duplicate workflow ids deterministically with the conflicting file', () => {
    const dir = makeWorkflowsDir();
    fs.writeFileSync(path.join(dir, 'a-dup.json'), JSON.stringify(customSpec('dup')), 'utf8');
    fs.writeFileSync(path.join(dir, 'b-dup.json'), JSON.stringify(customSpec('dup')), 'utf8');

    const result = loadWorkflowRegistry({ workflowsDir: dir });
    expect(result.entries.filter((entry) => entry.id === 'dup')).toHaveLength(1);
    const issue = result.errors.find((item) => item.file === 'b-dup.json');
    expect(issue?.errors.join(' ')).toContain('工作流 id "dup" 与已注册工作流冲突');
  });

  it('prunes dependency cascade failures and reports the same validation error', () => {
    const dir = makeWorkflowsDir();
    const badChild = customSpec('bad-child', 'review', {
      edges: [{ from: 'review', to: 'ghost' }],
    });
    const parent = {
      specVersion: 1,
      id: 'parent-dep',
      name: '依赖坏模板',
      roles: [],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [{ id: 'sub', type: 'subworkflow', specRef: 'bad-child', outputs: ['out'] }],
      edges: [],
      entry: 'sub',
      limits: { maxNodeExecutions: 5, maxSubworkflowDepth: 2 },
    };
    fs.writeFileSync(path.join(dir, 'bad-child.json'), JSON.stringify(badChild), 'utf8');
    fs.writeFileSync(path.join(dir, 'parent-dep.json'), JSON.stringify(parent), 'utf8');

    const result = loadWorkflowRegistry({ workflowsDir: dir });
    expect(result.entries.some((entry) => entry.id === 'bad-child')).toBe(false);
    expect(result.entries.some((entry) => entry.id === 'parent-dep')).toBe(false);
    const childIssue = result.errors.find((item) => item.file === 'bad-child.json');
    expect(childIssue?.errors.join(' ')).toContain('ghost');
    const parentIssue = result.errors.find((item) => item.file === 'parent-dep.json');
    expect(parentIssue?.errors.join(' ')).toContain('bad-child');
    const rawParent = loadWorkflowRegistry({ workflowsDir: dir });
    const parentValidation = validateWorkflowSpec(parent, {
      knownTemplates: rawParent.knownTemplates,
    });
    expect(parentValidation.valid).toBe(false);
    expect(parentValidation.errors.join(' ')).toContain('bad-child');
  });
});
