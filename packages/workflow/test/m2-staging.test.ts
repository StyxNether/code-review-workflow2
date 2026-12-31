import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AttemptWorkspace,
  StagingError,
  VersionStore,
  closeAllSqliteOwners,
  computeManifestFingerprint,
  computeManifestFromEntries,
  getSqliteOwner,
  migrateSqliteSchema,
  normalizeVersionPath,
  parseVersionManifest,
  type SqliteConnectionOwner,
  type StagingLimits,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

const RUN_ID = 'r-20260101-aaaa';

function setup(options: { limits?: StagingLimits } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-staging-'));
  tempDirs.push(root);
  const owner = getSqliteOwner(path.join(root, 'db.sqlite'));
  migrateSqliteSchema(owner);
  const runDir = path.join(root, 'runs', RUN_ID);
  fs.mkdirSync(runDir, { recursive: true });
  const store = new VersionStore({
    runDir,
    runId: RUN_ID,
    owner,
    ...(options.limits !== undefined ? { limits: options.limits } : {}),
  });
  return { root, owner, runDir, store };
}

function expectStagingError(fn: () => unknown, code: string): void {
  try {
    fn();
    throw new Error('expected StagingError');
  } catch (error) {
    expect(error).toBeInstanceOf(StagingError);
    expect((error as StagingError).code).toBe(code);
  }
}

describe('M2 staging: paths, manifests, limits', () => {
  it('normalizes safe relative paths and rejects traversal/absolute/reserved names', () => {
    expect(normalizeVersionPath('src\\app.ts')).toBe('src/app.ts');
    expect(normalizeVersionPath('docs/readme.md')).toBe('docs/readme.md');
    for (const bad of ['', '/etc/passwd', 'C:/x.ts', '../x', 'a/../../b', 'a/./b', 'a//b', 'CON', 'src/con.ts', '.crw2-meta', 'a\u0000b', 'trailing ']) {
      expectStagingError(() => normalizeVersionPath(bad), 'path_invalid');
    }
  });

  it('computes deterministic manifests with lines/bytes/fingerprint and enforces limits', () => {
    const manifest = computeManifestFromEntries('code_v1', [
      { path: 'b.txt', content: Buffer.from('line1\nline2\n') },
      { path: 'a.txt', content: Buffer.from('one') },
    ]);
    expect(manifest.files.map((file) => file.path)).toEqual(['a.txt', 'b.txt']);
    expect(manifest.files[0]).toMatchObject({ lines: 1, bytes: 3 });
    expect(manifest.files[1]).toMatchObject({ lines: 2, bytes: 12 });
    expect(manifest.totalBytes).toBe(15);
    expect(manifest.fingerprint).toBe(computeManifestFingerprint(manifest.files));
    expect(parseVersionManifest(manifest)).toEqual(manifest);
    expect(parseVersionManifest(manifest).fingerprint).toBe(manifest.fingerprint);
    expect(() => parseVersionManifest({ ...manifest, files: [], fingerprint: manifest.fingerprint })).toThrow(
      StagingError,
    );

    const limits = { maxFiles: 2, maxFileBytes: 10, maxTotalBytes: 15 };
    expectStagingError(
      () =>
        computeManifestFromEntries(
          'code_v1',
          [
            { path: 'a.txt', content: Buffer.from('12345') },
            { path: 'b.txt', content: Buffer.from('12345') },
            { path: 'c.txt', content: Buffer.from('1') },
          ],
          limits,
        ),
      'limit_exceeded',
    );
    expectStagingError(
      () => computeManifestFromEntries('code_v1', [{ path: 'a.txt', content: Buffer.from('12345678901') }], limits),
      'limit_exceeded',
    );
    expectStagingError(
      () =>
        computeManifestFromEntries(
          'code_v1',
          [
            { path: 'a.txt', content: Buffer.from('12345678') },
            { path: 'b.txt', content: Buffer.from('12345678') },
          ],
          limits,
        ),
      'limit_exceeded',
    );
    expectStagingError(
      () => computeManifestFromEntries('code_v1', [{ path: 'bad.bin', content: Buffer.from([0xff, 0xfe]) }]),
      'binary_file',
    );
  });
});

