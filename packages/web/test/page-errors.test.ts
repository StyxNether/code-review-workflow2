import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LoadStateNotice } from '../src/components/LoadState';
import { loadPhase } from '../src/load-state';
import {
  clearActionError,
  clearLoadError,
  createPageErrorState,
  hasLoadError,
  setActionError,
  setLoadError,
  visibleError,
} from '../src/page-errors';
import { MemoryPage } from '../src/pages/MemoryPage';
import { RunsPage } from '../src/pages/RunsPage';
import { SessionsPage } from '../src/pages/SessionsPage';
import { WorkflowsPage } from '../src/pages/WorkflowsPage';
import { RunDetailPage } from '../src/pages/run-detail/RunDetailPage';
import { makeBootstrap, renderWithApp } from './ssr-helpers';

describe('page load/action error separation', () => {
  it('clears the load error on a successful reload while keeping action errors', () => {
    let state = createPageErrorState();
    state = setLoadError(state, 'list', '列表加载失败（http_error）');
    expect(hasLoadError(state)).toBe(true);
    expect(visibleError(state, ['list'])).toBe('列表加载失败（http_error）');

    state = setActionError(state, '启动失败（validation_failed）');
    expect(visibleError(state, ['list'])).toBe('启动失败（validation_failed）');

    // A successful poll clears only the loader error; the action error stays.
    state = clearLoadError(state, 'list');
    expect(hasLoadError(state)).toBe(false);
    expect(visibleError(state, ['list'])).toBe('启动失败（validation_failed）');

    // Next action attempt clears the action error, revealing other loaders.
    state = setLoadError(state, 'detail', '详情加载失败（not_found）');
    state = clearActionError(state);
    expect(visibleError(state, ['list', 'detail'])).toBe('详情加载失败（not_found）');

    state = clearLoadError(state, 'detail');
    expect(visibleError(state, ['list', 'detail'])).toBeNull();
  });

  it('clearing one loader error leaves other loader errors intact', () => {
    let state = createPageErrorState();
    state = setLoadError(state, 'list', 'list failed');
    state = setLoadError(state, 'detail', 'detail failed');
    state = clearLoadError(state, 'list');
    expect(hasLoadError(state)).toBe(true);
    expect(visibleError(state, ['list', 'detail'])).toBe('detail failed');
    state = clearLoadError(state, 'detail');
    expect(hasLoadError(state)).toBe(false);
  });
});

describe('load phase and LoadStateNotice', () => {
  it('never reports ready before the first successful load', () => {
    expect(loadPhase({ loading: true, loaded: false, error: null })).toBe('loading');
    expect(loadPhase({ loading: false, loaded: false, error: 'boom' })).toBe('error');
    expect(loadPhase({ loading: true, loaded: false, error: 'boom' })).toBe('loading');
    expect(loadPhase({ loading: false, loaded: true, error: 'boom' })).toBe('ready');
    expect(loadPhase({ loading: true, loaded: true, error: null })).toBe('ready');
  });

  it('renders loading and error-with-retry states instead of empty content', () => {
    const loading = renderToStaticMarkup(
      createElement(LoadStateNotice, {
        phase: 'loading',
        loadingText: '正在加载…',
        onRetry: () => undefined,
        testId: 'demo',
      }),
    );
    expect(loading).toContain('data-testid="demo-loading"');
    expect(loading).toContain('正在加载…');

    const error = renderToStaticMarkup(
      createElement(LoadStateNotice, {
        phase: 'error',
        loadingText: '正在加载…',
        errorText: '加载失败（http_error）',
        onRetry: () => undefined,
        testId: 'demo',
      }),
    );
    expect(error).toContain('data-testid="demo-load-error"');
    expect(error).toContain('data-testid="demo-retry"');
    expect(error).toContain('重试');
    expect(error).toContain('加载失败（http_error）');

    expect(
      renderToStaticMarkup(
        createElement(LoadStateNotice, {
          phase: 'ready',
          loadingText: '正在加载…',
          onRetry: () => undefined,
          testId: 'demo',
        }),
      ),
    ).toBe('');
  });
});

describe('pages render loading placeholders instead of empty states (SSR)', () => {
  it('RunsPage', () => {
    const html = renderWithApp(createElement(RunsPage), makeBootstrap());
    expect(html).toContain('data-testid="runs-loading"');
    expect(html).not.toContain('暂无运行记录');
  });

  it('WorkflowsPage list and detail', () => {
    const html = renderWithApp(createElement(WorkflowsPage), makeBootstrap());
    expect(html).toContain('data-testid="workflow-list-loading"');
    expect(html).toContain('data-testid="workflow-detail-loading"');
    expect(html).not.toContain('暂无可用工作流');
    expect(html).not.toContain('选择工作流查看 Spec');
  });

  it('MemoryPage roles', () => {
    const html = renderWithApp(createElement(MemoryPage), makeBootstrap());
    expect(html).toContain('data-testid="memory-roles-loading"');
    expect(html).not.toContain('暂无角色记忆');
  });

  it('SessionsPage list', () => {
    const html = renderWithApp(createElement(SessionsPage), makeBootstrap());
    expect(html).toContain('data-testid="sessions-list-loading"');
    expect(html).not.toContain('data-testid="sessions-empty-state"');
  });

  it('RunDetailPage', () => {
    const html = renderWithApp(createElement(RunDetailPage, { runId: 'r-20260101-abcd' }));
    expect(html).toContain('data-testid="run-detail-loading"');
    expect(html).not.toContain('data-testid="run-action-error"');
  });
});
