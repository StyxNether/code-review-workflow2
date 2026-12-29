import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AttemptWorkspace,
  ScriptedChatModel,
  VersionStore,
  closeAllSqliteOwners,
  createFakeCoreRuntime,
  getSqliteOwner,
  migrateSqliteSchema,
  parseVersionManifest,
  parseWorkflowSpec,
  runWorkflow,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-tools-'));
  tempDirs.push(dir);
  const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
  migrateSqliteSchema(owner);
  return { dir, owner, runsRoot: path.join(dir, 'runs') };
}

describe('M2 deterministic tool nodes', () => {
  it('executes compute_manifest, fingerprint, validate_contract, merge_findings and copy_version', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const runId = 'r-20260202-0001';
    const runDir = path.join(runsRoot, runId);
    fs.mkdirSync(path.join(runDir, 'reviews'), { recursive: true });
    const store = new VersionStore({ runDir, runId, owner });
    const seed = new AttemptWorkspace(store, 'seed@1', 'seed@1@1');
    seed.write('src/a.ts', 'export const a = 1;\n');
    seed.write('README.md', 'readme\n');
    const committed = seed.commit({ commitKey: 'seed:1' });
    fs.writeFileSync(
      path.join(runDir, 'reviews/review_1.json'),
      JSON.stringify({ findings: [], summary: 'ok' }),
    );
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'tool-demo',
      name: '工具节点',
      roles: [],
      state: {
        manifest_ref: { reducer: { kind: 'replace' }, type: 'ref', initial: null },
        fp: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
        valid: { reducer: { kind: 'replace' }, type: 'boolean', initial: false },
        findings_a: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: {
            findings: [
              { id: 'f-1', severity: '一般', location: 'b.ts:1', issue: '同问题', views: ['a'] },
            ],
            summary: 'a',
          },
        },
        findings_b: {
          reducer: { kind: 'replace' },
          type: 'findings',
          initial: {
            findings: [
              { id: 'f-1', severity: '严重', location: 'b.ts:1', issue: '同问题', views: ['b'] },
              { id: 'f-2', severity: '建议', location: 'a.ts:1', issue: '另一问题' },
            ],
            summary: 'b',
          },
        },
        merged: { reducer: { kind: 'mergeFindings' }, type: 'findings', initial: { findings: [], summary: '' } },
        copied: { reducer: { kind: 'replace' }, type: 'ref', initial: null },
      },
      nodes: [
        {
          id: 't_manifest',
          type: 'tool',
          tool: 'compute_manifest',
          outputs: ['manifest_ref'],
          config: { params: { directory: 'workspace/code_v1', version: 'code_v1' } },
        },
        {
          id: 't_fingerprint',
          type: 'tool',
          tool: 'fingerprint',
          outputs: ['fp'],
          config: { params: { manifestRef: 'workspace/code_v1/manifest.json' } },
        },
        {
          id: 't_validate',
          type: 'tool',
          tool: 'validate_contract',
          outputs: ['valid'],
          config: { params: { contract: 'review_result', artifactRef: 'reviews/review_1.json' } },
        },
        {
          id: 't_merge',
          type: 'tool',
          tool: 'merge_findings',
          inputs: ['findings_a', 'findings_b'],
          outputs: ['merged'],
          config: { params: { inputs: ['findings_a', 'findings_b'] } },
        },
        {
          id: 't_copy',
          type: 'tool',
          tool: 'copy_version',
          outputs: ['copied'],
          config: { params: { sourceVersion: 'code_v1', targetVersion: 'code_input' } },
        },
      ],
      edges: [
        { from: 't_manifest', to: 't_fingerprint' },
        { from: 't_fingerprint', to: 't_validate' },
        { from: 't_validate', to: 't_merge' },
        { from: 't_merge', to: 't_copy' },
      ],
      entry: 't_manifest',
      limits: { maxNodeExecutions: 10, maxSteps: 20 },
    });
    const core = createFakeCoreRuntime({ llm: new ScriptedChatModel([]), appHome: dir });
    const result = await runWorkflow({
      spec,
      owner,
      core,
      runsRoot,
      runId,
    });
    expect(result.status).toBe('completed');
    expect(result.state.manifest_ref).toMatchObject({
      kind: 'manifest',
      ref: 'workspace/code_v1/manifest.json',
      sha256: committed.fingerprint,
    });
    expect(result.state.fp).toBe(committed.fingerprint);
    expect(result.state.valid).toBe(true);
    expect(result.state.merged).toEqual({
      findings: [
        { id: 'f-1', severity: '建议', location: 'a.ts:1', issue: '另一问题' },
        { id: 'f-2', severity: '严重', location: 'b.ts:1', issue: '同问题', views: ['a', 'b'] },
      ],
      summary: expect.stringContaining('a'),
    });
    expect(result.state.copied).toMatchObject({ kind: 'version', ref: 'code_input', sha256: committed.fingerprint });
    const copiedManifest = parseVersionManifest(
      JSON.parse(fs.readFileSync(path.join(result.runDir, 'workspace/code_input/manifest.json'), 'utf8')),
    );
    expect(copiedManifest.fingerprint).toBe(committed.fingerprint);
    expect(result.workLogs).toHaveLength(5);
    expect(result.workLogs.every((log) => log.outcome === 'completed' && log.nodeType === 'tool')).toBe(true);
  });

  it('fails a tool node with contract category and retries once when artifact validation fails', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const runId = 'r-20260202-0002';
    const runDir = path.join(runsRoot, runId);
    fs.mkdirSync(path.join(runDir, 'reviews'), { recursive: true });
    fs.writeFileSync(
      path.join(runDir, 'reviews/bad.json'),
      JSON.stringify({ findings: [], summary: '' }),
    );
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'tool-validation-fail',
      name: '工具校验失败',
      roles: [],
      state: { valid: { reducer: { kind: 'replace' }, type: 'boolean', initial: false } },
      nodes: [
        {
          id: 't_validate',
          type: 'tool',
          tool: 'validate_contract',
          outputs: ['valid'],
          config: { params: { contract: 'review_result', artifactRef: 'reviews/bad.json' } },
        },
      ],
      edges: [],
      entry: 't_validate',
      limits: { maxNodeExecutions: 5, maxSteps: 10 },
    });
    const core = createFakeCoreRuntime({ llm: new ScriptedChatModel([]), appHome: dir });
    const result = await runWorkflow({ spec, owner, core, runsRoot, runId });
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('contract_violation');
    const logs = result.workLogs.filter((log) => log.nodeId === 't_validate');
    expect(logs.map((log) => log.outcome).sort()).toEqual(['abandoned', 'failed']);
  });
});
