import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupTemp,
  fakeCore,
  fence,
  invokeCli,
  makeTempDir,
  makeWorkspace,
} from './helpers.js';

afterEach(() => {
  cleanupTemp();
});

function canCreateDirSymlink(): boolean {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'target'));
    fs.symlinkSync(
      path.join(dir, 'target'),
      path.join(dir, 'link'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    return true;
  } catch {
    return false;
  }
}

const DIR_SYMLINK_AVAILABLE = canCreateDirSymlink();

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
    expect(report.total).toBe(8);
    expect(report.passed).toBe(8);
    expect(report.failed).toBe(0);
    expect(report.totals.calls).toBe(30);
    expect(report.totals.cachedTokens).toBe(66);
    expect(report.cases.map((item) => item.id)).toEqual([
      'chat-session-ask',
      'contract-retry',
      'custom-workflow-composition',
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
    expect(markdown.stdout).toContain('8 / 8 通过');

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

  it('rejects empty/false expectations and checks declared findings keys and negative contracts', async () => {
    const ws = makeWorkspace();

    const invalidDirs: Array<{ name: string; expect: unknown }> = [
      { name: 'empty-expect', expect: {} },
      {
        name: 'false-duplicate-switch',
        expect: {
          status: 'completed',
          trajectory: { noDuplicateConsecutiveModelCalls: false },
        },
      },
    ];
    for (const item of invalidDirs) {
      const dir = path.join(ws.base, item.name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'case.json'),
        JSON.stringify({
          id: item.name,
          title: '非法期望',
          kind: 'workflow',
          workflow: 'single-review',
          input: { requirement: '审查' },
          model: { steps: [{ content: fence({ findings: [], summary: '干净' }) }] },
          expect: item.expect,
        }),
        'utf8',
      );
      const invalid = await invokeCli(['eval', '--json', '--cases-dir', dir], {
        appHome: ws.appHome,
        homeDir: ws.homeDir,
        cwd: ws.cwd,
      });
      expect(invalid.code).toBe(2);
      expect(invalid.stderr).toContain('校验失败');
    }

    const failingDir = path.join(ws.base, 'failing-expectations');
    fs.mkdirSync(failingDir, { recursive: true });
    const nonBlockingFinding = {
      severity: '建议',
      location: 'src/a.ts:1',
      issue: '可以更清晰',
      suggestion: '补充注释',
      views: ['correctness'],
    };
    fs.writeFileSync(
      path.join(failingDir, 'parallel-nonempty.json'),
      JSON.stringify({
        id: 'parallel-nonempty',
        title: 'parallel-review 非空 findings 应使 findingsCount=0 失败',
        workflow: 'parallel-review',
        input: { requirement: '审查', maxIterations: 1, roundsMode: 'up-to' },
        files: { 'src/a.ts': 'export const a = 1;\n' },
        model: {
          steps: [
            {
              content: fence({
                findings: [nonBlockingFinding],
                summary: '正确性发现建议项',
              }),
            },
            {
              content: fence({
                findings: [nonBlockingFinding],
                summary: '安全性发现建议项',
              }),
            },
          ],
        },
        expect: { status: 'completed', findingsCount: 0 },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(failingDir, 'negative-contract.json'),
      JSON.stringify({
        id: 'negative-contract',
        title: 'reviewResult=false 必须产生负向检查',
        workflow: 'single-review',
        input: { requirement: '审查' },
        files: { 'src/a.ts': 'export const a = 1;\n' },
        model: {
          steps: [
            {
              content: fence({
                findings: [nonBlockingFinding],
                summary: '发现建议项',
              }),
            },
          ],
        },
        expect: { status: 'completed', contracts: { reviewResult: false } },
      }),
      'utf8',
    );
    const failed = await invokeCli(['eval', '--json', '--cases-dir', failingDir], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(failed.code).toBe(1);
    const report = JSON.parse(failed.stdout) as {
      failed: number;
      cases: Array<{
        id: string;
        status: string;
        checks: Array<{ name: string; passed: boolean; detail: string }>;
      }>;
    };
    expect(report.failed).toBe(2);
    const parallel = report.cases.find((item) => item.id === 'parallel-nonempty');
    expect(parallel?.status).toBe('fail');
    const findingsCheck = parallel?.checks.find((check) => check.name === 'findingsCount');
    expect(findingsCheck?.passed).toBe(false);
    expect(findingsCheck?.detail).toMatch(/实际 [12]/);
    const negative = report.cases.find((item) => item.id === 'negative-contract');
    expect(negative?.status).toBe('fail');
    const contractCheck = negative?.checks.find(
      (check) => check.name === 'contracts.reviewResult',
    );
    expect(contractCheck?.passed).toBe(false);
    expect(contractCheck?.detail).toContain('契约有效');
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

  it.skipIf(!DIR_SYMLINK_AVAILABLE)(
    'rejects --fixture and case spec paths that escape allowed roots via symlinks',
    async () => {
      const ws = makeWorkspace();
      const outsideCases = path.join(ws.base, 'outside-cases');
      fs.mkdirSync(outsideCases, { recursive: true });
      fs.writeFileSync(
        path.join(outsideCases, 'case.json'),
        JSON.stringify({ id: 'outside-case' }),
        'utf8',
      );
      const fixtureLink = path.join(ws.cwd, 'linked-cases');
      fs.symlinkSync(outsideCases, fixtureLink, process.platform === 'win32' ? 'junction' : 'dir');
      const fixtureResult = await invokeCli(
        ['eval', '--fixture', 'linked-cases/case.json'],
        { appHome: ws.appHome, homeDir: ws.homeDir, cwd: ws.cwd },
      );
      expect(fixtureResult.code).toBe(2);
      expect(fixtureResult.stderr).toContain('必须位于当前目录或用例目录内');

      const casesDir = path.join(ws.base, 'symlink-cases');
      fs.mkdirSync(casesDir, { recursive: true });
      const outsideSpecs = path.join(ws.base, 'outside-specs');
      fs.mkdirSync(outsideSpecs, { recursive: true });
      fs.writeFileSync(path.join(outsideSpecs, 'spec.json'), '{}', 'utf8');
      fs.symlinkSync(
        outsideSpecs,
        path.join(casesDir, 'linked-spec'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      fs.writeFileSync(
        path.join(casesDir, 'case.json'),
        JSON.stringify({
          id: 'symlink-spec',
          title: '符号链接逃逸',
          kind: 'workflow',
          spec: 'linked-spec/spec.json',
          input: {},
          model: { steps: [{ content: fence({ findings: [], summary: 'x' }) }] },
          expect: { status: 'completed' },
        }),
        'utf8',
      );
      const specResult = await invokeCli(['eval', '--json', '--cases-dir', casesDir], {
        appHome: ws.appHome,
        homeDir: ws.homeDir,
        cwd: ws.cwd,
      });
      expect(specResult.code).toBe(2);
      expect(specResult.stderr).toContain('Spec 文件路径');
    },
  );

  it('exits 2 when a case spec file is missing or invalid', async () => {
    const ws = makeWorkspace();
    const casesDir = path.join(ws.base, 'spec-cases');
    fs.mkdirSync(casesDir, { recursive: true });
    const writeCase = (spec: string): void => {
      fs.writeFileSync(
        path.join(casesDir, 'case.json'),
        JSON.stringify({
          id: 'spec-error',
          title: 'Spec 错误',
          kind: 'workflow',
          spec,
          input: {},
          model: { steps: [{ content: fence({ findings: [], summary: 'x' }) }] },
          expect: { status: 'completed' },
        }),
        'utf8',
      );
    };
    const specsDir = path.join(casesDir, 'specs');
    fs.mkdirSync(specsDir, { recursive: true });
    writeCase('./specs/missing-spec.json');
    const missing = await invokeCli(['eval', '--json', '--cases-dir', casesDir], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('Spec');

    fs.writeFileSync(path.join(specsDir, 'broken.json'), '{ not valid json', 'utf8');
    writeCase('./specs/broken.json');
    const invalid = await invokeCli(['eval', '--json', '--cases-dir', casesDir], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toContain('Spec 文件无效');

    const registryCases = path.join(ws.base, 'registry-cases');
    const registrySpecs = path.join(registryCases, 'specs');
    fs.mkdirSync(registrySpecs, { recursive: true });
    fs.writeFileSync(
      path.join(registrySpecs, 'good.json'),
      JSON.stringify({
        specVersion: 1,
        id: 'registry-good',
        name: 'registry good',
        roles: [],
        state: {
          result: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        },
        nodes: [{ id: 'start', type: 'gate', condition: 'always' }],
        edges: [],
        entry: 'start',
        limits: { maxNodeExecutions: 5, maxSteps: 10 },
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(registrySpecs, 'broken.json'), '{ not valid json', 'utf8');
    fs.writeFileSync(
      path.join(registryCases, 'case.json'),
      JSON.stringify({
        id: 'registry-error',
        title: '同目录工作流注册表错误',
        kind: 'workflow',
        spec: './specs/good.json',
        input: {},
        model: { steps: [{ content: fence({ findings: [], summary: 'x' }) }] },
        expect: { status: 'completed' },
      }),
      'utf8',
    );
    const registryError = await invokeCli(['eval', '--json', '--cases-dir', registryCases], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(registryError.code).toBe(2);
    expect(registryError.stderr).toContain('Spec 文件无效');
    expect(registryError.stderr).toContain('broken.json');
  });

  it('exposes cachedUnknownCases and fails exact cachedTokens assertions on partial sums', async () => {
    const ws = makeWorkspace();
    const casesDir = path.join(ws.base, 'cached-cases');
    fs.mkdirSync(casesDir, { recursive: true });
    fs.writeFileSync(
      path.join(casesDir, 'partial-cache.json'),
      JSON.stringify({
        id: 'partial-cache',
        title: '部分缓存元数据',
        kind: 'workflow',
        workflow: 'parallel-review',
        input: { requirement: '审查', maxIterations: 1, roundsMode: 'up-to' },
        files: { 'src/a.ts': 'export const a = 1;\n' },
        model: {
          steps: [
            {
              content: fence({ findings: [], summary: '正确性通过' }),
              usage: { inputTokens: 5, outputTokens: 1, cachedTokens: 2 },
            },
            {
              content: fence({ findings: [], summary: '安全性通过' }),
              usage: { inputTokens: 5, outputTokens: 1 },
            },
          ],
        },
        expect: { status: 'completed', usage: { calls: 2, cachedTokens: 2 } },
      }),
      'utf8',
    );
    const result = await invokeCli(['eval', '--json', '--cases-dir', casesDir], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout) as {
      totals: { cachedTokens?: number; cachedUnknownCases?: number };
      cases: Array<{
        status: string;
        checks: Array<{ name: string; passed: boolean; detail: string }>;
      }>;
    };
    expect(report.totals.cachedTokens).toBe(2);
    expect(report.totals.cachedUnknownCases).toBe(1);
    expect(report.cases[0]?.status).toBe('fail');
    const check = report.cases[0]?.checks.find((item) => item.name === 'usage.cachedTokens');
    expect(check?.passed).toBe(false);
    expect(check?.detail).toContain('缺少 cachedTokens 元数据');
    const callsCheck = report.cases[0]?.checks.find((item) => item.name === 'usage.calls');
    expect(callsCheck?.passed).toBe(true);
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
