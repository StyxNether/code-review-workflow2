import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const syncScript = path.join(repoRoot, 'scripts', 'sync-agent-core.mjs');
const verifyScript = path.join(repoRoot, 'scripts', 'verify-vendor.mjs');

interface CommandResult {
  status: number;
  stdout: string;
  stderr: string;
}

interface VendorManifest {
  sourceRepo: string;
  sourceCommit: string;
  syncedAt: string;
  files: Array<{ path: string; sha256: string }>;
  patches?: unknown[];
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

function runNode(script: string, args: string[]): CommandResult {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeSourceRepo(): { root: string; commit: string } {
  const root = makeTempDir('crw2-vendor-src-');
  writeText(
    path.join(root, 'packages/protocol/package.json'),
    `${JSON.stringify(
      {
        name: '@cra2/protocol',
        version: '0.0.0',
        private: true,
        type: 'module',
        main: './dist/index.js',
        scripts: {
          typecheck: 'tsc -p tsconfig.json',
          lint: 'eslint .',
          test: 'vitest run',
          build: 'tsc -p tsconfig.build.json',
        },
        dependencies: { zod: '4.6.7' },
      },
      null,
      2,
    )}\n`,
  );
  writeText(
    path.join(root, 'packages/protocol/tsconfig.json'),
    '{"extends":"../../tsconfig.dev.json","include":["src/**/*.ts","test/**/*.ts"]}\n',
  );
  writeText(
    path.join(root, 'packages/protocol/tsconfig.build.json'),
    '{"extends":"../../tsconfig.base.json"}\n',
  );
  writeText(
    path.join(root, 'packages/protocol/src/index.ts'),
    "export const PROTOCOL_PACKAGE_NAME = '@cra2/protocol' as const;\n",
  );
  writeText(
    path.join(root, 'packages/core/package.json'),
    `${JSON.stringify(
      {
        name: '@cra2/core',
        version: '0.0.0',
        private: true,
        type: 'module',
        main: './dist/index.js',
        scripts: {
          typecheck: 'tsc -p tsconfig.json',
          lint: 'eslint .',
          test: 'vitest run',
          build: 'tsc -p tsconfig.build.json',
        },
        dependencies: { '@cra2/protocol': 'workspace:*' },
      },
      null,
      2,
    )}\n`,
  );
  writeText(
    path.join(root, 'packages/core/tsconfig.json'),
    '{"extends":"../../tsconfig.dev.json","include":["src/**/*.ts","test/**/*.ts"]}\n',
  );
  writeText(
    path.join(root, 'packages/core/tsconfig.build.json'),
    '{"extends":"../../tsconfig.base.json"}\n',
  );
  writeText(
    path.join(root, 'packages/core/src/index.ts'),
    "import type { PROTOCOL_PACKAGE_NAME } from '@cra2/protocol';\n\nexport const CORE_PACKAGE_NAME = '@cra2/core' as const;\nexport type ProtocolName = typeof PROTOCOL_PACKAGE_NAME;\n",
  );

  spawnSync('git', ['init', '-q'], { cwd: root, encoding: 'utf8' });
  spawnSync('git', ['add', '-A'], { cwd: root, encoding: 'utf8' });
  const commitResult = spawnSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-q', '-m', 'init'],
    { cwd: root, encoding: 'utf8' },
  );
  if (commitResult.status !== 0) {
    throw new Error(`git commit failed: ${commitResult.stderr}`);
  }
  const headResult = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  const commit = (headResult.stdout ?? '').trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`unexpected HEAD: ${commit}`);
  }
  return { root, commit };
}

function syncFixture(): { sourceRoot: string; targetRoot: string; commit: string } {
  const { root: sourceRoot, commit } = createFakeSourceRepo();
  const targetRoot = makeTempDir('crw2-vendor-target-');
  const result = runNode(syncScript, ['--from', sourceRoot, '--root', targetRoot]);
  expect(result.status, result.stderr).toBe(0);
  return { sourceRoot, targetRoot, commit };
}

function readManifest(targetRoot: string): VendorManifest {
  return JSON.parse(
    readFileSync(path.join(targetRoot, 'vendor', 'VENDOR.json'), 'utf8'),
  ) as VendorManifest;
}

