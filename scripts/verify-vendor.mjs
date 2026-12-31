#!/usr/bin/env node
/**
 * Verifies vendor/VENDOR.json against the vendored source tree on disk.
 *
 * Fails when the manifest is missing/malformed, a listed file is missing or
 * has a different sha256, an unlisted source file exists under the vendored
 * src directories, or a patches record is malformed (a patch must reference a
 * registered file with baseSha256/localSha256/diff and a matching local hash).
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..');
const REQUIRED_SOURCE_DIRS = ['vendor/agent-protocol/src', 'vendor/agent-core/src'];

const USAGE = '用法：node scripts/verify-vendor.mjs [--root <仓库根>]';

function parseArgs(argv) {
  const options = { root: DEFAULT_ROOT };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      process.exit(0);
    }
    if (arg === '--root') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error('参数 --root 需要一个值');
      }
      index += 1;
      options.root = path.resolve(process.cwd(), value);
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }
  return options;
}

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function listFilesRecursively(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursively(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

function normalizeRelative(root, filePath) {
  return path.relative(root, filePath).split(path.sep).join('/');
}

function verifyVendor(root) {
  const errors = [];
  const manifestPath = path.join(root, 'vendor', 'VENDOR.json');
  if (!existsSync(manifestPath)) {
    return {
      ok: false,
      errors: [`缺少 vendor/VENDOR.json：${manifestPath}`],
      checkedFiles: 0,
      sourceCommit: undefined,
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      errors: [
        `vendor/VENDOR.json 不是有效 JSON：${error instanceof Error ? error.message : String(error)}`,
      ],
      checkedFiles: 0,
      sourceCommit: undefined,
    };
  }

  const sourceCommit = manifest?.sourceCommit;
  if (typeof sourceCommit !== 'string' || !/^[0-9a-f]{40}$/.test(sourceCommit)) {
    errors.push(
      `vendor/VENDOR.json 的 sourceCommit 必须是 40 位小写十六进制哈希（实际：${String(sourceCommit)}）`,
    );
  }
  if (typeof manifest?.sourceRepo !== 'string' || manifest.sourceRepo.length === 0) {
    errors.push('vendor/VENDOR.json 缺少非空 sourceRepo');
  }
  if (typeof manifest?.syncedAt !== 'string' || Number.isNaN(Date.parse(manifest.syncedAt))) {
    errors.push('vendor/VENDOR.json 的 syncedAt 必须是有效时间戳');
  }
  if (!Array.isArray(manifest?.files) || manifest.files.length === 0) {
    errors.push('vendor/VENDOR.json 的 files 必须是非空数组');
    return {
      ok: false,
      errors,
      checkedFiles: 0,
      sourceCommit: typeof sourceCommit === 'string' ? sourceCommit : undefined,
    };
  }

  const manifestPaths = new Set();
  for (const [index, entry] of manifest.files.entries()) {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      typeof entry.path !== 'string' ||
      typeof entry.sha256 !== 'string'
    ) {
      errors.push(`vendor/VENDOR.json files[${index}] 必须是 {path, sha256}`);
      continue;
    }
    const relPath = entry.path;
    if (path.isAbsolute(relPath) || relPath.split('/').includes('..')) {
      errors.push(`vendor/VENDOR.json files[${index}].path 必须是仓库内相对路径：${relPath}`);
      continue;
    }
    if (!/^[0-9a-f]{64}$/.test(entry.sha256)) {
      errors.push(
        `vendor/VENDOR.json files[${index}].sha256 必须是 64 位小写十六进制哈希：${relPath}`,
      );
      continue;
    }
    if (manifestPaths.has(relPath)) {
      errors.push(`vendor/VENDOR.json 重复登记文件：${relPath}`);
      continue;
    }
    manifestPaths.add(relPath);
    const absolutePath = path.join(root, ...relPath.split('/'));
    if (!existsSync(absolutePath) || !statSync(absolutePath).isFile()) {
      errors.push(`缺少文件：${relPath}`);
      continue;
    }
    const actualHash = sha256(absolutePath);
    if (actualHash !== entry.sha256) {
      errors.push(`哈希不匹配：${relPath}（期望 ${entry.sha256}，实际 ${actualHash}）`);
    }
  }

  if (!Array.isArray(manifest?.patches)) {
    errors.push('vendor/VENDOR.json 的 patches 必须是数组');
  } else {
    const patchedPaths = new Set();
    for (const [index, patch] of manifest.patches.entries()) {
      if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
        errors.push(`vendor/VENDOR.json patches[${index}] 必须是对象`);
        continue;
      }
      const patchPath = patch.path;
      if (typeof patchPath !== 'string' || patchPath.length === 0) {
        errors.push(`vendor/VENDOR.json patches[${index}].path 必须是非空字符串`);
        continue;
      }
      if (path.isAbsolute(patchPath) || patchPath.split('/').includes('..')) {
        errors.push(
          `vendor/VENDOR.json patches[${index}].path 必须是仓库内相对路径：${patchPath}`,
        );
        continue;
      }
      if (!manifestPaths.has(patchPath)) {
        errors.push(`vendor/VENDOR.json patches[${index}].path 未在 files 中登记：${patchPath}`);
        continue;
      }
      if (patchedPaths.has(patchPath)) {
        errors.push(`vendor/VENDOR.json 重复登记补丁文件：${patchPath}`);
        continue;
      }
      patchedPaths.add(patchPath);
      const baseSha = patch.baseSha256;
      const localSha = patch.localSha256;
      const baseValid = typeof baseSha === 'string' && /^[0-9a-f]{64}$/.test(baseSha);
      const localValid = typeof localSha === 'string' && /^[0-9a-f]{64}$/.test(localSha);
      if (!baseValid) {
        errors.push(
          `vendor/VENDOR.json patches[${index}].baseSha256 必须是 64 位小写十六进制哈希：${patchPath}`,
        );
      }
      if (!localValid) {
        errors.push(
          `vendor/VENDOR.json patches[${index}].localSha256 必须是 64 位小写十六进制哈希：${patchPath}`,
        );
      }
      if (typeof patch.diff !== 'string' || patch.diff.trim().length === 0) {
        errors.push(`vendor/VENDOR.json patches[${index}].diff 必须是非空字符串：${patchPath}`);
      }
      if (localValid) {
        const manifestEntry = manifest.files.find(
          (entry) => entry !== null && typeof entry === 'object' && entry.path === patchPath,
        );
        if (manifestEntry && manifestEntry.sha256 !== localSha) {
          errors.push(
            `vendor/VENDOR.json patches[${index}].localSha256 与 files 登记的哈希不一致：${patchPath}`,
          );
        }
      }
      if (baseValid && localValid && baseSha === localSha) {
        errors.push(
          `vendor/VENDOR.json patches[${index}].baseSha256 与 localSha256 不得相同：${patchPath}`,
        );
      }
    }
  }

  for (const sourceDirRel of REQUIRED_SOURCE_DIRS) {
    const sourceDir = path.join(root, ...sourceDirRel.split('/'));
    if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
      errors.push(`缺少 vendor 源码目录：${sourceDirRel}`);
      continue;
    }
    if (![...manifestPaths].some((listed) => listed.startsWith(`${sourceDirRel}/`))) {
      errors.push(`vendor/VENDOR.json 未登记 ${sourceDirRel} 下的任何文件`);
    }
    for (const filePath of listFilesRecursively(sourceDir)) {
      const relPath = normalizeRelative(root, filePath);
      if (!manifestPaths.has(relPath)) {
        errors.push(`未登记的多余源码文件：${relPath}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    checkedFiles: manifestPaths.size,
    sourceCommit: typeof sourceCommit === 'string' ? sourceCommit : undefined,
  };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = verifyVendor(options.root);
  if (!result.ok) {
    for (const error of result.errors) {
      console.error(`verify-vendor: ${error}`);
    }
    console.error(`verify-vendor: 失败（${result.errors.length} 个问题）`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `verify-vendor: OK（${result.checkedFiles} 个文件，sourceCommit ${result.sourceCommit}）`,
  );
}

try {
  main();
} catch (error) {
  console.error(`verify-vendor 失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