describe('M2 staging: version commits, immutability, crash recovery', () => {
  it('commits code_v1 atomically, cleans staging and keeps old versions immutable', () => {
    const { store, runDir } = setup();
    const ws1 = new AttemptWorkspace(store, 'encode@1', 'encode@1@1');
    ws1.write('src/a.ts', 'export const a = 1;\n');
    ws1.write('README.md', 'base\n');
    expect(fs.existsSync(ws1.stagingDir)).toBe(true);
    const first = ws1.commit({ commitKey: 'encode@1@1:commit' });
    expect(first.version).toBe('code_v1');
    expect(first.versionNo).toBe(1);
    expect(first.alreadyCommitted).toBe(false);
    expect(first.changedPaths).toEqual(['README.md', 'src/a.ts']);
    expect(first.manifest.files.map((file) => file.path)).toEqual(['README.md', 'src/a.ts']);
    expect(fs.existsSync(ws1.stagingDir)).toBe(false);
    expect(fs.readFileSync(path.join(runDir, 'workspace/code_v1/src/a.ts'), 'utf8')).toContain('a = 1');
    const parsedManifest = JSON.parse(
      fs.readFileSync(path.join(runDir, 'workspace/code_v1/manifest.json'), 'utf8'),
    ) as { fingerprint: string };
    expect(parsedManifest.fingerprint).toBe(first.fingerprint);

    const ws2 = new AttemptWorkspace(store, 'fix@1', 'fix@1@1', 'code_v1');
    expect(ws2.read('README.md')).toBe('base\n');
    ws2.edit('src/a.ts', 'a = 1', 'a = 2');
    ws2.delete('README.md');
    const second = ws2.commit({ commitKey: 'fix@1@1:commit' });
    expect(second.version).toBe('code_v2');
    expect(second.deletedPaths).toEqual(['README.md']);
    expect(fs.existsSync(path.join(runDir, 'workspace/code_v2/README.md'))).toBe(false);
    expect(fs.readFileSync(path.join(runDir, 'workspace/code_v2/src/a.ts'), 'utf8')).toContain('a = 2');
    // old version unchanged
    expect(fs.readFileSync(path.join(runDir, 'workspace/code_v1/src/a.ts'), 'utf8')).toContain('a = 1');
    expect(fs.existsSync(path.join(runDir, 'workspace/code_v1/README.md'))).toBe(true);

    // idempotent replay by commitKey never allocates a new version
    const replay = store.commitStaging({
      executionKey: 'fix@1',
      attemptKey: 'fix@1@1',
      baseVersion: 'code_v1',
      commitKey: 'fix@1@1:commit',
    });
    expect(replay.version).toBe('code_v2');
    expect(replay.alreadyCommitted).toBe(true);
    expect(store.listVersions().map((row) => row.versionName)).toEqual(['code_v1', 'code_v2']);
  });

  it('rejects path/binary/limit violations without creating visible versions and cleans orphans', () => {
    const { store, runDir } = setup();
    const ws = new AttemptWorkspace(store, 'bad@1', 'bad@1@1');
    expectStagingError(() => ws.write('../evil.ts', 'x'), 'path_invalid');
    ws.write('src/ok.ts', 'ok');
    fs.writeFileSync(path.join(ws.stagingDir, 'src/blob.bin'), Buffer.from([0xff, 0xfe, 0x00]));
    expectStagingError(() => ws.commit({ commitKey: 'bad:commit' }), 'binary_file');
    expect(store.listVersions()).toEqual([]);
    expect(fs.existsSync(path.join(runDir, 'workspace/code_v1'))).toBe(false);

    // limit violation: writes reject before touching disk; a bypassed over-limit
    // staging dir still fails at commit without creating a visible version.
    const small = setup({ limits: { maxFiles: 1, maxFileBytes: 100, maxTotalBytes: 100 } });
    const wsLimit = new AttemptWorkspace(small.store, 'bad@1', 'bad@1@1');
    wsLimit.write('a.txt', '1');
    expectStagingError(() => wsLimit.write('b.txt', '2'), 'limit_exceeded');
    expect(fs.existsSync(path.join(wsLimit.stagingDir, 'b.txt'))).toBe(false);
    expectStagingError(() => wsLimit.write('a.txt', 'x'.repeat(101)), 'limit_exceeded');
    expect(fs.readFileSync(path.join(wsLimit.stagingDir, 'a.txt'), 'utf8')).toBe('1');
    fs.writeFileSync(path.join(wsLimit.stagingDir, 'b.txt'), '2');
    expectStagingError(() => wsLimit.commit(), 'limit_exceeded');
    expect(small.store.listVersions()).toEqual([]);
    wsLimit.discard();
    expect(fs.existsSync(wsLimit.stagingDir)).toBe(false);
    void store;
  });

  it('recovers version numbering after crash before/after rename and cleans orphan tmp/staging dirs', () => {
    const { store, runDir, owner } = setup();
    const ws1 = new AttemptWorkspace(store, 'a@1', 'a@1@1');
    ws1.write('a.txt', 'v1');
    expect(ws1.commit({ commitKey: 'a:1' }).version).toBe('code_v1');

    // simulate crash after directory rename but before SQLite index row committed
    owner.prepare('DELETE FROM code_versions WHERE run_id = ?').run(RUN_ID);
    // orphan tmp dir and orphan staging dir from crashed attempts
    fs.mkdirSync(path.join(runDir, 'workspace/code_v2.tmp-dead@1-dead@1@1'), { recursive: true });
    const orphan = new AttemptWorkspace(store, 'dead@1', 'dead@1@1');
    orphan.write('junk.txt', 'x');
    const cleaned = store.cleanupOrphans();
    expect(cleaned.removedTmpDirs).toContain('code_v2.tmp-dead@1-dead@1@1');
    expect(cleaned.removedStagingDirs).toContain('dead@1/dead@1@1');
    expect(fs.existsSync(orphan.stagingDir)).toBe(false);

    expect(store.syncVersionIndexFromDisk()).toBe(1);
    expect(store.latestVersion()?.versionName).toBe('code_v1');
    const ws2 = new AttemptWorkspace(store, 'b@1', 'b@1@1');
    ws2.write('b.txt', 'v2');
    // commit even without explicit base: sync sees disk code_v1 and allocates code_v2
    expect(ws2.commit({ commitKey: 'b:1' }).version).toBe('code_v2');
    expect(fs.existsSync(path.join(runDir, 'workspace/code_v1/a.txt'))).toBe(true);
  });

  it('commits parallel fixers from the same base with monotonic non-interleaved version numbers', async () => {
    const { store } = setup();
    const seed = new AttemptWorkspace(store, 'seed@1', 'seed@1@1');
    seed.write('src/a.ts', 'base-a');
    seed.write('src/b.ts', 'base-b');
    seed.commit({ commitKey: 'seed:1' });

    const fixA = new AttemptWorkspace(store, 'fix_a@1', 'fix_a@1@1', 'code_v1');
    const fixB = new AttemptWorkspace(store, 'fix_b@1', 'fix_b@1@1', 'code_v1');
    fixA.write('src/a.ts', 'fixed-a');
    fixB.write('src/b.ts', 'fixed-b');
    const results = await Promise.all([
      Promise.resolve().then(() => fixA.commit({ commitKey: 'fix_a:1' })),
      Promise.resolve().then(() => fixB.commit({ commitKey: 'fix_b:1' })),
    ]);
    expect(results.map((r) => r.version).sort()).toEqual(['code_v2', 'code_v3']);
    const versions = store.listVersions();
    expect(versions.map((version) => version.versionNo)).toEqual([1, 2, 3]);
    // each fixer starts from code_v1 base, own change present
    const v2 = store.readVersion('code_v2')!;
    const v3 = store.readVersion('code_v3')!;
    expect([v2, v3].some((v) => v.files.get('src/a.ts')?.toString() === 'fixed-a')).toBe(true);
    expect([v2, v3].some((v) => v.files.get('src/b.ts')?.toString() === 'fixed-b')).toBe(true);
  });

  it('copies named versions idempotently and rejects conflicting targets', () => {
    const { store } = setup();
    const ws = new AttemptWorkspace(store, 'enc@1', 'enc@1@1');
    ws.write('a.txt', 'hi');
    const committed = ws.commit({ commitKey: 'enc:1' });
    const copied = store.copyVersion('code_v1', 'code_input');
    expect(copied.fingerprint).toBe(committed.fingerprint);
    expect(copied.versionName).toBe('code_input');
    const again = store.copyVersion('code_v1', 'code_input');
    expect(again.fingerprint).toBe(copied.fingerprint);
    // tamper target directory content and verify conflict
    fs.writeFileSync(path.join(store.versionDir('code_input'), 'a.txt'), 'tampered');
    expectStagingError(() => store.copyVersion('code_v1', 'code_input'), 'version_conflict');
    expectStagingError(() => store.copyVersion('missing', 'x'), 'version_missing');
  });

  it('applies unified diffs to staging and reports changed/effective files', () => {
    const { store } = setup();
    const ws = new AttemptWorkspace(store, 'p@1', 'p@1@1');
    ws.write('a.txt', 'one\ntwo\nthree\n');
    const patch = [
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,3 +1,4 @@',
      ' one',
      '-two',
      '+TWO',
      '+two-and-half',
      ' three',
      '',
    ].join('\n');
    expect(ws.applyPatch(patch)).toEqual(['a.txt']);
    expect(ws.read('a.txt')).toBe('one\nTWO\ntwo-and-half\nthree\n');
    ws.write('delete-me.txt', 'x');
    const deletePatch = ['--- a/delete-me.txt', '+++ /dev/null', '@@ -1,1 +0,0 @@', '-x', ''].join('\n');
    ws.applyPatch(deletePatch, { allowDeletion: true });
    expect(ws.deletedPaths()).toEqual(['delete-me.txt']);
    expect(ws.listFiles()).toEqual(['a.txt']);
    expect(ws.changedPaths()).toEqual(['a.txt']);
  });

  it('rejects deletion patches through apply_patch unless deletions are explicitly allowed', () => {
    const { store } = setup();
    const ws = new AttemptWorkspace(store, 'd@1', 'd@1@1');
    ws.write('keep.txt', 'keep\n');
    const timestampDelete = ['--- a/keep.txt', '+++ /dev/null\t2026-01-01 00:00:00', ''].join('\n');
    expectStagingError(() => ws.applyPatch(timestampDelete), 'write_forbidden');
    const hunkDelete = [
      '--- a/keep.txt',
      '+++ /dev/null\t2026-01-01 00:00:00',
      '@@ -1,1 +0,0 @@',
      '-keep',
      '',
    ].join('\n');
    expectStagingError(() => ws.applyPatch(hunkDelete), 'write_forbidden');
    expect(ws.deletedPaths()).toEqual([]);
    expect(ws.listFiles()).toEqual(['keep.txt']);
    expect(fs.readFileSync(path.join(ws.stagingDir, 'keep.txt'), 'utf8')).toBe('keep\n');

    // Tab-suffixed timestamps on normal targets still parse correctly.
    const timestampEdit = [
      '--- a/keep.txt\t2026-01-01 00:00:00',
      '+++ b/keep.txt\t2026-01-01 00:00:00',
      '@@ -1,1 +1,1 @@',
      '-keep',
      '+kept',
      '',
    ].join('\n');
    expect(ws.applyPatch(timestampEdit)).toEqual(['keep.txt']);
    expect(ws.read('keep.txt')).toBe('kept\n');

    ws.applyPatch(hunkDelete, { allowDeletion: true });
    expect(ws.deletedPaths()).toEqual(['keep.txt']);
  });

  it('rejects mixed edit+deletion patches before writing any staging file', () => {
    const { store } = setup();
    const ws = new AttemptWorkspace(store, 'm@1', 'm@1@1');
    ws.write('edit.txt', 'before\n');
    ws.write('drop.txt', 'drop\n');
    const mixed = [
      '--- a/edit.txt',
      '+++ b/edit.txt',
      '@@ -1,1 +1,1 @@',
      '-before',
      '+after',
      '--- a/drop.txt',
      '+++ /dev/null\t2026-01-01 00:00:00',
      '@@ -1,1 +0,0 @@',
      '-drop',
      '',
    ].join('\n');
    expectStagingError(() => ws.applyPatch(mixed), 'write_forbidden');
    expect(ws.read('edit.txt')).toBe('before\n');
    expect(fs.readFileSync(path.join(ws.stagingDir, 'edit.txt'), 'utf8')).toBe('before\n');
    expect(ws.deletedPaths()).toEqual([]);
    expect(ws.listFiles()).toEqual(['drop.txt', 'edit.txt']);
  });
});

