import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const designPath = fileURLToPath(new URL('../../../docs/Design.md', import.meta.url));
const readmePath = fileURLToPath(new URL('../../../README.md', import.meta.url));

describe('documentation consistency', () => {
  it('documents implemented live streaming and ephemeral event semantics', () => {
    const design = readFileSync(designPath, 'utf8');
    const readme = readFileSync(readmePath, 'utf8');
    expect(readme).toContain('reasoning.delta');
    expect(readme).toContain('/api/runs/:id/worklogs/:recordId');
    expect(design).toContain('ephemeral: true');
    expect(design).toContain('reasoning.delta');
    expect(design).toContain('/api/runs/:id/worklogs/:recordId');
    expect(design).not.toContain('预留事件类型');
    expect(design).not.toContain('不提供逐 token 流式输出');
  });

  it('describes vendor sync/verify capabilities that the scripts implement', () => {
    const design = readFileSync(designPath, 'utf8');
    expect(design).not.toContain('path-or-git-url');
    expect(design).toContain('本地 code-review-agent2 仓库路径');
    expect(design).toContain(
      '依赖方向由 `packages/workflow/test/boundaries.test.ts` 校验',
    );
  });

  it('matches documented env fallback and import paths to the implementation', () => {
    const design = readFileSync(designPath, 'utf8');
    // Injected prefix is CRW2; vendor legacyEnvPrefix('CRW2') yields CRW.
    expect(design).toContain('`CRW2_` → 回退 `CRW_`');
    expect(design).not.toContain('CRA2_');
    expect(design).not.toContain('CRA_');
    // Only legacy ~/.crw is imported; there is no ~/.cra2 import path.
    expect(design).not.toContain('~/.cra2');
    // Lists skip corrupt main records; only `show` degrades via log/artifacts.
    expect(design).not.toContain('`show`/列表对主记录缺失或损坏时');
    expect(design).toContain('列表（Web/CLI）跳过无法解析的主记录');
  });

  it('aligns the Spec summary with spec-schema fields', () => {
    const design = readFileSync(designPath, 'utf8');
    expect(design).not.toContain('promptId/tools/permission/memoryScope/model');
    expect(design).toContain(
      'id/prompt/promptRef/promptVersion/tools/permissions/memory/model/thinking/orchestration',
    );
    expect(design).toContain('state?: Record<string, StateKeySpec>');
    expect(design).toContain('maxSubworkflowDepth?: number; timeoutMs?: number;');
    expect(design).toContain(
      "'approved' | 'denied' | 'interrupted' | 'always'",
    );
  });

  it('documents pagination and CLI options that are actually accepted', () => {
    const design = readFileSync(designPath, 'utf8');
    const readme = readFileSync(readmePath, 'utf8');
    expect(readme).not.toContain('`/api/reviews` 上限 200 无分页');
    expect(readme).toContain('/api/reviews` limit 上限 200（默认 50，支持 offset 分页）');
    expect(design).toContain('`--thinking`/`--permission-mode`/`--no-stream`');
  });
});
