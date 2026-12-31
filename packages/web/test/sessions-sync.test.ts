import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { SessionsPage } from '../src/pages/SessionsPage';
import { reconcileSelectedSession } from '../src/sessions-sync';
import { makeBootstrap, renderWithApp } from './ssr-helpers';

describe('session list bootstrap synchronization', () => {
  const sessions = [{ id: 's-20260101-aaaa' }, { id: 's-20260101-bbbb' }];

  it('keeps the selected session when it still exists', () => {
    expect(reconcileSelectedSession('s-20260101-bbbb', sessions)).toBe('s-20260101-bbbb');
  });

  it('selects the first session when the previous selection disappeared or was null', () => {
    expect(reconcileSelectedSession('s-20260101-cccc', sessions)).toBe('s-20260101-aaaa');
    expect(reconcileSelectedSession(null, sessions)).toBe('s-20260101-aaaa');
  });

  it('clears the selection when the refreshed list is empty', () => {
    expect(reconcileSelectedSession('s-20260101-aaaa', [])).toBeNull();
  });

  it('renders sessions supplied by bootstrap immediately (topbar refresh snapshot)', () => {
    const bootstrap = makeBootstrap({
      sessions: [
        {
          id: 's-20260101-aaaa',
          status: 'active',
          rounds: [],
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ] as unknown as ReturnType<typeof makeBootstrap>['sessions'],
    });
    const html = renderWithApp(createElement(SessionsPage), bootstrap);
    expect(html).toContain('data-testid="session-list"');
    expect(html).toContain('data-session-id="s-20260101-aaaa"');
    expect(html).not.toContain('data-testid="sessions-list-loading"');
  });
});
