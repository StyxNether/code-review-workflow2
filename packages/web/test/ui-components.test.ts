import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ApprovalDto, RunDetailDto } from '@crw2/workflow/protocol';
import { ApprovalModal } from '../src/components/ApprovalModal';
import { GraphView, layoutGraph } from '../src/components/GraphView';
import { MermaidBlock } from '../src/components/MermaidBlock';
import { FindingsTab } from '../src/pages/run-detail/FindingsTab';
import { VersionsTab } from '../src/pages/run-detail/VersionsTab';
import { detailSummaryText, findingLocationPath } from '../src/pages/run-detail/types';

type Graph = RunDetailDto['graph'];

const graph = {
  nodes: [
    { id: 'encode', label: '编码', type: 'agent', role: 'encoder', status: 'completed', executions: 1, entry: true },
    { id: 'review', label: '审查', type: 'agent', role: 'reviewer', status: 'failed', executions: 2, entry: false },
  ],
  edges: [
    { from: 'encode', to: 'review', when: 'ok' },
    { from: 'review', to: 'encode', label: 'loop' },
  ],
  mermaid: 'flowchart TD',
} as unknown as Graph;

const deletionApproval = {
  id: 'ap-1',
  source: 'deletion',
  runId: 'r-20260101-abcd',
  nodeId: 'fix',
  kind: 'deletion',
  status: 'pending',
  payload: {},
  prompt: '是否删除 old.txt？',
  path: 'old.txt',
  sha256: 'sha256:abc',
  size: 12,
  reason: '冗余旧文件',
  createdAt: '2026-01-01T00:00:00.000Z',
} as unknown as ApprovalDto;

