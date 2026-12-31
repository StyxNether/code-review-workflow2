import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerContext } from '@crw2/server';
import { getBuiltinTemplate, type CoreRuntimePort } from '@crw2/workflow';
import { cleanupTemp, fakeCore, invokeCli, makeWorkspace } from './helpers.js';

afterEach(() => {
  cleanupTemp();
});

describe('CLI config command', () => {
  it('shows defaults, sets validated settings and enforces rounds bounds', async () => {
    const ws = makeWorkspace();
    const show = await invokeCli(['config'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(show.code).toBe(0);
    expect(show.stdout).toContain('rounds: 3/10（默认）');
    expect(show.stdout).toContain('permissionMode: ask');

    const setRounds = await invokeCli(['config', 'set', 'rounds', '2', '8'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(setRounds.code).toBe(0);
    expect(setRounds.stdout).toContain('rounds: 2/8（显式配置）');
    const stored = JSON.parse(
      fs.readFileSync(path.join(ws.appHome, 'settings.json'), 'utf8'),
    ) as { rounds: { default: number; limit: number } };
    expect(stored.rounds).toEqual({ default: 2, limit: 8 });

    const setFields = await invokeCli(
      [
        'config',
        'set',
        '--thinking',
        'high',
        '--permission-mode',
        'auto',
        '--disable-exec',
        'true',
        '--parallel-review',
        'true',
        '--severe-only',
        'false',
        '--model-ref',
        'Provider/model-x',
      ],
      { appHome: ws.appHome, homeDir: ws.homeDir, cwd: ws.cwd },
    );
    expect(setFields.code).toBe(0);
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(ws.appHome, 'settings.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(snapshot).toMatchObject({
      thinking: 'high',
      permissionMode: 'auto',
      disableExec: true,
      parallelReview: true,
      severeOnly: false,
      modelRef: 'Provider/model-x',
    });

    const dotDefault = await invokeCli(['config', 'set', 'rounds.default', '3'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(dotDefault.code).toBe(0);
    const afterDot = JSON.parse(
      fs.readFileSync(path.join(ws.appHome, 'settings.json'), 'utf8'),
    ) as { rounds: { default: number; limit: number } };
    expect(afterDot.rounds).toEqual({ default: 3, limit: 8 });

    const badOrder = await invokeCli(['config', 'set', 'rounds', '9', '8'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(badOrder.code).toBe(2);
    expect(badOrder.stderr).toContain('0 ≤ default ≤ limit ≤ 20');
    const tooLarge = await invokeCli(['config', 'set', '--rounds-default', '21'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(tooLarge.code).toBe(2);
    const badThinking = await invokeCli(['config', 'set', 'thinking', 'ultra'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(badThinking.code).toBe(2);
    expect(badThinking.stderr).toContain('可用挡位');
    const badPermission = await invokeCli(['config', 'set', 'permissionMode', 'root'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(badPermission.code).toBe(2);
    const unknownKey = await invokeCli(['config', 'set', 'nope', '1'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(unknownKey.code).toBe(2);
    // Failed updates never overwrite valid settings.
    const stillValid = JSON.parse(
      fs.readFileSync(path.join(ws.appHome, 'settings.json'), 'utf8'),
    ) as { rounds: { default: number; limit: number } };
    expect(stillValid.rounds).toEqual({ default: 3, limit: 8 });

    const zeroTwenty = await invokeCli(['config', 'set', 'rounds', '0', '20'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(zeroTwenty.code).toBe(0);
    const rounds0 = JSON.parse(
      fs.readFileSync(path.join(ws.appHome, 'settings.json'), 'utf8'),
    ) as { rounds: { default: number; limit: number } };
    expect(rounds0.rounds).toEqual({ default: 0, limit: 20 });
  });

  it('shows diagnostics JSON for invalid settings and exits 2 even with --json', async () => {
    const ws = makeWorkspace();
    fs.mkdirSync(ws.appHome, { recursive: true });
    fs.writeFileSync(
      path.join(ws.appHome, 'settings.json'),
      JSON.stringify({ rounds: { default: 9, limit: 2 } }),
      'utf8',
    );
    const showJson = await invokeCli(['config', 'show', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(showJson.code).toBe(2);
    const snapshot = JSON.parse(showJson.stdout) as { valid: boolean; errors: string[] };
    expect(snapshot.valid).toBe(false);
    expect(snapshot.errors.join(' ')).toContain('0 ≤ default ≤ limit ≤ 20');
  });

  it('runs config test against the shared core port and maps ok/failure/invalid settings', async () => {
    const ws = makeWorkspace();
    const okCore = fakeCore(ws.appHome, []).core;
    const ok = await invokeCli(['config', 'test'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: okCore,
    });
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain('配置自检正常');

    const failingCore: CoreRuntimePort = {
      ...okCore,
      llm: {
        ...okCore.llm,
        probe: async () => ({ ok: false, message: '连接失败：401' }),
      },
    };
    const fail = await invokeCli(['config', 'test', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: failingCore,
    });
    expect(fail.code).toBe(1);
    const parsed = JSON.parse(fail.stdout) as { ok: boolean; message: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.message).toContain('401');

    fs.mkdirSync(ws.appHome, { recursive: true });
    fs.writeFileSync(
      path.join(ws.appHome, 'settings.json'),
      JSON.stringify({ rounds: { default: 9, limit: 2 } }),
      'utf8',
    );
    const invalid = await invokeCli(['config', 'test'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: okCore,
    });
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toContain('settings.json 无效');
  });

  it('fails closed with exit 2 when probe returns an unrecognized shape', async () => {
    const ws = makeWorkspace();
    const okCore = fakeCore(ws.appHome, []).core;
    for (const payload of [undefined, {}, 'ok', null]) {
      const unknownCore: CoreRuntimePort = {
        ...okCore,
        llm: {
          ...okCore.llm,
          probe: async () => payload,
        },
      };
      const result = await invokeCli(['config', 'test', '--json'], {
        appHome: ws.appHome,
        homeDir: ws.homeDir,
        cwd: ws.cwd,
        core: unknownCore,
      });
      expect(result.code).toBe(2);
      const parsed = JSON.parse(result.stdout) as { ok: boolean; message: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.message).toContain('无法识别的自检结果');
    }

    const textCore: CoreRuntimePort = {
      ...okCore,
      llm: {
        ...okCore.llm,
        probe: async () => ({}),
      },
    };
    const text = await invokeCli(['config', 'test'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: textCore,
    });
    expect(text.code).toBe(2);
    expect(text.stderr).toContain('配置自检失败');
    expect(text.stderr).toContain('无法识别的自检结果');
  });

  it('documents the config show subcommand in top-level and config help', async () => {
    const ws = makeWorkspace();
    const top = await invokeCli(['--help'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(top.code).toBe(0);
    expect(top.stdout).toContain('config [show|test|set|import]');
    const configHelp = await invokeCli(['config', '--help'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(configHelp.code).toBe(0);
    expect(configHelp.stdout).toContain('show');
    expect(configHelp.stdout).toContain('显示当前设置快照');
    expect(configHelp.stdout).toContain('--memory-enabled');
    expect(configHelp.stdout).toContain('--compaction-threshold');
    expect(configHelp.stdout).toContain('--command-timeout-ms');
    const showHelp = await invokeCli(['config', 'show', '--help'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(showHelp.code).toBe(0);
    expect(showHelp.stdout).toContain('显示当前设置快照');
  });

  it('imports legacy ~/.crw models/settings idempotently with conflicts and without leaking secrets', async () => {
    const ws = makeWorkspace();
    const legacy = path.join(ws.base, 'legacy-crw');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(
      path.join(legacy, 'models.json'),
      JSON.stringify({
        default: 'Provider/model-x',
        providers: [
          {
            name: 'Provider',
            api_key: 'sk-legacy-secret-value',
            base_url: 'https://example.test',
            models: ['model-x'],
          },
        ],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(legacy, 'settings.json'),
      JSON.stringify({
        permissionMode: 'full',
        thinking: 'low',
        rounds: { default: 1, limit: 2 },
        unknownKey: 1,
      }),
      'utf8',
    );
    const first = await invokeCli(['config', 'import', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      legacyHome: legacy,
    });
    expect(first.code).toBe(0);
    expect(first.stdout).not.toContain('sk-legacy-secret-value');
    expect(first.stderr).not.toContain('sk-legacy-secret-value');
    const result = JSON.parse(first.stdout) as {
      sourceFound: boolean;
      models: { status: string };
      settings: { importedKeys: string[]; conflicts: string[] };
    };
    expect(result.sourceFound).toBe(true);
    expect(result.models.status).toBe('imported');
    expect(result.settings.importedKeys).toEqual(
      expect.arrayContaining(['permissionMode', 'thinking', 'rounds']),
    );
    expect(result.settings.conflicts.join(' ')).toContain('unknownKey');
    expect(fs.existsSync(path.join(ws.appHome, 'models.json'))).toBe(true);
    // Old runs/sessions are never imported or copied.
    expect(fs.existsSync(path.join(ws.appHome, 'runs'))).toBe(false);
    expect(fs.existsSync(path.join(ws.appHome, 'sessions'))).toBe(false);

    const second = await invokeCli(['config', 'import', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      legacyHome: legacy,
    });
    expect(second.code).toBe(0);
    const secondResult = JSON.parse(second.stdout) as {
      models: { status: string };
      settings: { importedKeys: string[] };
    };
    expect(secondResult.models.status).toBe('already_imported');
    expect(secondResult.settings.importedKeys).toEqual([]);

    fs.writeFileSync(
      path.join(legacy, 'settings.json'),
      JSON.stringify({ permissionMode: 'ask', rounds: { default: 9, limit: 2 } }),
      'utf8',
    );
    const conflict = await invokeCli(['config', 'import', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      legacyHome: legacy,
    });
    expect(conflict.code).toBe(0);
    const conflicts = JSON.parse(conflict.stdout) as {
      settings: { conflicts: string[]; importedKeys: string[] };
    };
    expect(conflicts.settings.conflicts.join(' ')).toContain('permissionMode');
    expect(conflicts.settings.conflicts.join(' ')).toContain('rounds');
    const target = JSON.parse(
      fs.readFileSync(path.join(ws.appHome, 'settings.json'), 'utf8'),
    ) as { permissionMode: string; rounds: { default: number; limit: number } };
    expect(target.permissionMode).toBe('full');
    expect(target.rounds).toEqual({ default: 1, limit: 2 });
  });
});

describe('CLI graph command', () => {
  it('exports mermaid for builtin/spec files to stdout or -o and rejects missing specs', async () => {
    const ws = makeWorkspace();
    const builtin = await invokeCli(['graph'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(builtin.code).toBe(0);
    expect(builtin.stdout).toContain('flowchart TD');
    expect(builtin.stdout).toContain('encode');

    const outFile = path.join(ws.base, 'graphs', 'flow.mmd');
    const toFile = await invokeCli(['graph', '--spec', 'single-review', '-o', outFile], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(toFile.code).toBe(0);
    expect(fs.readFileSync(outFile, 'utf8')).toContain('flowchart TD');
    expect(toFile.stdout).toContain('已写入');

    const specFile = path.join(ws.base, 'parallel.json');
    fs.writeFileSync(specFile, JSON.stringify(getBuiltinTemplate('parallel-review')), 'utf8');
    const fromFile = await invokeCli(['graph', '--spec', specFile], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(fromFile.code).toBe(0);
    expect(fromFile.stdout).toContain('review_correctness');

    const missing = await invokeCli(['graph', '--spec', 'no-such-workflow'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('工作流不存在');
  });

  it('resolves graph read-only without creating app home, migrating DB or reconciling runs', async () => {
    const ws = makeWorkspace();
    const fresh = await invokeCli(['graph'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(fresh.code).toBe(0);
    expect(fresh.stdout).toContain('flowchart TD');
    expect(fs.existsSync(ws.appHome)).toBe(false);

    // Seed an app home with an orphan worklog projection and an empty DB file:
    // a full server context would migrate the DB and quarantine/clean these.
    const runsDir = path.join(ws.appHome, 'runs');
    const orphanWorklog = path.join(
      runsDir,
      'r-20260101-abcd',
      'worklogs',
      'review@1',
      'review@1@1.jsonl',
    );
    fs.mkdirSync(path.dirname(orphanWorklog), { recursive: true });
    fs.writeFileSync(orphanWorklog, '{"recordId":"wl_1"}\n', 'utf8');
    const dbPath = path.join(ws.appHome, 'db.sqlite');
    fs.writeFileSync(dbPath, '', 'utf8');

    const seeded = await invokeCli(['graph', '--spec', 'single-review'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(seeded.code).toBe(0);
    expect(seeded.stdout).toContain('flowchart TD');
    expect(fs.readFileSync(orphanWorklog, 'utf8')).toBe('{"recordId":"wl_1"}\n');
    expect(fs.existsSync(path.join(runsDir, '.reconcile-quarantine'))).toBe(false);
    expect(fs.readFileSync(dbPath, 'utf8')).toBe('');
    expect(fs.existsSync(path.join(ws.appHome, 'workflow-author-state.json'))).toBe(false);
  });

  it('exports mermaid for custom workflow ids using the approved Spec revision', async () => {
    const ws = makeWorkspace();
    const workflowsDir = path.join(ws.appHome, 'workflows');
    fs.mkdirSync(workflowsDir, { recursive: true });
    const templateSpec = {
      specVersion: 1,
      id: 'patch-graph',
      name: '图修订模板',
      roles: [],
      state: { out: { reducer: { kind: 'replace' }, type: 'string', initial: '' } },
      nodes: [
        { id: 'oldnode', type: 'agent', role: 'reviewer', task: '执行', outputs: ['out'] },
      ],
      edges: [],
      entry: 'oldnode',
      limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 10_000 },
    };
    fs.writeFileSync(
      path.join(workflowsDir, 'patch-graph.json'),
      JSON.stringify(templateSpec, null, 2),
      'utf8',
    );
    const seed = await createServerContext({
      appHome: ws.appHome,
      logger: { info: () => undefined, error: () => undefined },
      interactionMode: 'interactive',
      core: fakeCore(ws.appHome, []).core,
    });
    try {
      seed.refreshWorkflows();
      const base = seed.specPatches.latestApproved('patch-graph');
      expect(base).toBeDefined();
      const proposed = await seed.specPatches.propose({
        workflowId: 'patch-graph',
        baseRevisionId: base!.id,
        patch: [
          { op: 'replace', path: '/nodes/0/id', value: 'newnode' },
          { op: 'replace', path: '/entry', value: 'newnode' },
        ],
        rationale: '图谱使用已批准修订',
      });
      expect(proposed.status).toBe('proposed');
      const decided = seed.specPatches.decide(proposed.revisionId, {
        decision: 'approve',
        actor: 'user',
      });
      expect(decided.status).toBe('approved');
    } finally {
      await seed.close();
    }

    const graph = await invokeCli(['graph', '--workflow', 'patch-graph'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(graph.code).toBe(0);
    expect(graph.stdout).toContain('newnode');
    expect(graph.stdout).not.toContain('oldnode');
  });
});
