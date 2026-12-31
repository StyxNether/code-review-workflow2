import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ScriptedModelEntry } from '@crw2/workflow';
import { CLI_MAX_SEED_FILE_BYTES } from '../src/commands/shared.js';
import {
  cleanupTemp,
  fakeCore,
  fence,
  invokeCli,
  makeWorkspace,
} from './helpers.js';

afterEach(() => {
  cleanupTemp();
});

function askScript(reply: string): ScriptedModelEntry[] {
  return [{ content: fence({ intent: 'ask', reply }) }];
}

describe('CLI chat command', () => {
  it('runs a one-shot ask round and persists the session record', async () => {
    const ws = makeWorkspace();
    const result = await invokeCli(['chat', '你好'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, askScript('你好，请描述需求')).core,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('会话：s-');
    expect(result.stdout).toContain('回复：你好，请描述需求');
    expect(result.stdout).toContain('第 1 轮');
    const sessionId = /会话：(s-\d{8}-[a-f0-9]{4})/.exec(result.stdout)?.[1];
    expect(sessionId).toBeDefined();
    const sessions = await invokeCli(['sessions', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    const parsed = JSON.parse(sessions.stdout) as {
      sessions: Array<{ id: string; rounds: Array<{ reply: string; intent: string }> }>;
    };
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.sessions[0]?.id).toBe(sessionId);
    expect(parsed.sessions[0]?.rounds[0]).toMatchObject({ intent: 'ask', reply: '你好，请描述需求' });
  });

  it('resumes a session with --resume and rejects conflicting options', async () => {
    const ws = makeWorkspace();
    const first = await invokeCli(['chat', '第一轮'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, askScript('第一轮回复')).core,
    });
    expect(first.code).toBe(0);
    const sessionId = /会话：(s-\d{8}-[a-f0-9]{4})/.exec(first.stdout)![1]!;
    const second = await invokeCli(['chat', '--resume', sessionId, '第二轮'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, askScript('第二轮回复')).core,
    });
    expect(second.code).toBe(0);
    expect(second.stdout).toContain(`会话：${sessionId}`);
    expect(second.stdout).toContain('第 2 轮');
    expect(second.stdout).toContain('第二轮回复');

    const file = path.join(ws.cwd, 'a.js');
    fs.writeFileSync(file, 'const a = 1;\n', 'utf8');
    const conflict = await invokeCli(['chat', '-f', file, '--resume', sessionId, '消息'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(conflict.code).toBe(2);
    expect(conflict.stderr).toContain('互斥');
    const parallel = await invokeCli(['chat', '消息', '--parallel-review'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(parallel.code).toBe(2);
    expect(parallel.stderr).toContain('--parallel-review');
    const out = await invokeCli(['chat', '消息', '--out', 'x'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(out.code).toBe(2);
    expect(out.stderr).toContain('--out');
    const unknownThinking = await invokeCli(['chat', '消息', '--thinking', 'nope'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(unknownThinking.code).toBe(2);
  });

  it('starts a session from an existing file with -f and keeps the code as latest version', async () => {
    const ws = makeWorkspace();
    const file = path.join(ws.cwd, 'calc.js');
    fs.writeFileSync(file, 'function add(a, b) {\n  return a - b;\n}\n', 'utf8');
    const script: ScriptedModelEntry[] = [
      { content: fence({ intent: 'review', reply: '开始审查' }) },
      { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'calc.js' } }] },
      { content: fence({ findings: [], summary: '未发现问题' }) },
    ];
    const result = await invokeCli(['chat', '-f', 'calc.js', '审查这个文件'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, script).core,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('回复：开始审查');
    expect(result.stdout).toContain('最新版本：code_base');
    const sessionId = /会话：(s-\d{8}-[a-f0-9]{4})/.exec(result.stdout)![1]!;
    const sessions = await invokeCli(['sessions', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    const parsed = JSON.parse(sessions.stdout) as {
      sessions: Array<{
        id: string;
        latestVersion?: { versionName: string };
        rounds: Array<{ latestVersion?: string; intent: string }>;
      }>;
    };
    const session = parsed.sessions.find((item) => item.id === sessionId);
    expect(session?.rounds[0]?.intent).toBe('review');
    expect(session?.latestVersion?.versionName).toBe('code_base');
    const runsRoot = path.join(ws.appHome, 'runs');
    const runDirs = fs
      .readdirSync(runsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(runsRoot, entry.name));
    expect(
      runDirs.some((dir) => fs.existsSync(path.join(dir, 'workspace', 'code_base', 'calc.js'))),
    ).toBe(true);
  });

  it('applies --thinking to the chat core model and clamps message-extracted rounds to 10 with annotation', async () => {
    const ws = makeWorkspace();
    const base = fakeCore(ws.appHome, [
      { content: fence({ intent: 'ask', reply: '收到', round: 15 }) },
    ]);
    const captured: Array<Record<string, unknown>> = [];
    const core = {
      ...base.core,
      llm: {
        ...base.core.llm,
        createModel(input: Parameters<typeof base.core.llm.createModel>[0]) {
          captured.push({ ...input });
          return base.core.llm.createModel(input);
        },
      },
    };
    const result = await invokeCli(
      ['chat', '你好', '--thinking', 'high', '--provider', 'test-provider', '--model', 'test-model'],
      {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core,
    },
    );
    expect(result.code).toBe(0);
    expect(captured.some((input) => input.thinking === 'high')).toBe(true);
    expect(captured.some((input) => input.modelRef === 'test-provider/test-model')).toBe(true);
    const sessions = await invokeCli(['sessions', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    const parsed = JSON.parse(sessions.stdout) as {
      sessions: Array<{
        rounds: Array<{ maxIterations: number; clampedFrom?: number; roundsSource?: string }>;
      }>;
    };
    expect(parsed.sessions[0]?.rounds[0]).toMatchObject({
      maxIterations: 10,
      clampedFrom: 15,
      roundsSource: 'message',
    });
  });

  it('reads a non-interactive message from stdin and supports an interactive REPL loop', async () => {
    const ws = makeWorkspace();
    const stdinRun = await invokeCli(['chat'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, askScript('来自 stdin')).core,
      io: { stdinText: '标准输入消息', interactive: false },
    });
    expect(stdinRun.code).toBe(0);
    expect(stdinRun.stdout).toContain('来自 stdin');

    const repl = await invokeCli(['chat'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, [...askScript('第一句'), ...askScript('第二句')]).core,
      io: { interactive: true, readLineAnswers: ['你好', '继续', '/exit'] },
    });
    expect(repl.code).toBe(0);
    expect(repl.stdout).toContain('第一句');
    expect(repl.stdout).toContain('第二句');
    expect(repl.stdout).toContain('第 2 轮');
  });

  it('does not create a session when non-interactive chat has no message', async () => {
    const ws = makeWorkspace();
    const result = await invokeCli(['chat'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      io: { interactive: false, stdinText: '' },
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('chat 需要消息内容');
    expect(fs.existsSync(path.join(ws.appHome, 'sessions'))).toBe(false);
  });
});

describe('CLI review command', () => {
  it('runs inline JSON review, exits 1 only with --json + severe finding, and other modes exit 0', async () => {
    const ws = makeWorkspace();
    const file = path.join(ws.cwd, 'a.js');
    fs.writeFileSync(file, 'function add(a,b){return a-b;}\n', 'utf8');
    const clean = await invokeCli(['review', 'a.js', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, [
        { content: fence({ findings: [], summary: '未发现问题' }) },
      ]).core,
    });
    expect(clean.code).toBe(0);
    const cleanReport = JSON.parse(clean.stdout) as {
      mode: string;
      status: string;
      severeCount: number;
      findings: unknown[];
      runs: Array<{ runId: string }>;
    };
    expect(cleanReport.mode).toBe('inline');
    expect(cleanReport.status).toBe('completed');
    expect(cleanReport.severeCount).toBe(0);
    expect(cleanReport.findings).toEqual([]);
    expect(cleanReport.runs[0]?.runId).toMatch(/^r-\d{8}-[a-f0-9]{4}$/);

    const severeScript: ScriptedModelEntry[] = [
      {
        content: fence({
          findings: [
            {
              severity: '严重',
              location: 'a.js:1',
              issue: '返回减法',
              suggestion: 'return a + b',
            },
          ],
          summary: '发现严重问题',
        }),
      },
    ];
    const severeJson = await invokeCli(['review', 'a.js', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, severeScript).core,
    });
    expect(severeJson.code).toBe(1);
    const parsedSevere = JSON.parse(severeJson.stdout) as {
      severeCount: number;
      findings: Array<{ severity: string; location: string }>;
    };
    expect(parsedSevere.severeCount).toBe(1);
    expect(parsedSevere.findings[0]?.location).toBe('a.js:1');

    const severeMarkdown = await invokeCli(['review', 'a.js'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, severeScript).core,
    });
    expect(severeMarkdown.code).toBe(0);
    expect(severeMarkdown.stdout).toContain('# 代码审查报告');
    expect(severeMarkdown.stdout).toContain('严重');
    expect(severeMarkdown.stdout).toContain('return a + b');
  });

  it('writes -o output files, supports stdin and --no-exec', async () => {
    const ws = makeWorkspace();
    const file = path.join(ws.cwd, 'a.js');
    fs.writeFileSync(file, 'const a = 1;\n', 'utf8');
    const outMd = path.join(ws.base, 'reports', 'review.md');
    const md = await invokeCli(['review', 'a.js', '-o', outMd], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, [
        { content: fence({ findings: [], summary: '干净' }) },
      ]).core,
    });
    expect(md.code).toBe(0);
    expect(fs.readFileSync(outMd, 'utf8')).toContain('代码审查报告');
    expect(md.stdout).toContain('审查报告已写入');

    const outJson = path.join(ws.base, 'reports', 'review.json');
    const json = await invokeCli(['review', '-', '--json', '-o', outJson, '--no-exec'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      io: { stdinText: 'print(1)\n' },
      core: fakeCore(ws.appHome, [
        { content: fence({ findings: [], summary: 'stdin 干净' }) },
      ]).core,
    });
    expect(json.code).toBe(0);
    expect(json.stdout).toBe('');
    const parsed = JSON.parse(fs.readFileSync(outJson, 'utf8')) as {
      mode: string;
      runs: Array<{ runId: string }>;
    };
    expect(parsed.mode).toBe('stdin');
    const runId = parsed.runs[0]!.runId;
    const record = JSON.parse(
      fs.readFileSync(path.join(ws.appHome, 'runs', runId, 'run.json'), 'utf8'),
    ) as { disableExec?: boolean; specId: string };
    expect(record.disableExec).toBe(true);
    expect(record.specId).toBe('single-review');
  });

  it('supports --per-file isolation and project-mode directory review with code_base seeding', async () => {
    const ws = makeWorkspace();
    const dir = path.join(ws.cwd, 'project');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'b.js'), 'export const b = 2;\n', 'utf8');

    const perFile = await invokeCli(['review', 'project', '--per-file', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, [
        {
          content: fence({
            findings: [
              { severity: '严重', location: 'src/a.js:1', issue: '问题A', suggestion: '修复A' },
            ],
            summary: 'A 有问题',
          }),
        },
        { content: fence({ findings: [], summary: 'B 干净' }) },
      ]).core,
    });
    expect(perFile.code).toBe(1);
    const perFileReport = JSON.parse(perFile.stdout) as {
      mode: string;
      runs: Array<{ file?: string; severeCount: number }>;
      severeCount: number;
    };
    expect(perFileReport.mode).toBe('per-file');
    expect(perFileReport.runs).toHaveLength(2);
    expect(perFileReport.severeCount).toBe(1);
    expect(perFileReport.runs.map((run) => run.file)).toEqual(['src/a.js', 'src/b.js']);

    const project = await invokeCli(['review', 'project', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, [
        { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/a.js' } }] },
        { content: fence({ findings: [], summary: '整项目通过' }) },
      ]).core,
    });
    expect(project.code).toBe(0);
    const projectReport = JSON.parse(project.stdout) as {
      mode: string;
      runs: Array<{ runId: string }>;
    };
    expect(projectReport.mode).toBe('project');
    expect(projectReport.runs).toHaveLength(1);
    const runId = projectReport.runs[0]!.runId;
    expect(
      fs.existsSync(path.join(ws.appHome, 'runs', runId, 'workspace', 'code_base', 'src', 'a.js')),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(ws.appHome, 'runs', runId, 'workspace', 'code_base', 'src', 'b.js')),
    ).toBe(true);
  });

  it('reviews more than 20 files in --per-file mode without the batch seed limit', async () => {
    const ws = makeWorkspace();
    const dir = path.join(ws.cwd, 'many');
    fs.mkdirSync(dir, { recursive: true });
    for (let index = 1; index <= 21; index += 1) {
      fs.writeFileSync(
        path.join(dir, `f${String(index).padStart(2, '0')}.js`),
        `export const value${String(index)} = ${String(index)};\n`,
        'utf8',
      );
    }
    const script: ScriptedModelEntry[] = Array.from({ length: 21 }, () => ({
      content: fence({ findings: [], summary: '干净' }),
    }));
    const result = await invokeCli(['review', 'many', '--per-file', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, script).core,
    });
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout) as {
      mode: string;
      runs: Array<{ file?: string; status: string }>;
    };
    expect(report.mode).toBe('per-file');
    expect(report.runs).toHaveLength(21);
    expect(report.runs.every((run) => run.status === 'completed')).toBe(true);
  });

  it('rejects invalid inputs and flags with exit code 2', async () => {
    const ws = makeWorkspace();
    const file = path.join(ws.cwd, 'a.js');
    fs.writeFileSync(file, 'const a = 1;\n', 'utf8');
    const missing = await invokeCli(['review', 'does-not-exist.js'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(missing.code).toBe(2);
    const mixed = await invokeCli(['review', '-', 'a.js'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(mixed.code).toBe(2);
    const perFileStdin = await invokeCli(['review', '-', '--per-file'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(perFileStdin.code).toBe(2);
    const badThinking = await invokeCli(['review', 'a.js', '--thinking', 'bogus'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
    });
    expect(badThinking.code).toBe(2);
  });

  it('rejects oversized stdin before running', async () => {
    const ws = makeWorkspace();
    const huge = 'x'.repeat(CLI_MAX_SEED_FILE_BYTES + 1);
    const result = await invokeCli(['review', '-'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      io: { stdinText: huge },
      core: fakeCore(ws.appHome, []).core,
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('标准输入过大');
    expect(fs.existsSync(path.join(ws.appHome, 'runs'))).toBe(false);
  });

  it('records the real runId when a run fails after startRun succeeds', async () => {
    const ws = makeWorkspace();
    // Invalid UTF-8 passes CLI seed collection but fails workflow seed
    // validation, rejecting the run promise after startRun returned its id.
    const bad = path.join(ws.cwd, 'bad-utf8.txt');
    fs.writeFileSync(bad, Buffer.from([0xff, 0xfe, 0xfd]));
    const result = await invokeCli(['review', 'bad-utf8.txt', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, []).core,
    });
    expect(result.code).toBe(2);
    const report = JSON.parse(result.stdout) as {
      status: string;
      runs: Array<{ runId: string; status: string; error?: string }>;
    };
    expect(report.status).toBe('failed');
    expect(report.runs[0]?.runId).toMatch(/^r-\d{8}-[a-f0-9]{4}$/);
    expect(report.runs[0]?.runId).not.toBe('(failed)');
    expect(report.runs[0]?.error).toBeDefined();
    expect(result.stderr).toContain('错误：');
  });

  it('sanitizes report text once without leaking secrets', async () => {
    const ws = makeWorkspace();
    const file = path.join(ws.cwd, 'a.js');
    fs.writeFileSync(file, 'const a = 1;\n', 'utf8');
    const result = await invokeCli(['review', 'a.js', '--json'], {
      appHome: ws.appHome,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      core: fakeCore(ws.appHome, [
        {
          content: fence({
            findings: [],
            summary: '摘要包含 sk-review-secret-12345 标记',
          }),
        },
      ]).core,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('sk-***');
    expect(result.stdout).not.toContain('sk-review-secret-12345');
    expect(result.stderr).not.toContain('sk-review-secret-12345');
  });
});