describe('run-detail helpers and tabs (SSR)', () => {
  it('extracts file paths from finding locations', () => {
    expect(findingLocationPath('src/a.ts:12')).toBe('src/a.ts');
    expect(findingLocationPath('src/a.ts:12-20')).toBe('src/a.ts');
    expect(findingLocationPath('  src/a.ts  ')).toBe('src/a.ts');
    expect(findingLocationPath('requirement:1')).toBe('requirement');
    expect(findingLocationPath('')).toBeNull();
    expect(findingLocationPath('   ')).toBeNull();
  });

  it('summarizes durable event payloads', () => {
    const event = {
      seq: 1,
      id: 'ev-1',
      ts: '2026-01-01T00:00:00.000Z',
      type: 'node.started',
      scope: { runId: 'r-1' },
      data: { nodeId: 'encode', status: 'running' },
    } as unknown as Parameters<typeof detailSummaryText>[0];
    expect(detailSummaryText(event)).toBe('nodeId=encode status=running');
  });

  it('renders graph nodes with status, selection and zoom controls', () => {
    const html = renderToStaticMarkup(
      createElement(GraphView, { graph, selectedNodeId: 'encode', onSelectNode: () => undefined }),
    );
    expect(html).toContain('data-testid="graph-node-encode"');
    expect(html).toContain('data-status="completed"');
    expect(html).toContain('data-testid="graph-node-review"');
    expect(html).toContain('data-status="failed"');
    expect(html).toContain('graph-node-selected');
    expect(html).toContain('role="group"');
    expect(html).toContain('role="button"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('data-testid="graph-zoom-in"');
    expect(html).toContain('data-testid="graph-zoom-reset"');
    expect(html).toContain('loop');
  });

  it('lays out loop workflows in execution order and separates parallel edges', () => {
    const loopGraph = {
      nodes: [
        { id: 'start', label: 'start', type: 'gate', status: 'completed', executions: 1, entry: true },
        { id: 'encode', label: 'encode', type: 'agent', role: 'encoder', status: 'completed', executions: 1, entry: false },
        { id: 'ingest', label: 'ingest', type: 'tool', status: 'idle', executions: 0, entry: false },
        { id: 'review', label: 'review', type: 'agent', role: 'reviewer', status: 'completed', executions: 2, entry: false },
        { id: 'gate', label: 'gate', type: 'gate', status: 'completed', executions: 2, entry: false },
        { id: 'fix', label: 'fix', type: 'agent', role: 'fixer', status: 'completed', executions: 1, entry: false },
      ],
      edges: [
        { from: 'start', to: 'encode', label: '需求输入' },
        { from: 'start', to: 'ingest', label: '既有代码输入' },
        { from: 'encode', to: 'review', label: '编码完成' },
        { from: 'ingest', to: 'review', label: '摄入完成' },
        { from: 'review', to: 'gate', label: '审查完成' },
        { from: 'gate', to: 'fix', label: '需要修复' },
        { from: 'gate', to: 'fix', label: '打磨轮' },
        { from: 'fix', to: 'review', label: '修复后复审' },
      ],
      mermaid: 'flowchart TD',
    } as unknown as Graph;
    const layout = layoutGraph(loopGraph.nodes, loopGraph.edges);
    const x = (id: string): number => layout.byId.get(id)!.x;
    const y = (id: string): number => layout.byId.get(id)!.y;
    expect(x('start')).toBeLessThan(x('encode'));
    expect(x('encode')).toBe(x('ingest'));
    expect(x('encode')).toBeLessThan(x('review'));
    expect(x('review')).toBeLessThan(x('gate'));
    expect(x('gate')).toBeLessThan(x('fix'));
    // Single-node ranks are vertically centered between the two start branches.
    expect(y('review')).toBeGreaterThan(y('encode'));
    expect(y('review')).toBeLessThan(y('ingest'));
    expect(y('review')).toBe(y('gate'));
    expect(y('review')).toBe(y('fix'));

    const html = renderToStaticMarkup(createElement(GraphView, { graph: loopGraph }));
    expect(html).toContain('graph-edge-back');
    expect(html).toContain('data-edge="gate-&gt;fix"');
    expect(html).toContain('需要修复');
    expect(html).toContain('打磨轮');
    const labelY = (label: string): string => {
      const match = new RegExp(`<text[^>]*y="([^"]+)"[^>]*>${label}</text>`).exec(html);
      const y = match?.[1];
      expect(y).toBeDefined();
      return y ?? '';
    };
    // Parallel gate→fix edges must get distinct curves/labels.
    expect(labelY('需要修复')).not.toBe(labelY('打磨轮'));
  });

  it('renders findings with locate action and fixes', () => {
    const html = renderToStaticMarkup(
      createElement(FindingsTab, {
        findings: [
          {
            id: 'f-1',
            severity: '严重',
            location: 'old.txt:1',
            issue: '应删除旧文件',
          },
        ] as unknown as Parameters<typeof FindingsTab>[0]['findings'],
        fixes: [{ finding_id: 'f-1', status: 'fixed', note: '删除' }] as unknown as Parameters<typeof FindingsTab>[0]['fixes'],
        fixesDeleted: ['old.txt'],
        severityFilter: '',
        onSeverityFilter: () => undefined,
        onLocateFinding: () => undefined,
      }),
    );
    expect(html).toContain('data-testid="findings-table"');
    expect(html).toContain('data-testid="finding-locate-btn"');
    expect(html).toContain('查看版本');
    expect(html).toContain('old.txt:1');
    expect(html).toContain('data-testid="fixes-table"');
  });

  it('renders version tabs with locate hint and version diff controls', () => {
    const versions = [
      {
        versionName: 'code_v1',
        versionNo: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        fingerprint: 'fp1',
        manifest: { files: [{ path: 'old.txt', bytes: 12, lines: 1 }], totalBytes: 12 },
      },
    ] as unknown as Parameters<typeof VersionsTab>[0]['versions'];
    const html = renderToStaticMarkup(
      createElement(VersionsTab, {
        versions,
        diffFrom: 'code_v1',
        diffTo: 'code_v1',
        diff: null,
        fileViewer: { versionName: 'code_v1', path: 'old.txt', content: 'legacy file' },
        locateHint: '已定位 finding 位置：code_v1 / old.txt',
        onDiffFromChange: () => undefined,
        onDiffToChange: () => undefined,
        onLoadDiff: () => undefined,
        onLoadFile: () => undefined,
      }),
    );
    expect(html).toContain('data-testid="version-locate-hint"');
    expect(html).toContain('data-testid="versions-list"');
    expect(html).toContain('data-testid="version-file-btn"');
    expect(html).toContain('data-testid="file-content"');
    expect(html).toContain('legacy file');
    expect(html).toContain('data-testid="diff-btn"');
  });
});

describe('approval modal and mermaid block (SSR)', () => {
  it('renders an accessible modal with deletion approval details', () => {
    const html = renderToStaticMarkup(
      createElement(ApprovalModal, {
        approvals: [deletionApproval],
        visible: true,
        onDecide: async () => undefined,
        onDismiss: () => undefined,
      }),
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="');
    expect(html).toContain('data-testid="approval-modal"');
    expect(html).toContain('data-testid="deletion-approval-details"');
    expect(html).toContain('old.txt');
    expect(html).toContain('sha256:abc');
    expect(html).toContain('data-testid="approve-btn"');
    expect(html).toContain('data-testid="deny-btn"');
    expect(html).toContain('data-autofocus');
  });

  it('renders nothing when hidden', () => {
    const html = renderToStaticMarkup(
      createElement(ApprovalModal, {
        approvals: [deletionApproval],
        visible: false,
        onDecide: async () => undefined,
        onDismiss: () => undefined,
      }),
    );
    expect(html).toBe('');
  });

  it('renders mermaid source with a copy control', () => {
    const html = renderToStaticMarkup(
      createElement(MermaidBlock, { mermaid: 'flowchart TD\n  A --> B', testId: 'workflow-mermaid' }),
    );
    expect(html).toContain('data-testid="copy-mermaid-btn-workflow-mermaid"');
    expect(html).toContain('data-testid="workflow-mermaid"');
    expect(html).toContain('flowchart TD');
  });
});
