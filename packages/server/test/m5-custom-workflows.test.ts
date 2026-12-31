import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedChatModel, closeAllSqliteOwners } from '@crw2/workflow';
import { cleanupTestResources, makeTempDir, startTestServer, waitUntil } from './helpers.js';

afterEach(async () => {
  await cleanupTestResources();
  closeAllSqliteOwners();
});

describe('M5 server custom workflows: composition and resolver injection', () => {
  it('loads custom workflows in two passes and resolves custom subworkflows at run time', async () => {
    const dir = makeTempDir();
    const workflowsDir = path.join(dir, 'workflows');
    fs.mkdirSync(workflowsDir, { recursive: true });
    const child = {
      specVersion: 1,
      id: 'custom-child',
      name: '自定义子流程',
      roles: [{ id: 'worker', prompt: '执行', tools: [], permissions: 'auto' }],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      },
      nodes: [
        {
          id: 'work',
          type: 'agent',
          role: 'worker',
          task: '回声',
          inputs: ['requirement'],
          outputs: ['out'],
        },
      ],
      edges: [],
      entry: 'work',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    };
    fs.writeFileSync(path.join(workflowsDir, 'child.json'), JSON.stringify(child, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(workflowsDir, 'parent.yaml'),
      [
        'specVersion: 1',
        'id: custom-parent',
        'name: 自定义父流程',
        'roles: []',
        'state:',
        '  requirement: { reducer: { kind: replace }, type: string, initial: "" }',
        '  out: { reducer: { kind: replace }, type: string, initial: "" }',
        'nodes:',
        '  - id: sub',
        '    type: subworkflow',
        '    specRef: custom-child',
        '    inputs: [requirement]',
        '    outputs: [out]',
        'edges: []',
        'entry: sub',
        'limits: { maxNodeExecutions: 10, maxSteps: 20, maxSubworkflowDepth: 2 }',
        '',
      ].join('\n'),
      'utf8',
    );
    const model = new ScriptedChatModel([{ content: 'ECHO_FROM_CHILD' }]);
    const server = await startTestServer({ dir, model });

    const list = await server.json<{ workflows: Array<{ id: string }> }>('/api/workflows');
    expect(list.body.workflows.map((item) => item.id)).toEqual(
      expect.arrayContaining(['custom-parent', 'custom-child']),
    );

    const start = await server.json<{ runId: string; status: string }>('/api/runs', {
      method: 'POST',
      body: { workflowId: 'custom-parent', requirement: 'hello' },
    });
    expect(start.status).toBe(202);
    const runId = start.body.runId;
    const detail = await waitUntil(async () => {
      const res = await server.json<{
        record?: { status: string };
        state?: { out?: string };
        children?: Array<{ specId: string; status: string }>;
      }>(`/api/runs/${runId}`);
      return res.status === 200 && res.body.record?.status === 'completed' ? res : undefined;
    });
    expect(detail.body.state?.out).toBe('ECHO_FROM_CHILD');
    expect(detail.body.children ?? []).toEqual(
      expect.arrayContaining([expect.objectContaining({ specId: 'custom-child', status: 'completed' })]),
    );
    const usage = await server.json<{
      totals: { runs: number; calls: number };
      runs: Array<{ specId: string }>;
    }>('/api/usage');
    expect(usage.body.totals).toMatchObject({ runs: 1, calls: 1 });
    expect(usage.body.runs.map((item) => item.specId)).toEqual(['custom-parent']);
  });

  it('treats direct workflow file edits as author mode (register/promote base revision over approved patches)', async () => {
    const dir = makeTempDir();
    const workflowsDir = path.join(dir, 'workflows');
    fs.mkdirSync(workflowsDir, { recursive: true });
    const filePath = path.join(workflowsDir, 'author.json');
    const baseSpec = {
      specVersion: 1,
      id: 'author-workflow',
      name: '作者模式工作流',
      description: '原始描述',
      roles: [],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [{ id: 'work', type: 'agent', role: 'reviewer', task: '原任务', outputs: ['out'] }],
      edges: [],
      entry: 'work',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    };
    fs.writeFileSync(filePath, JSON.stringify(baseSpec, null, 2), 'utf8');
    const server = await startTestServer({ dir });
    try {
      const detail0 = await server.json<{
        description?: string;
        specHash: string;
        latestApprovedRevisionId?: string;
        revisions: Array<{ id: string; actor: string; rationale: string; status: string }>;
      }>('/api/workflows/author-workflow');
      expect(detail0.status).toBe(200);
      expect(detail0.body.description).toBe('原始描述');
      const baseRevision = detail0.body.revisions.find(
        (revision) => revision.id === detail0.body.latestApprovedRevisionId,
      );
      expect(baseRevision).toMatchObject({ actor: 'author', status: 'approved' });
      expect(baseRevision?.rationale).toContain('author-mode');

      // An approved patch becomes the effective spec while the file is unchanged.
      const proposed = await server.json<{ status: string; revisionId: string }>(
        '/api/workflows/author-workflow/patches',
        {
          method: 'POST',
          body: { patch: [{ op: 'replace', path: '/description', value: '补丁描述' }], rationale: '补丁生效' },
        },
      );
      expect(proposed.status).toBe(201);
      expect(proposed.body.status).toBe('proposed');
      const approved = await server.json<{ status: string }>(
        `/api/workflows/author-workflow/patches/${proposed.body.revisionId}/approve`,
        { method: 'POST', body: {} },
      );
      expect(approved.status).toBe(200);
      expect(approved.body.status).toBe('approved');
      const patched = await server.json<{
        description?: string;
        specHash: string;
        latestApprovedRevisionId?: string;
      }>('/api/workflows/author-workflow');
      expect(patched.body.description).toBe('补丁描述');
      expect(patched.body.latestApprovedRevisionId).toBe(proposed.body.revisionId);

      // Direct file edit (new content) is author mode: new base revision wins over the patch.
      const edited = { ...baseSpec, description: '作者直改描述', name: '作者模式工作流（改）' };
      fs.writeFileSync(filePath, JSON.stringify(edited, null, 2), 'utf8');
      await server.json('/api/workflows');
      const afterEdit = await server.json<{
        description?: string;
        specHash: string;
        latestApprovedRevisionId?: string;
        revisions: Array<{ id: string; actor: string; parentRevisionId?: string }>;
      }>('/api/workflows/author-workflow');
      expect(afterEdit.body.description).toBe('作者直改描述');
      expect(afterEdit.body.specHash).not.toBe(patched.body.specHash);
      const latestAfterEdit = afterEdit.body.revisions.find(
        (revision) => revision.id === afterEdit.body.latestApprovedRevisionId,
      );
      expect(latestAfterEdit?.actor).toBe('author');

      // Reverting the file to old content promotes that base revision again (author mode).
      fs.writeFileSync(filePath, JSON.stringify(baseSpec, null, 2), 'utf8');
      await server.json('/api/workflows');
      const afterRevert = await server.json<{
        description?: string;
        latestApprovedRevisionId?: string;
      }>('/api/workflows/author-workflow');
      expect(afterRevert.body.description).toBe('原始描述');
      expect(afterRevert.body.latestApprovedRevisionId).toBe(detail0.body.latestApprovedRevisionId);
    } finally {
      await server.close();
    }
  });

  it('surfaces a direct workflow file edit on the first refresh without pre-warming', async () => {
    const dir = makeTempDir();
    const workflowsDir = path.join(dir, 'workflows');
    fs.mkdirSync(workflowsDir, { recursive: true });
    const templateSpec = {
      specVersion: 1,
      id: 'fresh-edit',
      name: '直改模板',
      roles: [],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [{ id: 'review', type: 'agent', role: 'reviewer', task: '执行', outputs: ['out'] }],
      edges: [],
      entry: 'review',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 10_000 },
    };
    const filePath = path.join(workflowsDir, 'fresh-edit.json');
    fs.writeFileSync(filePath, JSON.stringify(templateSpec, null, 2), 'utf8');
    const parentSpecFor = (nodeRef: string) => ({
      specVersion: 1,
      id: 'fresh-edit-parent',
      name: '直改校验父级',
      roles: [],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [{ id: 'work', type: 'agent', role: 'reviewer', task: '执行', outputs: ['out'] }],
      edges: [],
      entry: 'work',
      limits: {
        maxNodeExecutions: 5,
        maxDepth: 2,
        maxSteps: 10,
        maxToolRounds: 5,
        maxTotalTokens: 10_000,
      },
      orchestration: {
        allowedTemplates: ['fresh-edit'],
        allowedNodeTypes: [],
        allowedNodes: [{ ref: nodeRef, type: 'agent', role: 'reviewer' }],
        maxSteps: 4,
        maxDepth: 1,
        maxPlanBudget: {},
      },
    });
    const server = await startTestServer({ dir });
    try {
      // Startup registered the base revision for the original file content.
      const before = await server.json<{ valid: boolean; errors: string[] }>(
        '/api/workflows/validate',
        { method: 'POST', body: { spec: parentSpecFor('fresh-edit:patched') } },
      );
      expect(before.body.valid).toBe(false);

      const edited = {
        ...templateSpec,
        nodes: [{ id: 'patched', type: 'agent', role: 'reviewer', task: '执行', outputs: ['out'] }],
        entry: 'patched',
      };
      fs.writeFileSync(filePath, JSON.stringify(edited, null, 2), 'utf8');

      // First request after the edit must already validate against the new node.
      const after = await server.json<{ valid: boolean; errors: string[] }>(
        '/api/workflows/validate',
        { method: 'POST', body: { spec: parentSpecFor('fresh-edit:patched') } },
      );
      expect(after.body).toMatchObject({ valid: true, errors: [] });
      const stale = await server.json<{ valid: boolean; errors: string[] }>(
        '/api/workflows/validate',
        { method: 'POST', body: { spec: parentSpecFor('fresh-edit:review') } },
      );
      expect(stale.body.valid).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('loads simultaneously edited parent and child files on the first refresh', async () => {
    const dir = makeTempDir();
    const workflowsDir = path.join(dir, 'workflows');
    fs.mkdirSync(workflowsDir, { recursive: true });
    const childSpec = (nodeId: string) => ({
      specVersion: 1,
      id: 'linked-child',
      name: '联动子模板',
      roles: [],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [{ id: nodeId, type: 'agent', role: 'reviewer', task: '执行', outputs: ['out'] }],
      edges: [],
      entry: nodeId,
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 10_000 },
    });
    const parentSpec = (nodeRef: string) => ({
      specVersion: 1,
      id: 'linked-parent',
      name: '联动父模板',
      roles: [],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [{ id: 'work', type: 'agent', role: 'reviewer', task: '执行', outputs: ['out'] }],
      edges: [],
      entry: 'work',
      limits: {
        maxNodeExecutions: 5,
        maxDepth: 2,
        maxSteps: 10,
        maxToolRounds: 5,
        maxTotalTokens: 10_000,
      },
      orchestration: {
        allowedTemplates: ['linked-child'],
        allowedNodeTypes: [],
        allowedNodes: [{ ref: nodeRef, type: 'agent', role: 'reviewer' }],
        maxSteps: 4,
        maxDepth: 1,
        maxPlanBudget: {},
      },
    });
    const childPath = path.join(workflowsDir, 'linked-child.json');
    const parentPath = path.join(workflowsDir, 'linked-parent.json');
    fs.writeFileSync(childPath, JSON.stringify(childSpec('review'), null, 2), 'utf8');
    fs.writeFileSync(
      parentPath,
      JSON.stringify(parentSpec('linked-child:review'), null, 2),
      'utf8',
    );
    const server = await startTestServer({ dir });
    try {
      fs.writeFileSync(childPath, JSON.stringify(childSpec('patched'), null, 2), 'utf8');
      fs.writeFileSync(
        parentPath,
        JSON.stringify(parentSpec('linked-child:patched'), null, 2),
        'utf8',
      );
      const list = await server.json<{
        workflows: Array<{ id: string }>;
        errors?: Array<{ file: string; errors: string[] }>;
      }>('/api/workflows');
      expect(list.body.workflows.map((item) => item.id)).toEqual(
        expect.arrayContaining(['linked-child', 'linked-parent']),
      );
      expect(list.body.errors ?? []).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('persists author-mode file hashes so reverting content after a restart re-promotes the base revision', async () => {
    const dir = makeTempDir();
    const workflowsDir = path.join(dir, 'workflows');
    fs.mkdirSync(workflowsDir, { recursive: true });
    const filePath = path.join(workflowsDir, 'restart.json');
    const baseSpec = {
      specVersion: 1,
      id: 'restart-author',
      name: '重启作者模式',
      description: '原始描述',
      roles: [],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [{ id: 'work', type: 'agent', role: 'reviewer', task: '原任务', outputs: ['out'] }],
      edges: [],
      entry: 'work',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
    };
    fs.writeFileSync(filePath, JSON.stringify(baseSpec, null, 2), 'utf8');
    const server1 = await startTestServer({ dir });
    let baseRevisionId = '';
    try {
      const detail = await server1.json<{ latestApprovedRevisionId?: string }>(
        '/api/workflows/restart-author',
      );
      baseRevisionId = detail.body.latestApprovedRevisionId ?? '';
      expect(baseRevisionId).toMatch(/^rev_base_/);
      const proposed = await server1.json<{ revisionId: string }>(
        '/api/workflows/restart-author/patches',
        {
          method: 'POST',
          body: { patch: [{ op: 'replace', path: '/description', value: '补丁描述' }], rationale: '补丁' },
        },
      );
      await server1.json(`/api/workflows/restart-author/patches/${proposed.body.revisionId}/approve`, {
        method: 'POST',
        body: {},
      });
      fs.writeFileSync(
        filePath,
        JSON.stringify({ ...baseSpec, description: '新内容' }, null, 2),
        'utf8',
      );
      await server1.json('/api/workflows');
      const edited = await server1.json<{ description?: string }>('/api/workflows/restart-author');
      expect(edited.body.description).toBe('新内容');
    } finally {
      await server1.close();
    }

    const server2 = await startTestServer({ dir });
    try {
      fs.writeFileSync(filePath, JSON.stringify(baseSpec, null, 2), 'utf8');
      const list = await server2.json('/api/workflows');
      expect(list.status).toBe(200);
      const reverted = await server2.json<{
        description?: string;
        latestApprovedRevisionId?: string;
      }>('/api/workflows/restart-author');
      expect(reverted.body.description).toBe('原始描述');
      expect(reverted.body.latestApprovedRevisionId).toBe(baseRevisionId);
    } finally {
      await server2.close();
    }
  });

  it('surfaces invalid workflow file errors in /api/workflows and validates specs via POST /api/workflows/validate', async () => {
    const dir = makeTempDir();
    const workflowsDir = path.join(dir, 'workflows');
    fs.mkdirSync(workflowsDir, { recursive: true });
    fs.writeFileSync(
      path.join(workflowsDir, 'bad-workflow.yaml'),
      ['specVersion: 1', 'id: bad-custom', 'name: 坏文件', 'roles: []', 'state: {}', 'nodes: []', 'edges: []', 'entry: missing', ''].join(
        '\n',
      ),
      'utf8',
    );
    fs.writeFileSync(
      path.join(workflowsDir, 'semantic-bad.json'),
      JSON.stringify({
        specVersion: 1,
        id: 'semantic-bad',
        name: '语义坏模板',
        roles: [],
        state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
        nodes: [{ id: 'n', type: 'agent', role: 'reviewer', task: 'x', outputs: ['out'] }],
        edges: [{ from: 'n', to: 'ghost' }],
        entry: 'n',
        limits: { maxNodeExecutions: 5 },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(workflowsDir, 'depends-bad.json'),
      JSON.stringify({
        specVersion: 1,
        id: 'depends-bad',
        name: '依赖坏模板',
        roles: [],
        state: {
          requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
          out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        },
        nodes: [
          { id: 'sub', type: 'subworkflow', specRef: 'semantic-bad', outputs: ['out'] },
        ],
        edges: [],
        entry: 'sub',
        limits: { maxSubworkflowDepth: 2, maxNodeExecutions: 5 },
      }),
      'utf8',
    );
    const server = await startTestServer({ dir });
    try {
      const list = await server.json<{
        workflows: Array<{ id: string }>;
        errors?: Array<{ file: string; errors: string[] }>;
      }>('/api/workflows');
      expect(list.status).toBe(200);
      expect(list.body.workflows.some((item) => item.id === 'bad-custom')).toBe(false);
      expect(list.body.workflows.some((item) => item.id === 'semantic-bad')).toBe(false);
      expect(list.body.workflows.some((item) => item.id === 'depends-bad')).toBe(false);
      expect(list.body.errors).toBeDefined();
      expect(list.body.errors?.some((item) => item.file === 'bad-workflow.yaml')).toBe(true);
      const badEntry = list.body.errors?.find((item) => item.file === 'bad-workflow.yaml');
      expect(badEntry?.errors.length).toBeGreaterThan(0);
      expect(badEntry?.errors.join(' ')).not.toContain(dir);
      const dependentEntry = list.body.errors?.find((item) => item.file === 'depends-bad.json');
      expect(dependentEntry?.errors.join(' ')).toContain('semantic-bad');

      const invalid = await server.json<{ valid: boolean; errors: string[] }>(
        '/api/workflows/validate',
        { method: 'POST', body: { content: '{{{ not valid json or yaml' } },
      );
      expect(invalid.status).toBe(200);
      expect(invalid.body.valid).toBe(false);
      expect(invalid.body.errors.length).toBeGreaterThan(0);

      const semanticInvalid = await server.json<{ valid: boolean; errors: string[] }>(
        '/api/workflows/validate',
        {
          method: 'POST',
          body: {
            spec: {
              specVersion: 1,
              id: 'validate-invalid',
              name: '坏 Spec',
              roles: [],
              state: {},
              nodes: [],
              edges: [],
              entry: 'missing',
              limits: { maxNodeExecutions: 5 },
            },
          },
        },
      );
      expect(semanticInvalid.body.valid).toBe(false);
      expect(semanticInvalid.body.errors.length).toBeGreaterThan(0);

      const validContent = [
        'specVersion: 1',
        'id: validate-demo',
        'name: 校验演示',
        'roles: []',
        'state:',
        '  out: { reducer: { kind: replace }, type: string, initial: "" }',
        'nodes:',
        '  - id: ex',
        '    type: agent',
        '    role: reviewer',
        '    task: 输出结果',
        '    outputs: [out]',
        'edges: []',
        'entry: ex',
        'limits: { maxNodeExecutions: 5, maxToolRounds: 5, maxTotalTokens: 50000 }',
        '',
      ].join('\n');
      const valid = await server.json<{
        valid: boolean;
        errors: string[];
        specId?: string;
        specHash?: string;
        mermaid?: string;
      }>('/api/workflows/validate', { method: 'POST', body: { content: validContent } });
      expect(valid.status).toBe(200);
      expect(valid.body).toMatchObject({ valid: true, errors: [], specId: 'validate-demo' });
      expect(valid.body.specHash).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(valid.body.mermaid).toContain('flowchart TD');

      const both = await server.json<{ error?: { code: string } }>('/api/workflows/validate', {
        method: 'POST',
        body: { content: validContent, spec: { specVersion: 1 } },
      });
      expect(both.status).toBe(422);
      expect(both.body.error?.code).toBe('validation_failed');
    } finally {
      await server.close();
    }
  });

  it('validates against approved custom revisions and exposes shared duplicate/cascade errors', async () => {
    const dir = makeTempDir();
    const workflowsDir = path.join(dir, 'workflows');
    fs.mkdirSync(workflowsDir, { recursive: true });
    const templateSpec = {
      specVersion: 1,
      id: 'patch-template',
      name: '可补丁模板',
      roles: [],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [
        { id: 'review', type: 'agent', role: 'reviewer', task: '执行', outputs: ['out'] },
      ],
      edges: [],
      entry: 'review',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 10_000 },
    };
    fs.writeFileSync(
      path.join(workflowsDir, 'patch-template.json'),
      JSON.stringify(templateSpec, null, 2),
      'utf8',
    );
    const server = await startTestServer({ dir });
    try {
      const detail = await server.json<{ latestApprovedRevisionId?: string }>(
        '/api/workflows/patch-template',
      );
      expect(detail.status).toBe(200);
      const proposed = await server.json<{ status: string; revisionId: string }>(
        '/api/workflows/patch-template/patches',
        {
          method: 'POST',
          body: {
            baseRevisionId: detail.body.latestApprovedRevisionId,
            patch: [
              { op: 'replace', path: '/nodes/0/id', value: 'patched' },
              { op: 'replace', path: '/entry', value: 'patched' },
            ],
            rationale: '改节点 id',
          },
        },
      );
      expect(proposed.body.status).toBe('proposed');
      const approved = await server.json<{ status: string }>(
        `/api/workflows/patch-template/patches/${proposed.body.revisionId}/approve`,
        { method: 'POST', body: {} },
      );
      expect(approved.body.status).toBe('approved');

      const parentSpec = {
        specVersion: 1,
        id: 'parent-orch',
        name: '父编排',
        roles: [],
        state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
        nodes: [
          { id: 'work', type: 'agent', role: 'reviewer', task: '执行', outputs: ['out'] },
        ],
        edges: [],
        entry: 'work',
        limits: {
          maxNodeExecutions: 5,
          maxDepth: 2,
          maxSteps: 10,
          maxToolRounds: 5,
          maxTotalTokens: 10_000,
        },
        orchestration: {
          allowedTemplates: ['patch-template'],
          allowedNodeTypes: [],
          allowedNodes: [{ ref: 'patch-template:patched', type: 'agent', role: 'reviewer' }],
          maxSteps: 4,
          maxDepth: 1,
          maxPlanBudget: {},
        },
      };
      const valid = await server.json<{ valid: boolean; errors: string[] }>(
        '/api/workflows/validate',
        { method: 'POST', body: { spec: parentSpec } },
      );
      expect(valid.body).toMatchObject({ valid: true, errors: [] });

      const staleParent = {
        ...parentSpec,
        orchestration: {
          ...parentSpec.orchestration,
          allowedNodes: [{ ref: 'patch-template:review', type: 'agent', role: 'reviewer' }],
        },
      };
      const stale = await server.json<{ valid: boolean; errors: string[] }>(
        '/api/workflows/validate',
        { method: 'POST', body: { spec: staleParent } },
      );
      expect(stale.body.valid).toBe(false);
      expect(stale.body.errors.join(' ')).toContain('不存在的节点 "review"');

      const simple = (id: string, nodeId = 'review') => ({
        specVersion: 1,
        id,
        name: `工作流 ${id}`,
        roles: [{ id: 'worker', prompt: '执行任务', tools: [], permissions: 'auto' }],
        state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
        nodes: [{ id: nodeId, type: 'agent', role: 'worker', task: '执行', outputs: ['out'] }],
        edges: [],
        entry: nodeId,
        limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 10_000 },
      });
      fs.writeFileSync(path.join(workflowsDir, 'a-dup.json'), JSON.stringify(simple('dup')), 'utf8');
      fs.writeFileSync(path.join(workflowsDir, 'b-dup.json'), JSON.stringify(simple('dup')), 'utf8');
      fs.writeFileSync(
        path.join(workflowsDir, 'bad-child.json'),
        JSON.stringify({ ...simple('bad-child'), edges: [{ from: 'review', to: 'ghost' }] }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(workflowsDir, 'parent-dep.json'),
        JSON.stringify({
          specVersion: 1,
          id: 'parent-dep',
          name: '依赖坏模板',
          roles: [],
          state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
          nodes: [{ id: 'sub', type: 'subworkflow', specRef: 'bad-child', outputs: ['out'] }],
          edges: [],
          entry: 'sub',
          limits: { maxNodeExecutions: 5, maxSubworkflowDepth: 2 },
        }),
        'utf8',
      );
      const list = await server.json<{
        errors?: Array<{ file: string; errors: string[] }>;
      }>('/api/workflows');
      expect(list.status).toBe(200);
      const dupIssue = list.body.errors?.find((item) => item.file === 'b-dup.json');
      expect(dupIssue?.errors.join(' ')).toContain('工作流 id "dup" 与已注册工作流冲突');
      const parentIssue = list.body.errors?.find((item) => item.file === 'parent-dep.json');
      expect(parentIssue?.errors.join(' ')).toContain('bad-child');
    } finally {
      await server.close();
    }
  });
});
