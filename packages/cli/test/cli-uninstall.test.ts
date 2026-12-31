import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOsUserEnv } from '../src/io.js';
import { cleanupTemp, invokeCli, makeWorkspace } from './helpers.js';

afterEach(() => {
  cleanupTemp();
});

function makeUninstallFixture() {
  const ws = makeWorkspace();
  fs.mkdirSync(ws.appHome, { recursive: true });
  fs.writeFileSync(path.join(ws.appHome, 'settings.json'), '{}', 'utf8');
  fs.writeFileSync(path.join(ws.appHome, 'db.sqlite'), 'dummy', 'utf8');
  const workspaceDir = path.join(ws.base, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'keep.txt'), 'workspace', 'utf8');
  fs.writeFileSync(
    path.join(ws.appHome, 'workspaces.json'),
    JSON.stringify([{ id: 'ws_12345678', name: 'ws', path: workspaceDir, createdAt: '2026-01-01T00:00:00.000Z' }]),
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws.appHome, 'env-vars.json'),
    JSON.stringify({
      env_vars: [
        { name: 'CRW2_DEMO_KEY', set_at: '2026-01-01T00:00:00.000Z' },
        { name: 'OTHER_KEY', set_at: '2026-01-01T00:00:00.000Z' },
      ],
    }),
    'utf8',
  );
  const shimDir = path.join(ws.base, 'sk-should-not-print');
  fs.mkdirSync(shimDir, { recursive: true });
  const shimFile = path.join(shimDir, process.platform === 'win32' ? 'crw2.cmd' : 'crw2');
  fs.writeFileSync(
    shimFile,
    process.platform === 'win32' ? '@echo off\r\nnode crw2.js %*\r\n' : '#!/bin/sh\nnode crw2 "$@"\n',
    'utf8',
  );
  return { ...ws, workspaceDir, shimDir, shimFile };
}

