import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ApprovalDto } from '@crw2/workflow/protocol';
import { ApprovalModal } from '../src/components/ApprovalModal';
import { MemoryFilters } from '../src/components/MemoryFilters';
import { RevisionActions } from '../src/components/RevisionActions';
import { Tabs } from '../src/components/Tabs';
import { FindingsTab } from '../src/pages/run-detail/FindingsTab';
import { RunsPage } from '../src/pages/RunsPage';
import { SettingsPage } from '../src/pages/SettingsPage';
import { makeBootstrap, renderWithApp } from './ssr-helpers';

const TABS = [
  { id: 'overview', label: '概览' },
  { id: 'timeline', label: '时间线' },
] as const;

describe('accessible tabs', () => {
  it('renders roving tabIndex and panels matching every aria-controls id', () => {
    const html = renderToStaticMarkup(
      createElement(Tabs<(typeof TABS)[number]['id']>, {
        items: TABS,
        active: 'overview',
        onChange: () => undefined,
        ariaLabel: '视图',
        tabIdPrefix: 'tab',
        panelIdPrefix: 'panel',
        testIdPrefix: 'tab',
        renderPanel: (id) =>
          id === 'overview' ? createElement('p', null, 'overview-body') : createElement('p', null, 'timeline-body'),
      }),
    );
    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-label="视图"');
    const overviewTag = /<button[^>]*data-testid="tab-overview"[^>]*>/.exec(html)?.[0] ?? '';
    const timelineTag = /<button[^>]*data-testid="tab-timeline"[^>]*>/.exec(html)?.[0] ?? '';
    expect(overviewTag).toContain('aria-selected="true"');
    expect(overviewTag).toContain('tabindex="0"');
    expect(overviewTag).toContain('aria-controls="panel-overview"');
    expect(timelineTag).toContain('aria-selected="false"');
    expect(timelineTag).toContain('tabindex="-1"');
    expect(timelineTag).toContain('aria-controls="panel-timeline"');

    // Both panels exist so aria-controls never points at a missing element.
    expect(html).toContain('id="panel-overview"');
    expect(html).toContain('id="panel-timeline"');
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain('aria-labelledby="tab-overview"');
    expect(html).toContain('aria-labelledby="tab-timeline"');
    expect(html).toContain('overview-body');
    expect(html).not.toContain('timeline-body');
    const timelinePanel = /<div[^>]*id="panel-timeline"[^>]*>/.exec(html)?.[0] ?? '';
    expect(timelinePanel).toContain('hidden=""');
  });

  it('renders approval modal tabs with a linked tabpanel', () => {
    const approvals = ['ap-1', 'ap-2'].map(
      (id, index) =>
        ({
          id,
          runId: `r-20260101-000${index}`,
          nodeId: 'fix',
          kind: 'human_approval',
          status: 'pending',
          payload: { index },
          createdAt: '2026-01-01T00:00:00.000Z',
        }) as unknown as ApprovalDto,
    );
    const html = renderToStaticMarkup(
      createElement(ApprovalModal, {
        approvals,
        visible: true,
        onDecide: async () => undefined,
        onDismiss: () => undefined,
      }),
    );
    expect(html).toContain('role="tablist"');
    const tabTags = [...html.matchAll(/<button[^>]*role="tab"[^>]*>/g)].map((match) => match[0]);
    expect(tabTags).toHaveLength(2);
    const panelTag = /<div[^>]*role="tabpanel"[^>]*>/.exec(html)?.[0] ?? '';
    const panelId = /id="([^"]+)"/.exec(panelTag)?.[1];
    expect(panelId).toBeDefined();
    expect(html).toContain(`id="${panelId}"`);
    const firstTabId = /id="([^"]+)"/.exec(tabTags[0]!)?.[1];
    expect(tabTags[0]).toContain('aria-selected="true"');
    expect(tabTags[0]).toContain('tabindex="0"');
    expect(tabTags[0]).toContain(`aria-controls="${panelId}"`);
    expect(tabTags[1]).toContain('aria-selected="false"');
    expect(tabTags[1]).toContain('tabindex="-1"');
    expect(tabTags[1]).toContain(`aria-controls="${panelId}"`);
    expect(panelTag).toContain(`aria-labelledby="${firstTabId}"`);
    expect(tabTags[0]).toContain('chip chip-active');
    expect(tabTags[0]).not.toContain('disabled');
  });
});

describe('placeholder inputs expose accessible names', () => {
  it('Runs search and status filter', () => {
    const html = renderWithApp(createElement(RunsPage), makeBootstrap());
    expect(html).toContain('aria-label="搜索运行记录"');
    expect(html).toContain('aria-label="按状态筛选运行记录"');
  });

  it('Memory filter bar', () => {
    const html = renderToStaticMarkup(
      createElement(MemoryFilters, {
        scopeFilter: 'project',
        scopeIdFilter: '',
        search: '',
        includeInactive: true,
        scopeFilterActive: false,
        onScopeFilterChange: () => undefined,
        onScopeIdFilterChange: () => undefined,
        onSearchChange: () => undefined,
        onIncludeInactiveChange: () => undefined,
        onApply: () => undefined,
      }),
    );
    expect(html).toContain('aria-label="按作用域筛选记忆"');
    expect(html).toContain('aria-label="projectId 过滤"');
    expect(html).toContain('aria-label="搜索记忆条目"');
  });

  it('Workflows decision reason and error state', () => {
    const html = renderToStaticMarkup(
      createElement(RevisionActions, {
        reason: '',
        reasonError: '决定理由不能超过 2000 字符',
        busy: false,
        disabled: false,
        onReasonChange: () => undefined,
        onApprove: () => undefined,
        onReject: () => undefined,
      }),
    );
    expect(html).toContain('aria-label="批准或拒绝理由（可选）"');
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('data-testid="patch-decision-reason-error"');
    expect(html).toContain('决定理由不能超过 2000 字符');
    expect(html).not.toContain('disabled=""');
  });

  it('Workflows decision buttons are disabled while busy', () => {
    const html = renderToStaticMarkup(
      createElement(RevisionActions, {
        reason: '',
        reasonError: null,
        busy: true,
        disabled: false,
        onReasonChange: () => undefined,
        onApprove: () => undefined,
        onReject: () => undefined,
      }),
    );
    expect(html).toContain('data-testid="approve-patch-btn"');
    expect(html).toMatch(/<button[^>]*data-testid="approve-patch-btn"[^>]*disabled=""/);
    expect(html).toMatch(/<button[^>]*data-testid="reject-patch-btn"[^>]*disabled=""/);
  });

  it('Settings workspace inputs', () => {
    const html = renderWithApp(createElement(SettingsPage), makeBootstrap());
    expect(html).toContain('aria-label="工作区路径"');
    expect(html).toContain('aria-label="工作区名称（可选）"');
  });

  it('Findings severity filter', () => {
    const html = renderToStaticMarkup(
      createElement(FindingsTab, {
        findings: [],
        fixes: [],
        fixesDeleted: [],
        severityFilter: '',
        onSeverityFilter: () => undefined,
        onLocateFinding: () => undefined,
      }),
    );
    expect(html).toContain('aria-label="按严重度筛选 findings"');
  });
});