describe('M2 staging: self-review regressions', () => {
  it('replays the same commitKey after a crash between rename and index insert without allocating a new version', () => {
    const { store, owner } = setup();
    const ws = new AttemptWorkspace(store, 'a@1', 'a@1@1');
    ws.write('src/a.ts', 'export const a = 1;\n');
    const first = ws.commit({ commitKey: 'crash-key' });
    expect(first.version).toBe('code_v1');
    owner.prepare('DELETE FROM code_versions WHERE run_id = ?').run(RUN_ID);
    const replay = store.commitStaging({
      executionKey: 'a@1',
      attemptKey: 'a@1@1',
      commitKey: 'crash-key',
    });
    expect(replay.version).toBe('code_v1');
    expect(replay.alreadyCommitted).toBe(true);
    expect(store.listVersions().map((row) => row.versionName)).toEqual(['code_v1']);
  });

  it('rejects root manifest writes, allows nested manifest.json and literal $ replacement text', () => {
    const { store } = setup();
    const ws = new AttemptWorkspace(store, 'b@1', 'b@1@1');
    expectStagingError(() => ws.write('manifest.json', '{}'), 'path_invalid');
    ws.write('src/manifest.json', '{"nested":true}');
    ws.write('src/code.ts', 'const price = "PRICE";\n');
    ws.edit('src/code.ts', 'PRICE', '$$-$&-$`');
    expect(ws.read('src/code.ts')).toContain('$$-$&-$');
    const committed = ws.commit({ commitKey: 'manifest-nested' });
    expect(committed.manifest.files.map((file) => file.path)).toEqual([
      'src/code.ts',
      'src/manifest.json',
    ]);
    expect(store.readVersionFile('code_v1', 'src/manifest.json')).toBe('{"nested":true}');
  });

  it('rejects case-insensitive duplicate paths and case-variant reserved metadata names', () => {
    expectStagingError(
      () =>
        computeManifestFromEntries('code_v1', [
          { path: 'src/A.ts', content: Buffer.from('a') },
          { path: 'src/a.ts', content: Buffer.from('b') },
        ]),
      'path_invalid',
    );
    expectStagingError(() => normalizeVersionPath('.CRW2-deletions.json'), 'path_invalid');
    expectStagingError(() => normalizeVersionPath('dir/.Crw2-meta'), 'path_invalid');
  });

  it('rejects case-variant root manifest.json names and reserved code_vN aliases', () => {
    expectStagingError(() => normalizeVersionPath('MANIFEST.JSON'), 'path_invalid');
    expectStagingError(() => normalizeVersionPath('Manifest.json'), 'path_invalid');
    expectStagingError(() => normalizeVersionPath('Manifest.Json'), 'path_invalid');
    expect(normalizeVersionPath('src/MANIFEST.JSON')).toBe('src/MANIFEST.JSON');

    const { store, runDir } = setup();
    const ws = new AttemptWorkspace(store, 'm@1', 'm@1@1');
    ws.write('a.txt', 'user content');
    for (const variant of ['MANIFEST.JSON', 'Manifest.json']) {
      fs.writeFileSync(path.join(ws.stagingDir, variant), 'user manifest-looking file');
      expectStagingError(() => ws.commit({ commitKey: `manifest-case-${variant}` }), 'path_invalid');
      expect(fs.existsSync(path.join(runDir, 'workspace', 'code_v1'))).toBe(false);
      expect(store.listVersions()).toEqual([]);
      fs.rmSync(path.join(ws.stagingDir, variant));
    }
    const committed = ws.commit({ commitKey: 'manifest-case-ok' });
    expect(committed.version).toBe('code_v1');
    expect(committed.manifest.files.map((file) => file.path)).toEqual(['a.txt']);
    expectStagingError(() => store.copyVersion('code_v1', 'CODE_V2'), 'path_invalid');
    expectStagingError(
      () =>
        store.seedVersionFromEntries({
          targetName: 'CODE_V1',
          entries: [{ path: 'a.txt', content: Buffer.from('seed') }],
        }),
      'path_invalid',
    );
  });

  it('detects tampered version files against manifest and rejects copy_version to reserved code_vN names', () => {
    const { store } = setup();
    const ws = new AttemptWorkspace(store, 'c@1', 'c@1@1');
    ws.write('a.txt', 'original');
    ws.commit({ commitKey: 'c:1' });
    expect(store.readVersionFile('code_v1', 'a.txt')).toBe('original');
    fs.writeFileSync(path.join(store.versionDir('code_v1'), 'a.txt'), 'tampered');
    expectStagingError(() => store.readVersion('code_v1'), 'manifest_invalid');
    expectStagingError(() => store.copyVersion('code_v1', 'code_v2'), 'path_invalid');
  });
});