describe('vendor sync and verify scripts', () => {
  it(
    'syncs sources, adapts manifests, writes VENDOR.json and verifies',
    () => {
      const { sourceRoot, targetRoot, commit } = syncFixture();
      const expectedProtocolSource = readFileSync(
        path.join(sourceRoot, 'packages/protocol/src/index.ts'),
        'utf8',
      );
      expect(
        readFileSync(path.join(targetRoot, 'vendor/agent-protocol/src/index.ts'), 'utf8'),
      ).toBe(expectedProtocolSource);
      expect(
        existsSync(path.join(targetRoot, 'vendor/agent-core/src/index.ts')),
        'core src copied',
      ).toBe(true);
      expect(
        existsSync(path.join(targetRoot, 'vendor/agent-core/tsconfig.build.json')),
        'tsconfig copied',
      ).toBe(true);

      const manifest = readManifest(targetRoot);
      expect(manifest.sourceCommit).toBe(commit);
      expect(typeof manifest.sourceRepo).toBe('string');
      expect(manifest.sourceRepo.length).toBeGreaterThan(0);
      expect(Number.isNaN(Date.parse(manifest.syncedAt))).toBe(false);
      expect(manifest.files.length).toBeGreaterThanOrEqual(8);
      const paths = manifest.files.map((entry) => entry.path);
      expect(paths).toEqual(
        expect.arrayContaining([
          'vendor/agent-protocol/src/index.ts',
          'vendor/agent-protocol/package.json',
          'vendor/agent-protocol/tsconfig.json',
          'vendor/agent-core/src/index.ts',
          'vendor/agent-core/package.json',
          'vendor/agent-core/tsconfig.build.json',
        ]),
      );
      expect(paths).toEqual([...paths].sort());

      for (const entry of manifest.files) {
        expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
        const absolute = path.join(targetRoot, ...entry.path.split('/'));
        const actual = createHash('sha256').update(readFileSync(absolute)).digest('hex');
        expect(actual, entry.path).toBe(entry.sha256);
      }

      const corePackage = JSON.parse(
        readFileSync(path.join(targetRoot, 'vendor/agent-core/package.json'), 'utf8'),
      ) as {
        name: string;
        scripts: Record<string, string>;
        dependencies: Record<string, string>;
      };
      expect(corePackage.name).toBe('@cra2/core');
      expect(corePackage.dependencies).toEqual({ '@cra2/protocol': 'workspace:*' });
      expect(corePackage.scripts.test).toBe('vitest run --passWithNoTests');

      const verifyResult = runNode(verifyScript, ['--root', targetRoot]);
      expect(verifyResult.status, verifyResult.stderr).toBe(0);
      expect(verifyResult.stdout).toContain('verify-vendor: OK');
    },
    30_000,
  );

  it(
    'resolves --ref through git and fails on an unknown ref',
    () => {
      const { root: sourceRoot, commit } = createFakeSourceRepo();
      const tagResult = spawnSync('git', ['tag', 'v1'], { cwd: sourceRoot, encoding: 'utf8' });
      expect(tagResult.status).toBe(0);

      const targetRoot = makeTempDir('crw2-vendor-target-');
      const result = runNode(syncScript, [
        '--from',
        sourceRoot,
        '--ref',
        'v1',
        '--root',
        targetRoot,
      ]);
      expect(result.status, result.stderr).toBe(0);
      expect(readManifest(targetRoot).sourceCommit).toBe(commit);

      const badTarget = makeTempDir('crw2-vendor-bad-target-');
      const badResult = runNode(syncScript, [
        '--from',
        sourceRoot,
        '--ref',
        'does-not-exist',
        '--root',
        badTarget,
      ]);
      expect(badResult.status).not.toBe(0);
      expect(badResult.stderr).toContain('does-not-exist');
      expect(existsSync(path.join(badTarget, 'vendor/agent-core/src/index.ts'))).toBe(false);
    },
    30_000,
  );

  it(
    're-sync removes stale files from a vendor directory',
    () => {
      const { sourceRoot, targetRoot } = syncFixture();
      const stalePath = path.join(targetRoot, 'vendor/agent-core/src/stale.ts');
      writeText(stalePath, 'export const stale = true;\n');
      expect(existsSync(stalePath)).toBe(true);

      const result = runNode(syncScript, ['--from', sourceRoot, '--root', targetRoot]);
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(stalePath)).toBe(false);
      const verifyResult = runNode(verifyScript, ['--root', targetRoot]);
      expect(verifyResult.status, verifyResult.stderr).toBe(0);
    },
    30_000,
  );

  it(
    'verify fails on a hash mismatch',
    () => {
      const { targetRoot } = syncFixture();
      const filePath = path.join(targetRoot, 'vendor/agent-core/src/index.ts');
      writeText(filePath, `${readFileSync(filePath, 'utf8')}\n// tampered\n`);

      const result = runNode(verifyScript, ['--root', targetRoot]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('哈希不匹配');
      expect(result.stderr).toContain('vendor/agent-core/src/index.ts');
    },
    30_000,
  );

  it(
    'verify fails on a missing listed file',
    () => {
      const { targetRoot } = syncFixture();
      rmSync(path.join(targetRoot, 'vendor/agent-protocol/src/index.ts'));
      const result = runNode(verifyScript, ['--root', targetRoot]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('缺少文件');
      expect(result.stderr).toContain('vendor/agent-protocol/src/index.ts');
    },
    30_000,
  );

  it(
    'verify fails on an unlisted extra source file',
    () => {
      const { targetRoot } = syncFixture();
      const extraPath = path.join(targetRoot, 'vendor/agent-protocol/src/extra.ts');
      writeText(extraPath, 'export const extra = true;\n');
      const result = runNode(verifyScript, ['--root', targetRoot]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('未登记的多余源码文件');
      expect(result.stderr).toContain('vendor/agent-protocol/src/extra.ts');
    },
    30_000,
  );

  it(
    'verify fails on malformed or missing VENDOR.json',
    () => {
      const { targetRoot } = syncFixture();
      const manifestPath = path.join(targetRoot, 'vendor/VENDOR.json');
      const manifest = readManifest(targetRoot);
      writeFileSync(
        manifestPath,
        `${JSON.stringify({ ...manifest, sourceCommit: 'not-a-commit' }, null, 2)}\n`,
        'utf8',
      );
      const badCommit = runNode(verifyScript, ['--root', targetRoot]);
      expect(badCommit.status).not.toBe(0);
      expect(badCommit.stderr).toContain('sourceCommit');

      rmSync(manifestPath);
      const missingManifest = runNode(verifyScript, ['--root', targetRoot]);
      expect(missingManifest.status).not.toBe(0);
      expect(missingManifest.stderr).toContain('缺少 vendor/VENDOR.json');
    },
    30_000,
  );

  it(
    'verify rejects malformed patches records',
    () => {
      const { targetRoot } = syncFixture();
      const manifestPath = path.join(targetRoot, 'vendor/VENDOR.json');
      const manifest = readManifest(targetRoot);
      const writeManifest = (patches: unknown) => {
        writeFileSync(
          manifestPath,
          `${JSON.stringify({ ...manifest, patches }, null, 2)}\n`,
          'utf8',
        );
      };
      const patchPath = 'vendor/agent-core/src/index.ts';
      const localHash = manifest.files.find((entry) => entry.path === patchPath)?.sha256 ?? '';
      const baseHash = '0'.repeat(64);

      writeManifest('not-an-array');
      const notArray = runNode(verifyScript, ['--root', targetRoot]);
      expect(notArray.status).not.toBe(0);
      expect(notArray.stderr).toContain('patches 必须是数组');

      writeManifest([{ path: patchPath, baseSha256: baseHash, localSha256: localHash }]);
      const missingDiff = runNode(verifyScript, ['--root', targetRoot]);
      expect(missingDiff.status).not.toBe(0);
      expect(missingDiff.stderr).toContain('diff 必须是非空字符串');

      writeManifest([
        {
          path: patchPath,
          baseSha256: 'not-a-hash',
          localSha256: '1'.repeat(64),
          diff: '--- a\n+++ b\n',
        },
      ]);
      const badHashes = runNode(verifyScript, ['--root', targetRoot]);
      expect(badHashes.status).not.toBe(0);
      expect(badHashes.stderr).toContain('baseSha256 必须是 64 位小写十六进制哈希');
      expect(badHashes.stderr).toContain('localSha256 与 files 登记的哈希不一致');

      writeManifest([
        {
          path: 'vendor/agent-core/src/missing.ts',
          baseSha256: baseHash,
          localSha256: localHash,
          diff: '--- a\n+++ b\n',
        },
      ]);
      const unregistered = runNode(verifyScript, ['--root', targetRoot]);
      expect(unregistered.status).not.toBe(0);
      expect(unregistered.stderr).toContain('未在 files 中登记');
    },
    30_000,
  );

  it(
    'verify accepts a well-formed patch record whose hashes match the manifest',
    () => {
      const { targetRoot } = syncFixture();
      const manifestPath = path.join(targetRoot, 'vendor/VENDOR.json');
      const manifest = readManifest(targetRoot);
      const patchPath = 'vendor/agent-core/src/index.ts';
      const absolute = path.join(targetRoot, ...patchPath.split('/'));
      const original = readFileSync(absolute, 'utf8');
      const originalHash = createHash('sha256').update(original, 'utf8').digest('hex');
      const patchedContent = `${original}// local patch\n`;
      writeText(absolute, patchedContent);
      const localHash = createHash('sha256').update(patchedContent, 'utf8').digest('hex');
      const patchedManifest: VendorManifest = {
        ...manifest,
        files: manifest.files.map((entry) =>
          entry.path === patchPath ? { ...entry, sha256: localHash } : entry,
        ),
        patches: [
          {
            path: patchPath,
            baseSha256: originalHash,
            localSha256: localHash,
            diff: '--- a/vendor/agent-core/src/index.ts\n+++ b/vendor/agent-core/src/index.ts\n',
          },
        ],
      };
      writeFileSync(manifestPath, `${JSON.stringify(patchedManifest, null, 2)}\n`, 'utf8');
      const result = runNode(verifyScript, ['--root', targetRoot]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('verify-vendor: OK');
    },
    30_000,
  );

  it(
    'normalizes CRLF source files to LF in vendor copies and hashes',
    () => {
      const { root: sourceRoot } = createFakeSourceRepo();
      writeText(
        path.join(sourceRoot, 'packages/protocol/src/crlf.ts'),
        `export const crlf = true;${String.fromCharCode(13)}${String.fromCharCode(10)}`,
      );
      const addResult = spawnSync('git', ['add', '-A'], { cwd: sourceRoot, encoding: 'utf8' });
      expect(addResult.status).toBe(0);
      const commitResult = spawnSync(
        'git',
        ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-q', '-m', 'crlf'],
        { cwd: sourceRoot, encoding: 'utf8' },
      );
      expect(commitResult.status).toBe(0);
      const targetRoot = makeTempDir('crw2-vendor-target-');
      const syncResult = runNode(syncScript, ['--from', sourceRoot, '--root', targetRoot]);
      expect(syncResult.status, syncResult.stderr).toBe(0);
      const copied = readFileSync(
        path.join(targetRoot, 'vendor/agent-protocol/src/crlf.ts'),
        'utf8',
      );
      const expected = `export const crlf = true;${String.fromCharCode(10)}`;
      expect(copied).toBe(expected);
      expect(copied.includes(String.fromCharCode(13))).toBe(false);
      const manifest = readManifest(targetRoot);
      const entry = manifest.files.find(
        (item) => item.path === 'vendor/agent-protocol/src/crlf.ts',
      );
      expect(entry?.sha256).toBe(createHash('sha256').update(expected, 'utf8').digest('hex'));
      const verifyResult = runNode(verifyScript, ['--root', targetRoot]);
      expect(verifyResult.status, verifyResult.stderr).toBe(0);
    },
    30_000,
  );

  it('verifies the repository vendor tree by default', () => {
    const result = runNode(verifyScript, []);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('verify-vendor: OK');
  });
});
