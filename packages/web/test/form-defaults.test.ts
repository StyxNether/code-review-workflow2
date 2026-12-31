import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import {
  buildRunCreateBody,
  buildSessionCreateBody,
  defaultsFromSettings,
  sessionDefaultsFromSettings,
} from '../src/form-defaults';
import { RunsPage } from '../src/pages/RunsPage';
import { SessionsPage } from '../src/pages/SessionsPage';
import { makeBootstrap, renderWithApp } from './ssr-helpers';

function inputTag(html: string, testId: string): string {
  const match = new RegExp(`<input[^>]*data-testid="${testId}"[^>]*>`).exec(html);
  return match?.[0] ?? '';
}

describe('run/session form defaults from saved settings', () => {
  it('reads severeOnly/parallelReview/disableExec defaults', () => {
    const settings = {
      modelRef: undefined,
      thinking: undefined,
      rounds: { default: 3, limit: 10 },
      permissionMode: 'ask' as const,
      disableExec: true,
      parallelReview: true,
      severeOnly: true,
      memory: { enabled: true },
      compaction: { threshold: 0.8 },
      command: { timeoutMs: 120_000 },
    };
    expect(defaultsFromSettings(settings)).toEqual({
      severeOnly: true,
      parallelReview: true,
      disableExec: true,
    });
    expect(sessionDefaultsFromSettings(settings)).toEqual({
      severeOnly: true,
      disableExec: true,
    });
  });

  it('omits untouched setting-backed flags so server settings remain authoritative', () => {
    const built = buildRunCreateBody({
      workflowId: 'review-fix-loop',
      requirement: '',
      maxIterationsRaw: '',
      roundsMode: 'up-to',
      severeOnly: false,
      parallelReview: false,
      disableExec: false,
      touched: {},
      modelRef: '',
    });
    expect(built).toEqual({
      ok: true,
      body: { workflowId: 'review-fix-loop', roundsMode: 'up-to' },
    });
    if (built.ok) {
      expect('severeOnly' in built.body).toBe(false);
      expect('disableExec' in built.body).toBe(false);
      expect('maxIterations' in built.body).toBe(false);
    }
  });

  it('sends explicitly touched flags (including explicit false) and maps parallel review', () => {
    const built = buildRunCreateBody({
      workflowId: 'review-fix-loop',
      requirement: '  实现 add  ',
      maxIterationsRaw: ' 5 ',
      roundsMode: 'exact',
      severeOnly: false,
      parallelReview: true,
      disableExec: true,
      touched: { severeOnly: true, disableExec: true },
      modelRef: ' Provider/model ',
    });
    expect(built).toEqual({
      ok: true,
      body: {
        workflowId: 'parallel-review',
        roundsMode: 'exact',
        severeOnly: false,
        disableExec: true,
        requirement: '实现 add',
        maxIterations: 5,
        modelRef: 'Provider/model',
      },
    });
  });

  it('rejects invalid run maxIterations and keeps empty as server default', () => {
    const base = {
      workflowId: 'review-fix-loop',
      requirement: '',
      roundsMode: 'up-to',
      severeOnly: false,
      parallelReview: false,
      disableExec: false,
      touched: {},
      modelRef: '',
    };
    expect(buildRunCreateBody({ ...base, maxIterationsRaw: '11' })).toEqual({
      ok: false,
      message: '最大轮次必须是 0–10 的整数',
    });
    expect(buildRunCreateBody({ ...base, maxIterationsRaw: '-1' }).ok).toBe(false);
    expect(buildRunCreateBody({ ...base, maxIterationsRaw: 'abc' }).ok).toBe(false);
    const zero = buildRunCreateBody({ ...base, maxIterationsRaw: '0' });
    expect(zero.ok && zero.body.maxIterations).toBe(0);
  });

  it('builds session payload with untouched flags omitted and 0–20 maxIterations validation', () => {
    const base = {
      workspaceId: '',
      maxIterationsRaw: '',
      roundsMode: 'up-to',
      severeOnly: false,
      disableExec: false,
      touched: {},
      modelRef: '',
    };
    expect(buildSessionCreateBody(base)).toEqual({
      ok: true,
      body: { roundsMode: 'up-to' },
    });
    const touched = buildSessionCreateBody({
      ...base,
      workspaceId: 'ws_12345678',
      maxIterationsRaw: '20',
      severeOnly: true,
      disableExec: false,
      touched: { severeOnly: true, disableExec: true },
      modelRef: 'Provider/model',
    });
    expect(touched).toEqual({
      ok: true,
      body: {
        roundsMode: 'up-to',
        severeOnly: true,
        disableExec: false,
        workspaceId: 'ws_12345678',
        maxIterations: 20,
        modelRef: 'Provider/model',
      },
    });
    expect(buildSessionCreateBody({ ...base, maxIterationsRaw: '21' })).toEqual({
      ok: false,
      message: '初始轮次必须是 0–20 的整数',
    });
    const zero = buildSessionCreateBody({ ...base, maxIterationsRaw: '0' });
    expect(zero.ok && zero.body.maxIterations).toBe(0);
  });
});

describe('forms initialize from bootstrap settings (SSR)', () => {
  it('checks severeOnly/parallelReview/disableExec from saved settings on RunsPage', () => {
    const bootstrap = makeBootstrap({
      settings: { severeOnly: true, parallelReview: true, disableExec: true },
    });
    const html = renderWithApp(createElement(RunsPage), bootstrap);
    expect(inputTag(html, 'run-severe-only')).toContain('checked=""');
    expect(inputTag(html, 'run-disable-exec')).toContain('checked=""');
  });

  it('checks severeOnly/disableExec from saved settings on SessionsPage', () => {
    const bootstrap = makeBootstrap({
      settings: { severeOnly: true, disableExec: true },
    });
    const html = renderWithApp(createElement(SessionsPage), bootstrap);
    expect(inputTag(html, 'session-severe-only')).toContain('checked=""');
    expect(inputTag(html, 'session-disable-exec')).toContain('checked=""');
  });

  it('leaves flags unchecked when settings are false', () => {
    const html = renderWithApp(createElement(RunsPage), makeBootstrap());
    expect(inputTag(html, 'run-severe-only')).not.toContain('checked=""');
    expect(inputTag(html, 'run-disable-exec')).not.toContain('checked=""');
  });
});