describe('CLI uninstall command', () => {
  it('confirms every tier before deleting anything and cleans shims/PATH/env/data without touching workspace', async () => {
    const fx = makeUninstallFixture();
    const prompts: string[] = [];
    let prematureDeletion = false;
    const answers = ['y', 'y', 'y', 'y'];
    let answerIndex = 0;
    const result = await invokeCli(['uninstall'], {
      appHome: fx.appHome,
      homeDir: fx.homeDir,
      cwd: fx.cwd,
      envExtra: { PATH: fx.shimDir },
      io: {
        platform: process.platform,
        pathEntries: [fx.shimDir, '/keep-entry'],
        readLine: async (prompt: string) => {
          prompts.push(prompt);
          // Nothing may be deleted before all confirmations complete.
          if (!fs.existsSync(fx.shimFile) || !fs.existsSync(path.join(fx.appHome, 'settings.json'))) {
            prematureDeletion = true;
          }
          return answers[answerIndex++] ?? null;
        },
      },
    });
    expect(result.code).toBe(0);
    expect(prompts).toHaveLength(4);
    expect(prematureDeletion).toBe(false);
    expect(fs.existsSync(fx.shimFile)).toBe(false);
    expect(result.state.removedPathEntries).toEqual([fx.shimDir]);
    expect(result.state.removedEnvVars).toEqual(['CRW2_DEMO_KEY']);
    expect(fs.existsSync(fx.appHome)).toBe(false);
    // Workspace and unrelated PATH entries are untouched.
    expect(fs.existsSync(path.join(fx.workspaceDir, 'keep.txt'))).toBe(true);
    expect(result.stdout).toContain('未触碰：工作区/仓库目录、源码文件、未登记的环境变量');
    // The fixture shim path contains the fake key, so masking is actually exercised.
    expect(fx.shimDir).toContain('sk-should-not-print');
    expect(result.stdout).toContain('sk-***');
    expect(result.stdout).not.toContain('sk-should-not-print');
    expect(result.stderr).not.toContain('sk-should-not-print');
  });

  it('masks sk-* secrets in failure messages written to stdout/stderr', async () => {
    const fx = makeUninstallFixture();
    const result = await invokeCli(['uninstall'], {
      appHome: fx.appHome,
      homeDir: fx.homeDir,
      cwd: fx.cwd,
      envExtra: { PATH: fx.shimDir },
      io: {
        platform: process.platform,
        pathEntries: [fx.shimDir],
        readLineAnswers: ['y', 'y', 'y', 'y'],
        userEnv: {
          readPathEntries: () => [fx.shimDir],
          removePathEntries: () => undefined,
          removeEnvVar: () => {
            throw new Error('registry write failed for key sk-should-not-print');
          },
        },
      },
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('清除环境变量 CRW2_DEMO_KEY 失败');
    expect(result.stderr).toContain('sk-***');
    expect(result.stderr).not.toContain('sk-should-not-print');
  });

  it('cancels with zero deletion when all confirmations are declined and supports partial tiers', async () => {
    const fx = makeUninstallFixture();
    const cancelled = await invokeCli(['uninstall'], {
      appHome: fx.appHome,
      homeDir: fx.homeDir,
      cwd: fx.cwd,
      envExtra: { PATH: fx.shimDir },
      io: {
        platform: process.platform,
        pathEntries: [fx.shimDir],
        readLineAnswers: ['n', 'n', 'n', 'n'],
      },
    });
    expect(cancelled.code).toBe(0);
    expect(cancelled.stdout).toContain('已取消卸载，未删除任何内容');
    expect(fs.existsSync(fx.shimFile)).toBe(true);
    expect(fs.existsSync(fx.appHome)).toBe(true);
    expect(cancelled.state.removedEnvVars).toEqual([]);
    expect(cancelled.state.removedPathEntries).toEqual([]);

    const partial = await invokeCli(['uninstall'], {
      appHome: fx.appHome,
      homeDir: fx.homeDir,
      cwd: fx.cwd,
      envExtra: { PATH: fx.shimDir },
      io: {
        platform: process.platform,
        pathEntries: [fx.shimDir],
        readLineAnswers: ['n', 'n', 'n', 'y'],
      },
    });
    expect(partial.code).toBe(0);
    expect(fs.existsSync(fx.shimFile)).toBe(true);
    expect(fs.existsSync(fx.appHome)).toBe(false);
    expect(fs.existsSync(path.join(fx.workspaceDir, 'keep.txt'))).toBe(true);
  });

  it('returns exit 2 and preserves data when a cleanup tier fails', async () => {
    const fx = makeUninstallFixture();
    const result = await invokeCli(['uninstall'], {
      appHome: fx.appHome,
      homeDir: fx.homeDir,
      cwd: fx.cwd,
      envExtra: { PATH: fx.shimDir },
      io: {
        platform: process.platform,
        pathEntries: [fx.shimDir],
        readLineAnswers: ['n', 'n', 'y', 'y'],
        userEnv: {
          readPathEntries: () => [fx.shimDir],
          removePathEntries: () => undefined,
          removeEnvVar: () => {
            throw new Error('registry locked');
          },
        },
      },
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('清除环境变量 CRW2_DEMO_KEY 失败');
    expect(result.stderr).toContain('已保留数据目录');
    expect(fs.existsSync(fx.appHome)).toBe(true);
    expect(fs.existsSync(fx.shimFile)).toBe(true);
  });

  it('returns exit 2 and preserves data when an env var cannot be removed (false)', async () => {
    const fx = makeUninstallFixture();
    const result = await invokeCli(['uninstall'], {
      appHome: fx.appHome,
      homeDir: fx.homeDir,
      cwd: fx.cwd,
      envExtra: { PATH: fx.shimDir },
      io: {
        platform: process.platform,
        pathEntries: [fx.shimDir],
        readLineAnswers: ['n', 'n', 'y', 'y'],
        userEnv: {
          readPathEntries: () => [fx.shimDir],
          removePathEntries: () => undefined,
          removeEnvVar: () => false,
        },
      },
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('清除环境变量 CRW2_DEMO_KEY 失败');
    expect(result.stderr).toContain('已保留数据目录');
    expect(fs.existsSync(fx.appHome)).toBe(true);
  });

  it('refuses non-interactive execution and unsafe data directories before any deletion', async () => {
    const fx = makeUninstallFixture();
    const nonInteractive = await invokeCli(['uninstall'], {
      appHome: fx.appHome,
      homeDir: fx.homeDir,
      cwd: fx.cwd,
      io: { interactive: false },
    });
    expect(nonInteractive.code).toBe(2);
    expect(nonInteractive.stderr).toContain('非交互');
    expect(fs.existsSync(fx.appHome)).toBe(true);

    const root = path.parse(fx.cwd).root;
    const rootResult = await invokeCli(['uninstall'], {
      appHome: root,
      homeDir: fx.homeDir,
      cwd: fx.cwd,
    });
    expect(rootResult.code).toBe(2);
    expect(rootResult.stderr).toContain('文件系统根目录');

    const gitDir = path.join(fx.base, 'git-repo');
    fs.mkdirSync(path.join(gitDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'keep.txt'), 'x', 'utf8');
    const gitResult = await invokeCli(['uninstall'], {
      appHome: gitDir,
      homeDir: fx.homeDir,
      cwd: fx.cwd,
    });
    expect(gitResult.code).toBe(2);
    expect(gitResult.stderr).toContain('Git 仓库');
    expect(fs.existsSync(path.join(gitDir, 'keep.txt'))).toBe(true);

    const homeAsData = await invokeCli(['uninstall'], {
      appHome: fx.homeDir,
      homeDir: fx.homeDir,
      cwd: fx.cwd,
    });
    expect(homeAsData.code).toBe(2);
    expect(homeAsData.stderr).toContain('用户主目录');

    const ancestorCwd = await invokeCli(['uninstall'], {
      appHome: fx.base,
      homeDir: fx.homeDir,
      cwd: fx.cwd,
    });
    expect(ancestorCwd.code).toBe(2);
    expect(ancestorCwd.stderr).toContain('当前工作目录');
    expect(fs.existsSync(path.join(fx.cwd, '..'))).toBe(true);
  });

  it('fails closed when workspaces.json is corrupt', async () => {
    const ws = makeWorkspace();
    fs.mkdirSync(ws.appHome, { recursive: true });
    fs.writeFileSync(path.join(ws.appHome, 'keep.txt'), 'keep', 'utf8');
    fs.writeFileSync(path.join(ws.appHome, 'workspaces.json'), '{not json', 'utf8');
    const result = await invokeCli(['uninstall'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      io: { readLineAnswers: ['y', 'y', 'y', 'y'] },
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('workspaces.json');
    expect(fs.existsSync(path.join(ws.appHome, 'keep.txt'))).toBe(true);
  });

  it('refuses a data directory nested inside the current working directory', async () => {
    const ws = makeWorkspace();
    const appHome = path.join(ws.cwd, '.crw2');
    fs.mkdirSync(appHome, { recursive: true });
    fs.writeFileSync(path.join(appHome, 'keep.txt'), 'keep', 'utf8');
    const result = await invokeCli(['uninstall'], {
      appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      io: { readLineAnswers: ['y', 'y', 'y', 'y'] },
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('当前工作目录');
    expect(fs.existsSync(path.join(appHome, 'keep.txt'))).toBe(true);
  });

  it('does not treat an unrelated script named crw2 as a managed shim', async () => {
    const fx = makeUninstallFixture();
    const userBin = path.join(fx.base, 'user-bin');
    fs.mkdirSync(userBin, { recursive: true });
    const userScript = path.join(userBin, process.platform === 'win32' ? 'crw2.cmd' : 'crw2');
    fs.writeFileSync(
      userScript,
      process.platform === 'win32' ? '@echo off\r\necho user tool\r\n' : '#!/bin/sh\necho user tool\n',
      'utf8',
    );
    const result = await invokeCli(['uninstall'], {
      appHome: fx.appHome,
      homeDir: fx.homeDir,
      cwd: fx.cwd,
      envExtra: { PATH: userBin },
      io: {
        platform: process.platform,
        pathEntries: [userBin],
        readLineAnswers: ['y', 'y'],
      },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('未检测到');
    expect(fs.existsSync(userScript)).toBe(true);
    expect(result.state.removedPathEntries).toEqual([]);
  });

  it('removes every managed profile block atomically and preserves CRLF line endings', () => {
    const ws = makeWorkspace();
    const bashrc = path.join(ws.homeDir, '.bashrc');
    const original = [
      '# user setup',
      '# >>> crw2 managed env >>>',
      "export CRW2_A='one'",
      "export CRW2_B='two'",
      '# <<< crw2 managed env <<<',
      'middle line',
      '# >>> crw2 managed env >>>',
      "export CRW2_A='three'",
      '# <<< crw2 managed env <<<',
      'tail line',
      '',
    ].join('\r\n');
    fs.writeFileSync(bashrc, original, 'utf8');
    const zshrc = path.join(ws.homeDir, '.zshrc');
    const pathEntry = '/opt/crw2/bin';
    fs.writeFileSync(
      zshrc,
      [
        '# zsh',
        '# >>> crw2 managed path >>>',
        `export PATH='${pathEntry}:$PATH'`,
        "export PATH='/other/bin:$PATH'",
        '# <<< crw2 managed path <<<',
        'keep',
        '# >>> crw2 managed path >>>',
        `export PATH='${pathEntry}:$PATH'`,
        '# <<< crw2 managed path <<<',
        'end',
        '',
      ].join('\r\n'),
      'utf8',
    );
    const renameSpy = vi.spyOn(fs, 'renameSync');
    try {
      const userEnv = createOsUserEnv({}, ws.homeDir, 'linux');
      expect(userEnv.removeEnvVar('CRW2_A')).toBe(true);
      const afterBash = fs.readFileSync(bashrc, 'utf8');
      expect(afterBash).toContain("\r\n");
      expect(afterBash.replace(/\r\n/g, '')).not.toContain('\n');
      expect(afterBash).not.toContain('CRW2_A');
      expect(afterBash).toContain("export CRW2_B='two'");
      expect(afterBash).toContain('middle line');
      expect(afterBash).toContain('tail line');
      expect(afterBash.match(/crw2 managed env/g)).toHaveLength(2);

      expect(() => userEnv.removePathEntries([pathEntry])).not.toThrow();
      const afterZsh = fs.readFileSync(zshrc, 'utf8');
      expect(afterZsh).toContain("\r\n");
      expect(afterZsh.replace(/\r\n/g, '')).not.toContain('\n');
      expect(afterZsh).not.toContain(pathEntry);
      expect(afterZsh).toContain("export PATH='/other/bin:$PATH'");
      expect(afterZsh).toContain('keep');
      expect(afterZsh).toContain('end');
      expect(afterZsh.match(/crw2 managed path/g)).toHaveLength(2);
      expect(renameSpy).toHaveBeenCalled();
      expect(
        fs.readdirSync(ws.homeDir).filter((name) => name.includes('.crw2-tmp-')),
      ).toEqual([]);
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('refuses data directories overlapping any registered workspace in either direction', async () => {
    // Workspace nested inside data dir: deleting data dir would touch it.
    const wsNested = makeWorkspace();
    fs.mkdirSync(wsNested.appHome, { recursive: true });
    const nestedWorkspace = path.join(wsNested.appHome, 'nested-ws');
    fs.mkdirSync(nestedWorkspace, { recursive: true });
    fs.writeFileSync(
      path.join(wsNested.appHome, 'workspaces.json'),
      JSON.stringify([{ id: 'ws_12345678', name: 'n', path: nestedWorkspace, createdAt: '2026-01-01T00:00:00.000Z' }]),
      'utf8',
    );
    const nested = await invokeCli(['uninstall'], {
      appHome: wsNested.appHome,
      homeDir: wsNested.homeDir,
      cwd: wsNested.cwd,
    });
    expect(nested.code).toBe(2);
    expect(nested.stderr).toContain('工作区');
    expect(fs.existsSync(nestedWorkspace)).toBe(true);

    // Data dir nested inside a registered workspace.
    const wsInside = makeWorkspace();
    const workspaceDir = path.join(wsInside.base, 'proj');
    fs.mkdirSync(workspaceDir, { recursive: true });
    const dataInside = path.join(workspaceDir, '.crw2-data');
    fs.mkdirSync(dataInside, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'keep.txt'), 'x', 'utf8');
    fs.writeFileSync(
      path.join(dataInside, 'workspaces.json'),
      JSON.stringify([{ id: 'ws_12345678', name: 'p', path: workspaceDir, createdAt: '2026-01-01T00:00:00.000Z' }]),
      'utf8',
    );
    const inside = await invokeCli(['uninstall'], {
      appHome: dataInside,
      homeDir: wsInside.homeDir,
      cwd: wsInside.cwd,
    });
    expect(inside.code).toBe(2);
    expect(inside.stderr).toContain('工作区');
    expect(fs.existsSync(path.join(workspaceDir, 'keep.txt'))).toBe(true);
    expect(fs.existsSync(dataInside)).toBe(true);
  });
});
