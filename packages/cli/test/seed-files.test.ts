import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLI_MAX_SEED_FILE_BYTES,
  collectSeedFiles,
  collectTargets,
} from '../src/commands/shared.js';
import { CliError } from '../src/errors.js';
import { cleanupTemp, makeTempDir } from './helpers.js';

afterEach(() => {
  cleanupTemp();
});

describe('CLI seed file collection', () => {
  it('skips only the version-root manifest.json and keeps nested manifest.json files', () => {
    const root = makeTempDir();
    const project = path.join(root, 'project');
    fs.mkdirSync(path.join(project, 'src', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(project, 'manifest.json'), '{"version":"root"}', 'utf8');
    fs.writeFileSync(path.join(project, 'src', 'manifest.json'), '{"nested":true}', 'utf8');
    fs.writeFileSync(
      path.join(project, 'src', 'nested', 'manifest.json'),
      '{"nested":2}',
      'utf8',
    );
    fs.writeFileSync(path.join(project, 'app.js'), 'export const a = 1;\n', 'utf8');

    const files = collectSeedFiles(collectTargets([project], root));
    expect(files.map((file) => file.path).sort()).toEqual([
      'app.js',
      'src/manifest.json',
      'src/nested/manifest.json',
    ]);
    const nested = files.find((file) => file.path === 'src/manifest.json');
    expect(nested?.content.toString('utf8')).toBe('{"nested":true}');
  });

  it('rejects oversized text files before reading them entirely', () => {
    const root = makeTempDir();
    const large = path.join(root, 'large.txt');
    fs.writeFileSync(large, 'a'.repeat(CLI_MAX_SEED_FILE_BYTES + 16), 'utf8');
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      expect(() => collectSeedFiles(collectTargets([large], root))).toThrow(CliError);
      expect(() => collectSeedFiles(collectTargets([large], root))).toThrow(/文件过大/);
      expect(readSpy.mock.calls.some((call) => String(call[0]) === large)).toBe(false);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('detects binary files from an 8KiB header without reading the whole file', () => {
    const root = makeTempDir();
    const dir = path.join(root, 'dir');
    fs.mkdirSync(dir, { recursive: true });
    const binary = path.join(dir, 'big.bin');
    const content = Buffer.alloc(1024 * 1024, 0x61);
    content[0] = 0;
    fs.writeFileSync(binary, content);
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      expect(() => collectSeedFiles(collectTargets([dir], root))).toThrow(CliError);
      expect(() => collectSeedFiles(collectTargets([dir], root))).toThrow(/没有可用的输入文件/);
      expect(readSpy.mock.calls.some((call) => String(call[0]) === binary)).toBe(false);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('keeps files at the header boundary readable and rejects by stat size', () => {
    const root = makeTempDir();
    const exact = path.join(root, 'exact.txt');
    fs.writeFileSync(exact, 'b'.repeat(CLI_MAX_SEED_FILE_BYTES), 'utf8');
    const files = collectSeedFiles(collectTargets([exact], root));
    expect(files).toHaveLength(1);
    expect(files[0]?.content.length).toBe(CLI_MAX_SEED_FILE_BYTES);
  });
});
