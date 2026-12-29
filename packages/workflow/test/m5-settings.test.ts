import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SettingsStore,
  SettingsValidationError,
  appendRunEvent,
  closeAllSqliteOwners,
  parseLastEventId,
  getSqliteOwner,
  migrateSqliteSchema,
  subscribeRunEvents,
  validateThinkingSelector,
  type PersistedRunEvent,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
  }
});

function tempDir(prefix = 'crw2-m5-settings-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('M5 settings store: shared Web/CLI semantics', () => {
  it('validates thinking selectors against the shared table and budget form', () => {
    expect(validateThinkingSelector('high')).toBe('high');
    expect(validateThinkingSelector(' off ')).toBe('off');
    expect(validateThinkingSelector('budget:2048')).toBe('budget:2048');
    expect(() => validateThinkingSelector('ultra')).toThrow(/可用挡位/);
    expect(() => validateThinkingSelector('budget:0')).toThrow(/可用挡位/);
    expect(() => validateThinkingSelector('')).toThrow(SettingsValidationError);
  });

  it('reads defaults, applies validated partial updates, clears with null and refuses corrupt rounds', () => {
    const dir = tempDir();
    const store = new SettingsStore({ rootDir: dir });
    const initial = store.snapshot();
    expect(initial.exists).toBe(false);
    expect(initial.valid).toBe(true);
    expect(initial.settings.rounds).toEqual({ default: 3, limit: 10 });
    expect(initial.settings.permissionMode).toBe('ask');
    expect(initial.settings.disableExec).toBe(false);

    const updated = store.update({
      rounds: { default: 2, limit: 5 },
      permissionMode: 'auto',
      thinking: 'budget:1024',
      disableExec: true,
      modelRef: 'Provider/model-x',
    });
    expect(updated.valid).toBe(true);
    expect(updated.settings).toMatchObject({
      rounds: { default: 2, limit: 5 },
      permissionMode: 'auto',
      thinking: 'budget:1024',
      disableExec: true,
      modelRef: 'Provider/model-x',
    });
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(stored.rounds).toEqual({ default: 2, limit: 5 });
    expect(stored).not.toHaveProperty('memory');

    const cleared = store.update({ thinking: null, modelRef: null });
    expect(cleared.settings.thinking).toBeUndefined();
    expect(cleared.settings.modelRef).toBeUndefined();
    const storedAfter = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(storedAfter).not.toHaveProperty('thinking');

    expect(() => store.update({ rounds: { default: 6, limit: 5 } })).toThrow(/0 ≤ default ≤ limit ≤ 20/);
    expect(() => store.update({ rounds: { default: 1, limit: 21 } })).toThrow(/0 ≤ default ≤ limit ≤ 20/);
    expect(() => store.update({ rounds: { default: 1, limit: 2, extra: 1 } })).toThrow(/未知字段/);
    expect(() => store.update({ thinking: 'ultra' })).toThrow(/可用挡位/);
    expect(() => store.update({ unknownKey: true })).toThrow(SettingsValidationError);
    // Failed updates never overwrite the previous valid settings.
    expect(store.snapshot().settings.rounds).toEqual({ default: 2, limit: 5 });

    // Corrupt file is reported and refuses silent overwrite.
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ rounds: { default: 8, limit: 3 } }),
    );
    const corrupt = store.snapshot();
    expect(corrupt.valid).toBe(false);
    expect(corrupt.errors.join(' ')).toContain('0 ≤ default ≤ limit ≤ 20');
    expect(() => store.readStrict()).toThrow(SettingsValidationError);
    expect(() => store.update({ permissionMode: 'auto' })).toThrow(/拒绝静默覆盖/);
    const rawAfter = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) as {
      rounds: { default: number; limit: number };
    };
    expect(rawAfter.rounds).toEqual({ default: 8, limit: 3 });
  });

  it('keeps rounds absent until configured, trims thinking and clears with null', () => {
    const dir = tempDir();
    const store = new SettingsStore({ rootDir: dir });
    store.update({ permissionMode: 'auto', thinking: ' high ' });
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(stored).not.toHaveProperty('rounds');
    expect(stored.thinking).toBe('high');
    expect(store.snapshot().roundsConfigured).toBe(false);
    expect(store.snapshot().settings.rounds).toEqual({ default: 3, limit: 10 });

    store.update({ rounds: { default: 1, limit: 2 } });
    expect(store.snapshot().roundsConfigured).toBe(true);
    store.update({ rounds: null });
    expect(store.snapshot().roundsConfigured).toBe(false);
    const afterClear = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(afterClear).not.toHaveProperty('rounds');
  });

  it('refuses legacy import cleanly when the target settings file is invalid', () => {
    const root = tempDir();
    const legacy = tempDir('crw2-legacy-');
    fs.writeFileSync(
      path.join(root, 'settings.json'),
      JSON.stringify({ rounds: { default: 9, limit: 2 } }),
    );
    fs.writeFileSync(path.join(legacy, 'models.json'), JSON.stringify({ default: 'X/y' }));
    fs.writeFileSync(path.join(legacy, 'settings.json'), JSON.stringify({ permissionMode: 'auto' }));
    const store = new SettingsStore({ rootDir: root, legacyHome: legacy });
    const result = store.importLegacy();
    expect(result.settings.status).toBe('invalid');
    expect(result.settings.conflicts.join(' ')).toContain('目标 settings.json 无效');
    expect(result.models.conflicts.join(' ')).toContain('目标 settings.json 无效');
    expect(fs.existsSync(path.join(root, 'models.json'))).toBe(false);
    const raw = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')) as {
      rounds: { default: number; limit: number };
    };
    expect(raw.rounds).toEqual({ default: 9, limit: 2 });
  });

  it('rejects unsafe Last-Event-ID sequence numbers', () => {
    expect(() => parseLastEventId('99999999999999999999')).toThrow(/无效的 Last-Event-ID/);
    expect(() => parseLastEventId('r-20260406-0001:9007199254740993')).toThrow(
      /无效的 Last-Event-ID/,
    );
  });

  it('imports legacy models/settings idempotently, lists conflicts and never leaks secrets', () => {
    const root = tempDir();
    const legacy = tempDir('crw2-legacy-');
    const store = new SettingsStore({ rootDir: root, legacyHome: legacy });

    const empty = store.importLegacy();
    expect(empty.sourceFound).toBe(false);
    expect(empty.models.status).toBe('not_found');
    expect(empty.settings.status).toBe('not_found');

    fs.writeFileSync(
      path.join(legacy, 'models.json'),
      JSON.stringify({
        default: 'Provider/model-x',
        providers: [{ name: 'Provider', api_key: 'sk-legacy-secret-value', base_url: 'https://x.test' }],
      }),
    );
    fs.writeFileSync(
      path.join(legacy, 'settings.json'),
      JSON.stringify({ permissionMode: 'full', thinking: 'low', rounds: { default: 1, limit: 2 }, unknownKey: 1 }),
    );
    const first = store.importLegacy();
    expect(first.sourceFound).toBe(true);
    expect(first.models.status).toBe('imported');
    expect(first.settings.importedKeys).toEqual(expect.arrayContaining(['permissionMode', 'thinking', 'rounds']));
    expect(first.settings.conflicts.join(' ')).toContain('unknownKey');
    expect(JSON.stringify(first)).not.toContain('sk-legacy-secret-value');
    expect(store.snapshot().settings).toMatchObject({
      permissionMode: 'full',
      thinking: 'low',
      rounds: { default: 1, limit: 2 },
    });

    const second = store.importLegacy();
    expect(second.models.status).toBe('already_imported');
    expect(second.settings.importedKeys).toEqual([]);

    // Target wins on conflict; invalid legacy values are reported instead of imported.
    fs.writeFileSync(
      path.join(legacy, 'settings.json'),
      JSON.stringify({ permissionMode: 'ask', rounds: { default: 9, limit: 2 } }),
    );
    const conflict = store.importLegacy();
    expect(conflict.settings.conflicts.join(' ')).toContain('permissionMode');
    expect(conflict.settings.conflicts.join(' ')).toContain('rounds');
    expect(store.snapshot().settings.permissionMode).toBe('full');
    expect(store.snapshot().settings.rounds).toEqual({ default: 1, limit: 2 });

    fs.writeFileSync(path.join(legacy, 'models.json'), JSON.stringify({ default: 'Other/model' }));
    const modelConflict = store.importLegacy();
    expect(modelConflict.models.status).toBe('conflict');
    expect(modelConflict.models.conflicts.join(' ')).toContain('models.json');
  });

  it('validates legacy models, merges new providers and reports conflicts without leaking keys', () => {
    const root = tempDir();
    const legacy = tempDir('crw2-legacy-');
    const store = new SettingsStore({ rootDir: root, legacyHome: legacy });
    fs.writeFileSync(
      path.join(root, 'models.json'),
      JSON.stringify({
        default: 'A/a',
        providers: [
          { name: 'A', base_url: 'https://a.test', api_key: 'sk-target-secret', models: ['a'] },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(legacy, 'models.json'),
      JSON.stringify({
        default: 'B/b',
        providers: [
          { name: 'A', base_url: 'https://a.test', api_key: 'sk-legacy-secret', models: ['a'] },
          { name: 'B', base_url: 'https://b.test', api_key: 'sk-b-secret', models: ['b'] },
        ],
      }),
    );
    const imported = store.importLegacy();
    expect(imported.models.status).toBe('conflict');
    expect(imported.models.conflicts.join(' ')).toContain('default');
    expect(imported.models.conflicts.join(' ')).toContain('providers.A');
    expect(JSON.stringify(imported)).not.toContain('sk-');
    const merged = JSON.parse(fs.readFileSync(path.join(root, 'models.json'), 'utf8')) as {
      default: string;
      providers: Array<{ name: string; api_key?: string }>;
    };
    expect(merged.default).toBe('A/a');
    expect(merged.providers.map((provider) => provider.name)).toEqual(['A', 'B']);
    expect(merged.providers.find((provider) => provider.name === 'A')?.api_key).toBe(
      'sk-target-secret',
    );
    expect(merged.providers.find((provider) => provider.name === 'B')?.api_key).toBe(
      'sk-b-secret',
    );

    const again = store.importLegacy();
    expect(again.models.status).toBe('conflict');
    const afterAgain = JSON.parse(
      fs.readFileSync(path.join(root, 'models.json'), 'utf8'),
    ) as { providers: Array<{ name: string }> };
    expect(afterAgain.providers.map((provider) => provider.name)).toEqual(['A', 'B']);

    fs.writeFileSync(path.join(legacy, 'models.json'), JSON.stringify(merged));
    const identical = store.importLegacy();
    expect(identical.models.status).toBe('already_imported');
  });
});

describe('M5 run event subscription bridge', () => {
  it('notifies listeners in seq order after persistence and isolates listener failures', () => {
    const dir = tempDir();
    const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
    migrateSqliteSchema(owner);
    const runDir = path.join(dir, 'runs', 'r-20260406-0001');
    fs.mkdirSync(runDir, { recursive: true });
    const received: PersistedRunEvent[] = [];
    const unsubscribe = subscribeRunEvents((event) => {
      received.push(event);
    });
    const unsubscribeBroken = subscribeRunEvents(() => {
      throw new Error('broken listener');
    });
    const first = appendRunEvent(owner, {
      runDir,
      runId: 'r-20260406-0001',
      sessionId: 's-20260406-00ff',
      type: 'run.started',
      data: { specId: 'demo' },
    });
    const second = appendRunEvent(owner, {
      runDir,
      runId: 'r-20260406-0001',
      sessionId: 's-20260406-00ff',
      type: 'run.completed',
      data: { status: 'completed' },
    });
    expect(first.seq).toBe(0);
    expect(second.seq).toBe(1);
    expect(received).toHaveLength(2);
    expect(received.map((event) => event.seq)).toEqual([0, 1]);
    expect(received[0]).toMatchObject({
      runId: 'r-20260406-0001',
      sessionId: 's-20260406-00ff',
      type: 'run.started',
      data: { specId: 'demo' },
    });
    expect(received[1]!.type).toBe('run.completed');
    unsubscribe();
    unsubscribeBroken();
    appendRunEvent(owner, {
      runDir,
      runId: 'r-20260406-0001',
      type: 'error',
      data: { message: 'after unsubscribe' },
    });
    expect(received).toHaveLength(2);
  });
});
