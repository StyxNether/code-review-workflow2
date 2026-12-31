import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import {
  RoleMemoryService,
  ScriptedChatModel,
  closeAllSqliteOwners,
  createFakeCoreRuntime,
  getSqliteOwner,
  migrateSqliteSchema,
} from '@crw2/workflow';
import { startServer, type RunningServer } from '../src/index.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '../../..');
const webDistDir = path.join(repoRoot, 'packages/web/dist');

function fence(value: unknown): string {
  return `完成。\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;
}

const APPROVAL_SPEC = {
  specVersion: 1,
  id: 'approval-demo',
  name: '人工审批演示',
  roles: [],
  state: {
    result: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
  },
  nodes: [
    {
      id: 'approve',
      type: 'human_approval',
      prompt: '是否继续？',
      onDeny: 'denied_path',
      config: { approvalKind: 'manual', autoPolicy: 'never' },
    },
    { id: 'approved_path', type: 'agent', role: 'reviewer', task: 'approved branch', outputs: ['result'] },
    { id: 'denied_path', type: 'agent', role: 'reviewer', task: 'denied branch', outputs: ['result'] },
  ],
  edges: [{ from: 'approve', to: 'approved_path', when: 'approved' }],
  entry: 'approve',
  limits: { maxNodeExecutions: 10, maxSteps: 20, maxToolRounds: 5, maxTotalTokens: 100_000 },
};

const DELETION_SPEC = {
  specVersion: 1,
  id: 'deletion-demo',
  name: '删除审批演示',
  roles: [
    {
      id: 'encoder',
      prompt: '编码',
      tools: ['read_file', 'write_file', 'edit_file', 'glob'],
      permissions: 'auto',
    },
    {
      id: 'fixer',
      prompt: '修复',
      tools: ['read_file', 'write_file', 'edit_file', 'glob'],
      permissions: 'auto',
    },
  ],
  state: {
    review_result: {
      reducer: { kind: 'replace' },
      type: 'findings',
      initial: {
        findings: [{ id: 'f-1', severity: '严重', location: 'old.txt:1', issue: '应删除旧文件' }],
        summary: '存在旧文件',
      },
    },
    fixes: { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } },
    code_v1: { reducer: { kind: 'replace' }, type: 'ref', initial: null },
  },
  nodes: [
    {
      id: 'encode',
      type: 'agent',
      role: 'encoder',
      task: '写入初始文件',
      outputs: ['code_v1'],
      contract: 'code_result',
    },
    {
      id: 'fix',
      type: 'agent',
      role: 'fixer',
      task: '按 findings 修复（可能提议删除文件）',
      inputs: ['review_result', 'code_v1'],
      outputs: ['fixes', 'code_v1'],
      contract: 'fix_result',
    },
  ],
  edges: [{ from: 'encode', to: 'fix' }],
  entry: 'encode',
  limits: { maxNodeExecutions: 10, maxSteps: 20, maxToolRounds: 10, maxTotalTokens: 100_000 },
};

function e2eScript(): ScriptedChatModel {
  return new ScriptedChatModel([
    // 1) review-fix-loop clean run: write → code_result → read_file → clean findings
    {
      toolCalls: [
        {
          id: 'c1',
          name: 'write_file',
          arguments: {
            path: 'src/app.ts',
            content: 'export function add(a: number, b: number) {\n  return a + b;\n}\n',
          },
        },
      ],
    },
    { content: fence({ files: [{ path: 'src/app.ts' }], summary: '实现 add' }), usage: { inputTokens: 20, outputTokens: 10, cachedTokens: 5 } },
    { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
    { content: fence({ findings: [], summary: '已检查 add 实现，未发现问题' }), usage: { inputTokens: 15, outputTokens: 5, cachedTokens: 10 } },
    // 2) restarted run from code_v1 (existing): ingest → review read_file → clean findings
    { toolCalls: [{ id: 'r2', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
    { content: fence({ findings: [], summary: '重启后复审通过' }) },
    // 3) deletion-demo: encode writes two files → code_result → fix_result proposes deletion
    {
      toolCalls: [
        { id: 'w1', name: 'write_file', arguments: { path: 'old.txt', content: 'legacy file\n' } },
        { id: 'w2', name: 'write_file', arguments: { path: 'main.ts', content: 'export const x = 1;\n' } },
      ],
    },
    { content: fence({ files: [{ path: 'old.txt' }, { path: 'main.ts' }] }) },
    {
      content: fence({
        fixes: [{ finding_id: 'f-1', status: 'fixed', note: '删除旧文件' }],
        deleted: [{ path: 'old.txt', reason: '冗余旧文件', finding_id: 'f-1' }],
      }),
    },
    // 4) approval-demo: approved branch agent
    { content: 'approved-result' },
    // 5) session plan: orchestrator route with restricted plan
    {
      content: fence({
        intent: 'ask',
        reply: '准备执行受限计划',
        plan: {
          kind: 'run_template',
          template: 'single-review',
          params: { requirement: '检查 add 实现' },
          rationale: '演示受限计划执行',
        },
      }),
    },
    // 6) plan child run single-review with a suggestion finding
    {
      content: fence({
        findings: [
          {
            severity: '建议',
            location: 'requirement:1',
            issue: '建议补充边界用例',
            suggestion: '添加 a=0 与负数测试',
          },
        ],
        summary: '计划子审查完成，发现一个建议',
      }),
    },
  ]);
}

async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch {
    return await chromium.launch({ channel: 'chrome' });
  }
}

async function waitForPath(page: Page, pattern: RegExp, timeout = 15000): Promise<void> {
  await page.waitForFunction(
    (source) => new RegExp(source).test(window.location.pathname),
    pattern.source,
    { timeout },
  );
}

async function waitForStatus(page: Page, status: string, timeout = 20000): Promise<void> {
  await page.locator(`[data-testid="run-status"][data-status="${status}"]`).waitFor({ timeout });
}

describe('M5 Web key path (Playwright, fake model injection)', () => {
  let server: RunningServer;
  let browser: Browser;
  let page: Page;
  let appDir: string;
  let originalRunId = '';

  beforeAll(async () => {
    // Ensure the SPA build is fresh before starting the loopback server.
    execSync('pnpm --filter @crw2/web build', {
      cwd: repoRoot,
      stdio: 'pipe',
      timeout: 120_000,
      env: { ...process.env, NODE_ENV: 'production' },
    });
    appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-e2e-'));
    fs.mkdirSync(path.join(appDir, 'workflows'), { recursive: true });
    fs.writeFileSync(
      path.join(appDir, 'workflows', 'approval-demo.json'),
      JSON.stringify(APPROVAL_SPEC, null, 2),
    );
    fs.writeFileSync(
      path.join(appDir, 'workflows', 'deletion-demo.json'),
      JSON.stringify(DELETION_SPEC, null, 2),
    );

    // Seed role memory so the memory page has entries to browse/correct/compact/rollback.
    const owner = getSqliteOwner(path.join(appDir, 'db.sqlite'));
    migrateSqliteSchema(owner);
    const memory = new RoleMemoryService({ rootDir: appDir, owner });
    memory.rememberCandidate({
      role: 'reviewer',
      scope: 'project',
      projectId: 'proj-e2e',
      candidate: {
        key: '边界检查',
        content: '审查时应重点检查空输入与边界条件',
        kind: 'semantic',
        importance: 0.8,
        evidence: [{ type: 'run', ref: 'r-20260406-0001' }],
      },
      actor: 'node',
      idempotencyKey: 'e2e-target',
    });
    const nowIso = new Date().toISOString();
    for (const [suffix, key] of [
      ['a', '分期修复'],
      ['b', 'staging 修复约定'],
    ] as const) {
      memory.appendEvent({
        type: 'add',
        role: 'reviewer',
        scope: 'project',
        projectId: 'proj-e2e',
        actor: 'node',
        ts: nowIso,
        idempotencyKey: `e2e-compact-${suffix}`,
        entry: {
          id: `rm_e2ecompact${suffix}`,
          role: 'reviewer',
          scope: 'project',
          projectId: 'proj-e2e',
          kind: 'semantic',
          key,
          content: `修复时只写 staging 并在说明中引用对应 finding 编号 ${suffix}`,
          evidence: [{ type: 'run', ref: `r-20260406-000${suffix === 'a' ? '2' : '3'}` }],
          status: 'active',
          importance: 0.6,
          authoredBy: 'node',
          createdAt: nowIso,
          updatedAt: nowIso,
          accessCount: 0,
        },
      });
    }
    closeAllSqliteOwners();

    const model = e2eScript();
    const core = createFakeCoreRuntime({ llm: model, appHome: appDir });
    server = await startServer({
      appHome: appDir,
      core,
      token: 'e2e-token-0123456789abcdef',
      webDistDir,
      heartbeatMs: 1000,
      logger: { info: () => undefined, error: () => undefined },
    });
    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 1400, height: 950 } });
    page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(server.url);
    await page.getByTestId('sessions-page').waitFor();
  }, 120_000);

  afterAll(async () => {
    try {
      await page?.context().close();
    } catch {
      // ignore browser context teardown errors
    }
    try {
      await browser?.close();
    } catch {
      // ignore browser close errors
    }
    try {
      await server?.close();
    } catch {
      // ignore server close errors
    }
    closeAllSqliteOwners();
    if (appDir !== undefined) {
      try {
        fs.rmSync(appDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
      } catch {
        // best-effort temp cleanup
      }
    }
  });

  it('runs a workflow, inspects graph/nodes/report/versions, restarts, approves deletion/human/plan and patches/memory', async () => {
    // ---- 0. Theme toggle cycles system → light → dark → system.
    const rootElement = page.locator('html');
    await page.getByTestId('theme-toggle').click();
    expect(await rootElement.getAttribute('data-theme')).toBe('light');
    await page.getByTestId('theme-toggle').click();
    expect(await rootElement.getAttribute('data-theme')).toBe('dark');
    await page.getByTestId('theme-toggle').click();
    expect(await rootElement.getAttribute('data-theme')).toBeNull();

    // ---- 1. Run review-fix-loop from the runs page and inspect the detail views.
    await page.getByTestId('nav-runs').click();
    await page.getByTestId('runs-page').waitFor();
    await page.getByTestId('workflow-select').selectOption('review-fix-loop');
    await page.getByTestId('run-requirement').fill('实现 add 函数');
    await page.getByTestId('start-run-btn').click();
    await waitForPath(page, /^\/runs\/r-/);
    await waitForStatus(page, 'completed');
    originalRunId = new URL(page.url()).pathname.split('/').pop()!;
    expect(originalRunId).toMatch(/^r-\d{8}-[a-f0-9]{4}$/);
    await page.locator('[data-testid="graph-node-encode"][data-status="completed"]').waitFor();
    await page.locator('[data-testid="graph-node-review"][data-status="completed"]').waitFor();

    // Clicking a graph node selects it and switches to its filtered work logs.
    await page.locator('[data-testid="graph-node-encode"]').click();
    expect(await page.getByTestId('tab-nodes').getAttribute('aria-selected')).toBe('true');
    await page.getByTestId('worklog-card').first().waitFor();
    expect(await page.getByTestId('node-filter-status').getAttribute('data-node-id')).toBe('encode');
    await page.getByTestId('node-filter-all').click();
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="worklog-card"]').length >= 3,
      undefined,
      { timeout: 10000 },
    );

    await page.getByTestId('tab-timeline').click();
    await page.getByTestId('timeline-event').first().waitFor();
    const timelineCount = await page.getByTestId('timeline-event').count();
    expect(timelineCount).toBeGreaterThan(5);

    await page.getByTestId('tab-nodes').click();
    await page.getByTestId('worklog-card').first().waitFor();
    expect(await page.getByTestId('worklog-card').count()).toBeGreaterThanOrEqual(3);
    await page.getByTestId('worklog-usage').first().waitFor();

    await page.getByTestId('tab-findings').click();
    await page.getByText('当前筛选下无 findings').waitFor();

    await page.getByTestId('tab-versions').click();
    await page.getByTestId('versions-list').getByText('code_v1').first().waitFor();
    await page.getByTestId('version-file-btn').first().click();
    await page.getByTestId('file-content').waitFor();
    expect(await page.getByTestId('file-content').textContent()).toContain('a + b');
    await page.getByTestId('diff-btn').click();
    await page.getByTestId('diff-result').waitFor();

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('export-md-btn').click(),
    ]);
    expect(download.suggestedFilename()).toContain(`report-${originalRunId}`);

    // ---- 2. Restart from code_v1 as a new run.
    await page.getByTestId('restart-version-select').selectOption('code_v1');
    await page.getByTestId('restart-run-btn').click();
    await waitUntilRunIdChanges(page, originalRunId);
    await waitForStatus(page, 'completed');
    expect(await page.locator('body').textContent()).toContain(originalRunId);

    // ---- 3. Deletion approval flow (approval modal shows path/hash/size/reason).
    await page.getByTestId('nav-runs').click();
    await page.getByTestId('runs-page').waitFor();
    await page.getByTestId('workflow-select').selectOption('deletion-demo');
    await page.getByTestId('start-run-btn').click();
    await waitForPath(page, /^\/runs\/r-/);
    await page.getByTestId('approval-modal').waitFor({ timeout: 20000 });
    expect(
      await page.getByTestId('approval-modal').getByRole('dialog').getAttribute('aria-modal'),
    ).toBe('true');
    await page.getByTestId('deletion-approval-details').waitFor();
    expect(await page.getByTestId('approval-deletion-path').textContent()).toBe('old.txt');
    expect(await page.getByTestId('approval-deletion-sha').textContent()).toMatch(/^sha256:/);
    expect(await page.getByTestId('approval-deletion-size').textContent()).toContain('12');
    expect(await page.getByTestId('approval-deletion-reason').textContent()).toBe('冗余旧文件');
    await page.getByTestId('approval-reason').fill('确认删除');
    await page.getByTestId('approve-btn').click();
    await waitForStatus(page, 'completed');
    await page.getByTestId('tab-approvals').click();
    await page.getByTestId('approval-history-item').first().waitFor();
    expect(await page.getByTestId('approvals-section').textContent()).toContain('old.txt');
    await page.getByTestId('tab-findings').click();
    await page.getByTestId('fixes-table').waitFor();
    expect(await page.getByTestId('fixes-table').textContent()).toContain('fixed');
    // Finding location jumps to the version containing the file and loads it.
    await page.getByTestId('finding-locate-btn').first().click();
    expect(await page.getByTestId('tab-versions').getAttribute('aria-selected')).toBe('true');
    await page.getByTestId('file-content').waitFor();
    expect(await page.getByTestId('file-content').textContent()).toContain('legacy file');

    // ---- 4. Human approval: interrupt → dismiss → continue → decide via header modal → complete.
    await page.getByTestId('nav-runs').click();
    await page.getByTestId('runs-page').waitFor();
    await page.getByTestId('workflow-select').selectOption('approval-demo');
    await page.getByTestId('start-run-btn').click();
    await waitForPath(page, /^\/runs\/r-/);
    await waitForStatus(page, 'interrupted');
    await page.getByTestId('approval-modal').waitFor({ timeout: 20000 });
    expect(await page.getByTestId('approval-modal').textContent()).toContain('是否继续？');
    await page.getByRole('button', { name: '稍后处理' }).click();
    await page.getByTestId('approval-modal').waitFor({ state: 'hidden' });
    await page.getByTestId('continue-run-btn').click();
    await page.getByTestId('run-action-notice').waitFor();
    expect(await page.getByTestId('run-action-notice').textContent()).toContain('resumed=false');
    await page.getByTestId('open-approvals-btn').click();
    await page.getByTestId('approval-modal').waitFor();
    await page.getByTestId('approve-btn').click();
    await waitForStatus(page, 'completed');

    // ---- 5. Workflow Spec patch: propose → approve.
    await page.getByTestId('nav-workflows').click();
    await page.getByTestId('workflows-page').waitFor();
    await page.locator('[data-testid="workflow-item"][data-workflow-id="custom"]').click();
    await page.getByTestId('workflow-detail').waitFor();
    await page.getByTestId('patch-textarea').fill(
      JSON.stringify([{ op: 'replace', path: '/description', value: 'E2E 更新后的描述' }]),
    );
    await page.getByTestId('patch-rationale').fill('E2E 补丁审批');
    await page.getByTestId('patch-submit').click();
    await page.getByTestId('workflows-notice').waitFor();
    const proposedRow = page.locator('[data-testid="revision-row"][data-status="proposed"]').first();
    await proposedRow.waitFor();
    await proposedRow.getByTestId('approve-patch-btn').click();
    await page.waitForFunction(
      () =>
        document.querySelectorAll('[data-testid="revision-row"][data-status="approved"]').length >= 2,
      undefined,
      { timeout: 15000 },
    );
    expect(await page.getByTestId('workflows-notice').textContent()).toContain('已批准修订');

    // ---- 5b. Validate Spec form: invalid input surfaces errors, valid input returns preview.
    await page.getByTestId('workflow-validate-textarea').fill('{ not valid json');
    await page.getByTestId('workflow-validate-btn').click();
    await page.getByTestId('workflow-validate-result').waitFor({ timeout: 10000 });
    expect(await page.getByTestId('workflow-validate-result').textContent()).not.toContain('校验通过');
    await page.getByTestId('workflow-validate-textarea').fill(JSON.stringify(APPROVAL_SPEC));
    await page.getByTestId('workflow-validate-btn').click();
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="workflow-validate-result"]')?.textContent ?? '').includes(
          '校验通过',
        ),
      undefined,
      { timeout: 10000 },
    );
    expect(await page.getByTestId('workflow-validate-result').textContent()).toContain('approval-demo');

    // ---- 6. Role memory: browse, correct, compact, rollback.
    await page.getByTestId('nav-memory').click();
    await page.getByTestId('memory-page').waitFor();
    await page.locator('[data-testid="memory-role-item"][data-role="reviewer"]').click();
    await page.getByTestId('memory-entry').first().waitFor();
    const targetEntry = page
      .locator('[data-testid="memory-entry"]')
      .filter({ hasText: '审查时应重点检查空输入与边界条件' });
    await targetEntry.waitFor();
    await targetEntry.getByTestId('memory-edit-btn').click();
    await page.getByTestId('memory-edit-content').fill('E2E 修正后的审查规则');
    await page.getByTestId('memory-edit-reason').fill('e2e 修正');
    await page.getByTestId('memory-correct-submit').click();
    await page.getByTestId('memory-notice').waitFor();
    await page.locator('.memory-content').filter({ hasText: 'E2E 修正后的审查规则' }).waitFor();
    await page.getByTestId('compact-scope-id').fill('proj-e2e');
    await page.getByTestId('memory-compact-btn').click();
    await page.getByTestId('compaction-row').first().waitFor({ timeout: 15000 });
    await page.getByTestId('memory-rollback-btn').first().click();
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="memory-notice"]')?.textContent ?? '').includes('已回滚'),
      undefined,
      { timeout: 15000 },
    );

    // ---- 6b. Settings page: invalid rounds rejected, valid config saved.
    await page.getByTestId('nav-settings').click();
    await page.getByTestId('settings-page').waitFor();
    await page.getByTestId('settings-form').waitFor();
    await page.getByTestId('settings-rounds-default').fill('6');
    await page.getByTestId('settings-dirty').waitFor();
    await page.getByTestId('settings-rounds-limit').fill('5');
    await page.getByTestId('settings-save').click();
    await page.getByTestId('settings-error').waitFor({ timeout: 10000 });
    expect(await page.getByTestId('settings-error').textContent()).toContain(
      '0 ≤ default ≤ limit ≤ 20',
    );
    await page.getByTestId('settings-rounds-default').fill('2');
    await page.getByTestId('settings-rounds-limit').fill('5');
    await page.getByTestId('settings-save').click();
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="settings-message"]')?.textContent ?? '').includes(
          '设置已保存',
        ),
      undefined,
      { timeout: 10000 },
    );

    // ---- 7. Session with restricted plan: propose plan → approve → child run → plan view.
    await page.getByTestId('nav-sessions').click();
    await page.getByTestId('sessions-page').waitFor();
    await page.getByTestId('create-session-btn').click();
    await page.getByTestId('session-detail').waitFor();
    await page.getByTestId('session-rounds-empty').waitFor();
    await page.getByTestId('session-example').first().click();
    expect(await page.getByTestId('session-message-input').inputValue()).not.toBe('');
    await page.getByTestId('session-message-input').fill('请帮我审查 add 实现');
    await page.getByTestId('session-send-btn').click();
    await page.getByTestId('approval-modal').waitFor({ timeout: 20000 });
    expect(await page.getByTestId('approval-modal').textContent()).toContain('动态计划审批');
    await page.getByTestId('approve-btn').click();
    await page.getByTestId('session-round').waitFor({ timeout: 25000 });
    await page.locator('[data-testid="session-live-status"]').waitFor({ state: 'detached', timeout: 25000 });
    expect(await page.getByTestId('session-rounds').textContent()).toContain('run_template');
    await page.getByTestId('session-resume-btn').click();
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="sessions-notice"]')?.textContent ?? '').includes(
          '会话已恢复',
        ),
      undefined,
      { timeout: 10000 },
    );
    await page.getByRole('link', { name: '查看运行详情' }).first().click();
    await waitForPath(page, /^\/runs\/r-/);
    await waitForStatus(page, 'completed');
    await page.getByTestId('tab-plans').click();
    await page.getByTestId('plan-card').first().waitFor({ timeout: 15000 });
    expect(await page.getByTestId('plan-list').textContent()).toContain('run_template');
    expect(await page.getByTestId('plan-status').first().textContent()).toMatch(/executed|approved/);
    expect(await page.getByTestId('plan-card').first().textContent()).toContain('single-review');
  }, 120_000);

  it('shows live node reasoning/output/tools over SSE and lets the work log JSON be downloaded', async () => {
    const streamDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-e2e-stream-'));
    fs.mkdirSync(path.join(streamDir, 'workflows'), { recursive: true });
    const spec = {
      specVersion: 1,
      id: 'stream-demo',
      name: '实时流式演示',
      roles: [{ id: 'encoder', prompt: '编码', tools: ['write_file'], permissions: 'auto' }],
      state: {
        requirement: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        code_v1: { reducer: { kind: 'replace' }, type: 'ref', initial: null },
      },
      nodes: [
        {
          id: 'encode',
          type: 'agent',
          role: 'encoder',
          task: '写文件',
          outputs: ['code_v1'],
          contract: 'code_result',
        },
      ],
      edges: [],
      entry: 'encode',
      limits: { maxNodeExecutions: 2, maxToolRounds: 4, maxTotalTokens: 100000 },
    };
    fs.writeFileSync(
      path.join(streamDir, 'workflows', 'stream-demo.json'),
      JSON.stringify(spec, null, 2),
    );
    const model = new ScriptedChatModel(
      [
        {
          reasoning: '先思考，再写入文件，最后返回完成结果。',
          toolCalls: [
            {
              id: 'w1',
              name: 'write_file',
              arguments: { path: 'src/app.ts', content: 'export const x = 1;\n' },
            },
          ],
        },
        {
          reasoning: '文件已写入，准备输出契约。',
          content: fence({ files: [{ path: 'src/app.ts' }], summary: '完成 stream 演示' }),
        },
      ],
      // Slow enough that the live card stays visible across Playwright tab
      // navigation and assertions on slower/clean environments.
      { delayMs: 500, streamChunkSize: 3, streamChunkDelayMs: 120 },
    );
    const core = createFakeCoreRuntime({ llm: model, appHome: streamDir });
    let streamServer: RunningServer | undefined;
    let streamBrowser: Browser | undefined;
    try {
      streamServer = await startServer({
        appHome: streamDir,
        core,
        token: 'e2e-stream-token-0123456789abcdef',
        webDistDir,
        heartbeatMs: 500,
        logger: { info: () => undefined, error: () => undefined },
      });
      streamBrowser = await launchBrowser();
      const streamContext = await streamBrowser.newContext({ viewport: { width: 1400, height: 950 } });
      const streamPage = await streamContext.newPage();
      streamPage.setDefaultTimeout(20000);
      await streamPage.goto(streamServer.url);
      await streamPage.getByTestId('sessions-page').waitFor();
      await streamPage.getByTestId('nav-runs').click();
      await streamPage.getByTestId('runs-page').waitFor();
      await streamPage.getByTestId('workflow-select').selectOption('stream-demo');
      await streamPage.getByTestId('run-requirement').fill('写一个演示文件');
      await streamPage.getByTestId('start-run-btn').click();
      await waitForPath(streamPage, /^\/runs\/r-/);
      await streamPage.getByTestId('tab-nodes').click();
      await streamPage.getByTestId('live-activity').first().waitFor({ timeout: 15000 });
      // Reasoning and incremental output arrive live before the node finishes.
      await streamPage.waitForFunction(
        () => {
          const card = document.querySelector('[data-testid="live-activity"]');
          if (card === null) return false;
          const reasoning = card.querySelector('[data-testid="live-reasoning"]')?.textContent ?? '';
          return reasoning.includes('先思考');
        },
        undefined,
        { timeout: 15000 },
      );
      await streamPage.getByTestId('live-tool').first().waitFor({ timeout: 15000 });
      expect(await streamPage.getByTestId('live-tools').textContent()).toContain('write_file');
      await waitForStatus(streamPage, 'completed', 30000);
      await streamPage.getByTestId('worklog-card').first().waitFor({ timeout: 15000 });
      await streamPage.getByTestId('worklog-model-output').waitFor();
      expect(await streamPage.getByTestId('worklog-model-output').textContent()).toContain(
        '完成 stream 演示',
      );
      const download = streamPage.getByTestId('worklog-download-json').first();
      const href = await download.getAttribute('href');
      expect(href).toContain('/worklogs/');
      expect(href).toContain('download=1');
      const response = await streamPage.request.get(new URL(href!, streamPage.url()).toString());
      expect(response.status()).toBe(200);
      const body = (await response.json()) as { logVersion: number; recordId: string; modelOutput?: { reasoning?: string } };
      expect(body.logVersion).toBe(1);
      expect(body.recordId.length).toBeGreaterThan(0);
      expect(body.modelOutput?.reasoning).toContain('文件已写入');
      await streamContext.close();
    } finally {
      try {
        await streamBrowser?.close();
      } catch {
        // ignore browser teardown
      }
      try {
        await streamServer?.close();
      } catch {
        // ignore server teardown
      }
      closeAllSqliteOwners();
      try {
        fs.rmSync(streamDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
      } catch {
        // best-effort temp cleanup
      }
    }
  }, 90_000);
});

async function waitUntilRunIdChanges(page: Page, previousRunId: string): Promise<void> {
  await page.waitForFunction(
    (oldId) => {
      const parts = window.location.pathname.split('/');
      const id = parts[parts.length - 1];
      return id !== oldId && /^r-\d{8}-[a-f0-9]{4}$/.test(id ?? '');
    },
    previousRunId,
    { timeout: 15000 },
  );
}
