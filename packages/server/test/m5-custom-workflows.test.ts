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
  });
});
