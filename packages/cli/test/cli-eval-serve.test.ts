import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTemp, fakeCore, fence, invokeCli, makeWorkspace } from './helpers.js';

afterEach(() => {
  cleanupTemp();
});

describe('CLI eval command', () => {
  it('runs the repository eval cases (no network), renders JSON/Markdown and supports --fixture/-o', async () => {
    const ws = makeWorkspace();
    const json = await invokeCli(['eval', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(json.code).toBe(0);
    const report = JSON.parse(json.stdout) as {
      total: number;
      passed: number;
      failed: number;
      totals: { calls: number; cachedTokens?: number };
      cases: Array<{
        id: string;
        status: string;
        checks: Array<{ passed: boolean }>;
        trace: { modelCalls: number };
        usage: { calls: number };
      }>;
    };
    expect(report.total).toBe(7);
    expect(report.passed).toBe(7);
    expect(report.failed).toBe(0);
    expect(report.totals.calls).toBe(29);
    expect(report.totals.cachedTokens).toBe(62);
    expect(report.cases.map((item) => item.id)).toEqual([
      'chat-session-ask',
      'contract-retry',
      'existing-code-fix',
      'human-approval-approve',
      'human-approval-deny',
      'parallel-review',
      'review-fix-loop',
    ]);
    expect(report.cases.every((item) => item.status === 'pass')).toBe(true);
    expect(report.cases.every((item) => item.checks.every((check) => check.passed))).toBe(true);

    const markdown = await invokeCli(['eval'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(markdown.code).toBe(0);
    expect(markdown.stdout).toContain('# crw2 eval 报告');
    expect(markdown.stdout).toContain('7 / 7 通过');

    const single = await invokeCli(['eval', '--json', '--fixture', 'review-fix-loop'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(single.code).toBe(0);
    expect((JSON.parse(single.stdout) as { total: number }).total).toBe(1);

    const customSpecCase = await invokeCli(
      ['eval', '--json', '--fixture', 'human-approval-approve'],
      {
        appHome: ws.appHome,
        homeDir: ws.homeDir,
        cwd: ws.cwd,
      },
    );
    expect(customSpecCase.code).toBe(0);
    const customReport = JSON.parse(customSpecCase.stdout) as {
      total: number;
      passed: number;
      cases: Array<{ id: string; status: string }>;
    };
    expect(customReport).toMatchObject({ total: 1, passed: 1 });
    expect(customReport.cases[0]?.id).toBe('human-approval-approve');

    const outFile = path.join(ws.base, 'eval', 'report.json');
    const written = await invokeCli(['eval', '--json', '--fixture', 'contract-retry', '-o', outFile], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(written.code).toBe(0);
    expect(written.stdout).toBe('');
    expect(JSON.parse(fs.readFileSync(outFile, 'utf8'))).toMatchObject({ total: 1, passed: 1 });

    const missing = await invokeCli(['eval', '--fixture', 'nope'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('未找到评测用例');
  });

  it('rejects --fixture file paths outside cwd and the cases directory', async () => {
    const ws = makeWorkspace();
    const outside = path.join(ws.base, 'outside.json');
    fs.writeFileSync(outside, JSON.stringify({ id: 'outside' }), 'utf8');
    const result = await invokeCli(['eval', '--fixture', outside], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('必须位于当前目录或用例目录内');
  });

  it('exits 1 for failing assertions and 2 for invalid/duplicate cases', async () => {
    const ws = makeWorkspace();
    const casesDir = path.join(ws.base, 'cases');
    fs.mkdirSync(casesDir, { recursive: true });
    const failingCase = {
      id: 'failing-case',
      title: '故意失败',
      kind: 'workflow',
      workflow: 'single-review',
      input: { requirement: '审查' },
      model: { steps: [{ content: fence({ findings: [], summary: '干净' }) }] },
      expect: { status: 'failed', versions: ['code_v1'], usage: { calls: 99 } },
    };
    fs.writeFileSync(path.join(casesDir, 'failing.json'), JSON.stringify(failingCase), 'utf8');
    const failing = await invokeCli(['eval', '--json', '--cases-dir', casesDir], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(failing.code).toBe(1);
    const report = JSON.parse(failing.stdout) as {
      failed: number;
      cases: Array<{ status: string; checks: Array<{ passed: boolean; name: string }> }>;
    };
    expect(report.failed).toBe(1);
    expect(report.cases[0]?.status).toBe('fail');
    expect(report.cases[0]?.checks.some((check) => !check.passed)).toBe(true);

    const invalidDir = path.join(ws.base, 'invalid-cases');
    fs.mkdirSync(invalidDir, { recursive: true });
    fs.writeFileSync(path.join(invalidDir, 'bad.json'), JSON.stringify({ id: 'x' }), 'utf8');
    const invalid = await invokeCli(['eval', '--cases-dir', invalidDir], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toContain('校验失败');

    const dupDir = path.join(ws.base, 'dup-cases');
    fs.mkdirSync(dupDir, { recursive: true });
    fs.writeFileSync(path.join(dupDir, 'a.json'), JSON.stringify(failingCase), 'utf8');
    fs.writeFileSync(path.join(dupDir, 'b.json'), JSON.stringify(failingCase), 'utf8');
    const dup = await invokeCli(['eval', '--cases-dir', dupDir], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(dup.code).toBe(2);
    expect(dup.stderr).toContain('id 重复');
  });
});

describe('CLI serve command and global flags', () => {
  it('prints --version/--help and serves loopback HTTP on a random port', async () => {
    const ws = makeWorkspace();
    const version = await invokeCli(['--version'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(version.code).toBe(0);
    expect(version.stdout).toMatch(/^crw2 \d+\.\d+\.\d+/);
    const help = await invokeCli(['--help'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('crw2 <命令>');
    const badPort = await invokeCli(['serve', '--port', '70000'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(badPort.code).toBe(2);

    const controller = new AbortController();
    let healthBody: Record<string, unknown> | undefined;
    let startedUrl = '';
    const serve = await invokeCli(['serve', '--no-open'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, []).core,
      signal: controller.signal,
      onServerStarted: async (server) => {
        startedUrl = server.url;
        expect(server.url).toContain('http://127.0.0.1:');
        expect(server.url).toContain('/?token=');
        const res = await server.fetch(
          new Request(`http://127.0.0.1:${String(server.port)}/api/health`),
        );
        expect(res.status).toBe(200);
        healthBody = (await res.json()) as Record<string, unknown>;
        controller.abort();
      },
    });
    expect(serve.code).toBe(0);
    expect(serve.stdout).toContain(`crw2 服务已启动：${startedUrl}`);
    expect(healthBody).toMatchObject({ status: 'ok', name: 'code-review-workflow2' });
    expect(serve.state.openedUrls).toEqual([]);

    // Default command (no args) is serve.
    const controller2 = new AbortController();
    const defaultServe = await invokeCli([], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, []).core,
      signal: controller2.signal,
      onServerStarted: (server) => {
        controller2.abort();
        void server;
      },
    });
    expect(defaultServe.code).toBe(0);
    expect(defaultServe.stdout).toContain('crw2 服务已启动：');

    const unknown = await invokeCli(['no-such-command'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('未知命令');
  });
});
