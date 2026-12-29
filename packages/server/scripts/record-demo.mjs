import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

// Records a short Web demo (docs/demo/demo.webm) with deterministic fake core
// injection: run review-fix-loop, inspect timeline/nodes/versions/diff, then
// validate a custom Spec on the Workflows page. Run from a built workspace:
//   pnpm build && pnpm --filter @crw2/server record:demo
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, '../../..');
const { startServer } = await import(
  pathToFileURL(path.join(root, 'packages/server/dist/index.js')).href
);
const { ScriptedChatModel, createFakeCoreRuntime, closeAllSqliteOwners } = await import(
  pathToFileURL(path.join(root, 'packages/workflow/dist/index.js')).href
);
const require = createRequire(path.join(root, 'packages/server/package.json'));
const { chromium } = require('playwright');

const fence = (value) => `完成。\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;
const appDir = path.join(root, 'out', 'demo-home');
const videoDir = path.join(root, 'out', 'demo-video');
const outputDir = path.join(root, 'docs', 'demo');
fs.mkdirSync(videoDir, { recursive: true });
fs.mkdirSync(outputDir, { recursive: true });

const model = new ScriptedChatModel([
  {
    toolCalls: [
      {
        id: 'c1',
        name: 'write_file',
        arguments: {
          path: 'src/calc.js',
          content:
            'export function add(a, b) {\n  return a + b;\n}\n\nexport function divide(a, b) {\n  if (b === 0) throw new Error("除数不能为 0");\n  return a / b;\n}\n',
        },
      },
    ],
    usage: { inputTokens: 1200, outputTokens: 80, cachedTokens: 640 },
  },
  {
    content: fence({ files: [{ path: 'src/calc.js' }], summary: '实现四则运算计算器，除数为 0 时抛错提示' }),
    usage: { inputTokens: 1300, outputTokens: 60, cachedTokens: 640 },
  },
  {
    toolCalls: [{ id: 'c2', name: 'read_file', arguments: { path: 'src/calc.js' } }],
    usage: { inputTokens: 1400, outputTokens: 30, cachedTokens: 640 },
  },
  {
    content: fence({
      findings: [],
      summary: '已检查 add/divide 实现，除零已处理，未发现问题',
      checked_code_version: 'code_v1',
    }),
    usage: { inputTokens: 1450, outputTokens: 40, cachedTokens: 640 },
  },
]);
const core = createFakeCoreRuntime({ llm: model, appHome: appDir });
const server = await startServer({
  appHome: appDir,
  core,
  token: 'demo-token-0123456789abcdef',
  webDistDir: path.join(root, 'packages/web/dist'),
  heartbeatMs: 1000,
  logger: { info: () => undefined, error: () => undefined },
});

let browser;
try {
  browser = await chromium.launch();
} catch {
  browser = await chromium.launch({ channel: 'chrome' });
}
const context = await browser.newContext({
  viewport: { width: 1280, height: 800 },
  recordVideo: { dir: videoDir, size: { width: 1280, height: 800 } },
});
const page = await context.newPage();
page.setDefaultTimeout(20000);
try {
  await page.goto(server.url);
  await page.getByTestId('sessions-page').waitFor();
  await page.waitForTimeout(1200);

  await page.getByTestId('nav-runs').click();
  await page.getByTestId('runs-page').waitFor();
  await page.waitForTimeout(700);
  await page.getByTestId('workflow-select').selectOption('review-fix-loop');
  await page.getByTestId('run-requirement').fill('写一个命令行四则运算计算器，除数为 0 时报错提示');
  await page.waitForTimeout(700);
  await page.getByTestId('start-run-btn').click();
  await page.waitForFunction(() => /^\/runs\/r-/.test(window.location.pathname));
  await page.locator('[data-testid="run-status"][data-status="completed"]').waitFor();
  await page.locator('[data-testid="graph-node-encode"][data-status="completed"]').waitFor();
  await page.locator('[data-testid="graph-node-review"][data-status="completed"]').waitFor();
  await page.waitForTimeout(1800);

  await page.getByTestId('tab-timeline').click();
  await page.getByTestId('timeline-event').first().waitFor();
  await page.waitForTimeout(1400);

  await page.getByTestId('tab-nodes').click();
  await page.getByTestId('worklog-card').first().waitFor();
  await page.waitForTimeout(1600);

  await page.getByTestId('tab-versions').click();
  await page.getByTestId('versions-list').getByText('code_v1').first().waitFor();
  await page.getByTestId('version-file-btn').first().click();
  await page.getByTestId('file-content').waitFor();
  await page.waitForTimeout(1000);
  await page.getByTestId('diff-btn').click();
  await page.getByTestId('diff-result').waitFor();
  await page.waitForTimeout(1800);

  await page.getByTestId('nav-workflows').click();
  await page.getByTestId('workflows-page').waitFor();
  await page.waitForTimeout(800);
  await page.getByTestId('workflow-validate-textarea').fill(
    [
      'specVersion: 1',
      'id: demo-validate',
      'name: 校验演示',
      'roles: []',
      'state:',
      '  out: { reducer: { kind: replace }, type: string, initial: "" }',
      'nodes:',
      '  - id: review',
      '    type: agent',
      '    role: reviewer',
      '    task: 审查代码',
      '    outputs: [out]',
      'edges: []',
      'entry: review',
      'limits: { maxNodeExecutions: 5, maxToolRounds: 5, maxTotalTokens: 50000 }',
      '',
    ].join('\n'),
  );
  await page.getByTestId('workflow-validate-btn').click();
  await page.getByTestId('workflow-validate-result').waitFor();
  await page.waitForTimeout(2200);
} finally {
  await context.close();
  await browser.close();
  await server.close();
  closeAllSqliteOwners();
}
const video = fs.readdirSync(videoDir).find((name) => name.endsWith('.webm'));
if (video === undefined) throw new Error('未生成演示视频');
const target = path.join(outputDir, 'demo.webm');
fs.copyFileSync(path.join(videoDir, video), target);
console.log(`已写入演示视频：${path.relative(root, target)}`);
