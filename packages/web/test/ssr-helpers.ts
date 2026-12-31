import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BootstrapDto } from '@crw2/workflow/protocol';
import { AppContext, type AppContextValue } from '../src/App';

export function makeBootstrap(overrides: {
  settings?: Partial<BootstrapDto['config']['settings']>;
  workspaces?: BootstrapDto['workspaces'];
  sessions?: BootstrapDto['sessions'];
  workflows?: BootstrapDto['workflows'];
} = {}): BootstrapDto {
  const settings = {
    modelRef: 'DeepSeek/deepseek-flash',
    thinking: 'high',
    rounds: { default: 3, limit: 10 },
    permissionMode: 'ask',
    disableExec: false,
    parallelReview: false,
    severeOnly: false,
    contextTokenBudget: 8000,
    memory: { enabled: true },
    compaction: { threshold: 0.8 },
    command: { timeoutMs: 120_000 },
    ...overrides.settings,
  };
  return {
    app: {
      name: 'crw2',
      version: '0.1.0',
      coreAvailable: true,
      dataDirLabel: 'crw2-data',
    },
    config: {
      settings,
      roundsConfigured: false,
      exists: true,
      valid: true,
      errors: [],
      defaults: {
        rounds: { default: 3, limit: 10 },
        permissionMode: 'ask',
        permissionModes: ['ask', 'auto', 'full'],
        thinkingLevels: ['off', 'low', 'medium', 'high', 'max'],
        disableExec: false,
      },
    },
    workspaces: overrides.workspaces ?? [],
    sessions: overrides.sessions ?? [],
    workflows: overrides.workflows ?? [],
    approvals: { pending: 0 },
  } as BootstrapDto;
}

export function makeAppContextValue(
  bootstrap: BootstrapDto,
  overrides: Partial<AppContextValue> = {},
): AppContextValue {
  return {
    bootstrap,
    refreshBootstrap: async () => undefined,
    refreshApprovals: async () => undefined,
    navigate: () => undefined,
    pathname: '/',
    theme: 'system',
    changeTheme: () => undefined,
    ...overrides,
  };
}

export function renderWithApp(
  node: ReactNode,
  bootstrap: BootstrapDto = makeBootstrap(),
  overrides: Partial<AppContextValue> = {},
): string {
  return renderToStaticMarkup(
    createElement(AppContext.Provider, { value: makeAppContextValue(bootstrap, overrides) }, node),
  );
}