function readManifestForTest(store: VersionStore, version: string) {
  return parseVersionManifest(
    JSON.parse(fs.readFileSync(path.join(store.versionDir(version), 'manifest.json'), 'utf8')),
  );
}
void readManifestForTest;
void (null as unknown as SqliteConnectionOwner);

describe('M2 staging: residual hardening fixes', () => {
  it('hides tombstones from reads and rejects edit/applyPatch resurrection', () => {
    const { store } = setup();
    const seed = new AttemptWorkspace(store, 'seed@1', 'seed@1@1');
    seed.write('base.txt', 'base content\n');
    seed.commit({ commitKey: 'seed:1' });

    const ws = new AttemptWorkspace(store, 'del@1', 'del@1@1', 'code_v1');
    ws.delete('base.txt');
    expect(store.readEffectiveFile(ws.stagingDir, 'base.txt', 'code_v1')).toBeUndefined();
    expect(ws.listFiles()).toEqual([]);
    expect(ws.deletedPaths()).toEqual(['base.txt']);
    expect(() => ws.read('base.txt')).toThrow();
    expectStagingError(() => ws.edit('base.txt', 'base', 'other'), 'write_forbidden');
    const patch = [
      '--- a/base.txt',
      '+++ b/base.txt',
      '@@ -1,1 +1,1 @@',
      '-base content',
      '+revived',
      '',
    ].join('\n');
    expectStagingError(() => ws.applyPatch(patch), 'write_forbidden');
    expect(store.readEffectiveFile(ws.stagingDir, 'base.txt', 'code_v1')).toBeUndefined();
  });

  it('rejects deleting non-existent paths and aligns deletedPaths with base files', () => {
    const { store } = setup();
    const seed = new AttemptWorkspace(store, 'seed@1', 'seed@1@1');
    seed.write('base.txt', 'base\n');
    seed.commit({ commitKey: 'seed:1' });

    const ws = new AttemptWorkspace(store, 'ghost@1', 'ghost@1@1', 'code_v1');
    expectStagingError(() => ws.delete('ghost.ts'), 'version_missing');
    expect(ws.deletedPaths()).toEqual([]);
    const ghostPatch = ['--- a/ghost.ts', '+++ /dev/null', '@@ -1,1 +0,0 @@', '-x', ''].join('\n');
    expectStagingError(() => ws.applyPatch(ghostPatch, { allowDeletion: true }), 'version_missing');

    ws.write('temp.ts', 'temp');
    ws.delete('temp.ts');
    expect(ws.deletedPaths()).toEqual([]);
    expect(ws.changedPaths()).toEqual([]);
    ws.delete('base.txt');
    expect(ws.deletedPaths()).toEqual(['base.txt']);
  });

  it('fails closed on corrupt tombstone metadata and atomically replaces it', () => {
    const { store } = setup();
    const ws = new AttemptWorkspace(store, 'meta@1', 'meta@1@1');
    ws.write('a.txt', 'a');
    const metaPath = path.join(ws.stagingDir, '.crw2-deletions.json');
    for (const corrupt of ['{bad json', '{"a":1}', '["ok", 42]']) {
      fs.writeFileSync(metaPath, corrupt);
      expectStagingError(() => store.listStagingTombstones(ws.stagingDir), 'manifest_invalid');
      expectStagingError(() => ws.read('a.txt'), 'manifest_invalid');
    }
    fs.rmSync(metaPath, { force: true });

    const original = fs.renameSync;
    const targetExistedAtRename: boolean[] = [];
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('.crw2-deletions.json')) {
        targetExistedAtRename.push(fs.existsSync(String(to)));
      }
      return original(from, to);
    });
    try {
      ws.delete('a.txt');
      ws.write('b.txt', 'b');
      ws.delete('b.txt');
    } finally {
      spy.mockRestore();
    }
    expect(targetExistedAtRename).toEqual([false, true]);
    expect(store.listStagingTombstones(ws.stagingDir)).toEqual(['a.txt', 'b.txt']);
  });

  it('applies unified diffs with CRLF files and deletion lines beginning with "-- "', () => {
    const { store } = setup();
    const ws = new AttemptWorkspace(store, 'diff@1', 'diff@1@1');
    ws.write('crlf.txt', 'one\r\ntwo\r\nthree\r\n');
    const crlfPatch = [
      '--- a/crlf.txt',
      '+++ b/crlf.txt',
      '@@ -1,3 +1,3 @@',
      ' one',
      '-two',
      '+TWO',
      ' three',
      '',
    ].join('\n');
    expect(ws.applyPatch(crlfPatch)).toEqual(['crlf.txt']);
    expect(ws.read('crlf.txt')).toBe('one\r\nTWO\r\nthree\r\n');

    ws.write('note.txt', 'keep\n-- note\nend\n');
    ws.write('other.txt', 'old\n');
    const multiPatch = [
      '--- a/note.txt',
      '+++ b/note.txt',
      '@@ -1,3 +1,2 @@',
      ' keep',
      '--- note',
      ' end',
      '--- a/other.txt',
      '+++ b/other.txt',
      '@@ -1,1 +1,1 @@',
      '-old',
      '+new',
      '',
    ].join('\n');
    expect(ws.applyPatch(multiPatch)).toEqual(['note.txt', 'other.txt']);
    expect(ws.read('note.txt')).toBe('keep\nend\n');
    expect(ws.read('other.txt')).toBe('new\n');
  });

  it('rejects empty edit oldText instead of prepending or inserting per character', () => {
    const { store } = setup();
    const ws = new AttemptWorkspace(store, 'edit@1', 'edit@1@1');
    ws.write('a.txt', 'abc');
    expectStagingError(() => ws.edit('a.txt', '', 'X'), 'write_forbidden');
    expectStagingError(() => ws.edit('a.txt', '', 'X', true), 'write_forbidden');
    expect(ws.read('a.txt')).toBe('abc');
  });

  it('replays changed/deleted paths from commit metadata and conflicts on base/fingerprint drift', () => {
    const { store } = setup();
    const seed = new AttemptWorkspace(store, 'seed@1', 'seed@1@1');
    seed.write('a.txt', 'a\n');
    seed.write('drop.txt', 'drop\n');
    seed.commit({ commitKey: 'seed:1' });

    const ws = new AttemptWorkspace(store, 'fix@1', 'fix@1@1', 'code_v1');
    ws.edit('a.txt', 'a\n', 'a2\n');
    ws.delete('drop.txt');
    const first = ws.commit({ commitKey: 'fix:1' });
    expect(first.changedPaths).toEqual(['a.txt']);
    expect(first.deletedPaths).toEqual(['drop.txt']);
    const replay = store.commitStaging({
      executionKey: 'fix@1',
      attemptKey: 'fix@1@1',
      baseVersion: 'code_v1',
      commitKey: 'fix:1',
    });
    expect(replay.alreadyCommitted).toBe(true);
    expect(replay.version).toBe('code_v2');
    expect(replay.changedPaths).toEqual(['a.txt']);
    expect(replay.deletedPaths).toEqual(['drop.txt']);

    // Reusing the key with different base is a conflict.
    expectStagingError(
      () =>
        store.commitStaging({
          executionKey: 'fix2@1',
          attemptKey: 'fix2@1@1',
          baseVersion: 'code_v2',
          commitKey: 'fix:1',
        }),
      'version_conflict',
    );
    // Reusing the key with different staged content is a conflict.
    const tamper = new AttemptWorkspace(store, 'fix@1', 'fix@1@1', 'code_v1');
    tamper.write('a.txt', 'different\n');
    expectStagingError(() => tamper.commit({ commitKey: 'fix:1' }), 'version_conflict');
  });

  it('validates manifest integrity, version name match and DB row fingerprint', () => {
    const manifest = computeManifestFromEntries('code_v1', [
      { path: 'a.txt', content: Buffer.from('abc') },
    ]);
    const badVariants: unknown[] = [
      { ...manifest, files: [{ ...manifest.files[0]!, lines: -1 }] },
      { ...manifest, files: [{ ...manifest.files[0]!, lines: 1.5 }] },
      { ...manifest, files: [{ ...manifest.files[0]!, bytes: Number.NaN }] },
      { ...manifest, files: [{ ...manifest.files[0]!, bytes: -2 }] },
      { ...manifest, totalBytes: manifest.totalBytes + 1 },
      {
        ...manifest,
        files: [manifest.files[0]!, manifest.files[0]!],
      },
      {
        ...manifest,
        files: [
          { ...manifest.files[0]!, path: 'A.txt' },
          { ...manifest.files[0]!, path: 'a.txt' },
        ],
      },
    ];
    for (const bad of badVariants) {
      expectStagingError(() => parseVersionManifest(bad), 'manifest_invalid');
    }

    const { store } = setup();
    const ws = new AttemptWorkspace(store, 'man@1', 'man@1@1');
    ws.write('a.txt', 'abc');
    ws.commit({ commitKey: 'man:1' });
    const manifestPath = path.join(store.versionDir('code_v1'), 'manifest.json');
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(manifestPath, JSON.stringify({ ...raw, version: 'code_v2' }));
    expectStagingError(() => store.readVersion('code_v1'), 'manifest_invalid');
    fs.writeFileSync(manifestPath, JSON.stringify(raw));

    ownerUpdateFingerprint(store);
    expectStagingError(() => store.getVersionRow('code_v1'), 'manifest_invalid');
  });

  it('rejects dangling symlinks in staging paths and enforces write limits before disk', () => {
    const { store } = setup({ limits: { maxFiles: 2, maxFileBytes: 10, maxTotalBytes: 12 } });
    const ws = new AttemptWorkspace(store, 'link@1', 'link@1@1');
    ws.write('a.txt', '1234');
    expectStagingError(() => ws.write('a.txt', '12345678901'), 'limit_exceeded');
    expect(ws.read('a.txt')).toBe('1234');
    ws.write('b.txt', '123456'); // total 10
    expectStagingError(() => ws.write('c.txt', '1'), 'limit_exceeded');
    expect(fs.existsSync(path.join(ws.stagingDir, 'c.txt'))).toBe(false);
    expectStagingError(() => ws.write('b.txt', '123456789'), 'limit_exceeded');
    expect(ws.read('b.txt')).toBe('123456');

    const dangling = path.join(ws.stagingDir, 'dangling');
    fs.symlinkSync(path.join(ws.stagingDir, 'missing-target'), dangling, process.platform === 'win32' ? 'junction' : 'dir');
    expectStagingError(() => store.readStagingFilePath(ws.stagingDir, 'dangling'), 'path_invalid');
    expectStagingError(() => store.readStagingFilePath(ws.stagingDir, 'dangling/evil.txt'), 'path_invalid');
    expectStagingError(() => ws.write('dangling/evil.txt', 'x'), 'path_invalid');
  });

  it('bounds staging reads before truncating', () => {
    const { store } = setup();
    const ws = new AttemptWorkspace(store, 'big@1', 'big@1@1');
    ws.ensure();
    fs.writeFileSync(path.join(ws.stagingDir, 'big.txt'), 'x'.repeat(50000));
    const bounded = ws.readLimited('big.txt', 1000);
    expect(bounded.truncated).toBe(true);
    expect(bounded.text.length).toBeLessThanOrEqual(1000);
    expect(bounded.text).toBe('x'.repeat(1000));
  });

  it('keeps commitStaging retry idempotent without commitKey when a version dir already exists', () => {
    const { store, owner } = setup();
    const ws = new AttemptWorkspace(store, 'retry@1', 'retry@1@1');
    ws.write('a.txt', 'same');
    const first = ws.commit();
    expect(first.version).toBe('code_v1');
    owner.prepare('DELETE FROM code_versions WHERE run_id = ?').run(RUN_ID);
    const replayWs = new AttemptWorkspace(store, 'retry@1', 'retry@1@1');
    replayWs.write('a.txt', 'same');
    const retried = replayWs.commit();
    expect(retried.version).toBe('code_v1');
    expect(retried.alreadyCommitted).toBe(true);
    expect(store.listVersions().map((row) => row.versionName)).toEqual(['code_v1']);
  });
});

function ownerUpdateFingerprint(store: VersionStore): void {
  store.owner
    .prepare('UPDATE code_versions SET fingerprint = ? WHERE run_id = ? AND version_name = ?')
    .run('sha256:other', RUN_ID, 'code_v1');
}
