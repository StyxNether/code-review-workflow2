#!/usr/bin/env node
/**
 * Vendors the H1 agent core and protocol sources into this repository.
 *
 * Copies packages/protocol -> vendor/agent-protocol and packages/core ->
 * vendor/agent-core (src, package.json and tsconfig*.json), adapts only the
 * vendor test script (H1 tests are not copied), and writes vendor/VENDOR.json
 * with per-file sha256 hashes.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_SOURCE = path.resolve(DEFAULT_ROOT, '..', 'code-review-agent2');

const VENDOR_TARGETS = [
  { packageName: '@cra2/protocol', sourceDir: 'packages/protocol', targetDir: 'vendor/agent-protocol' },
  { packageName: '@cra2/core', sourceDir: 'packages/core', targetDir: 'vendor/agent-core' },
];

const USAGE = `用法：node scripts/sync-agent-core.mjs [--from <H1 仓库路径>] [--ref <git ref>] [--root <目标仓库根>]
  --from  源仓库根目录（默认：${DEFAULT_SOURCE}）
  --ref   源仓库 git ref/commit（默认 HEAD）
  --root  写入 vendor 的目标仓库根目录（默认：本脚本所在仓库）`;

function parseArgs(argv) {
  const options = { from: DEFAULT_SOURCE, ref: undefined, root: DEFAULT_ROOT };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      process.exit(0);
    }
    if (arg === '--from' || arg === '--ref' || arg === '--root') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`参数 ${arg} 需要一个值`);
      }
      index += 1;
      if (arg === '--from') options.from = path.resolve(process.cwd(), value);
      else if (arg === '--ref') options.ref = value;
      else options.root = path.resolve(process.cwd(), value);
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }
  if (!existsSync(options.from)) {
    throw new Error(`源仓库不存在：${options.from}`);
  }
  return options;
}

function runGit(sourceDir, args) {
  try {
    return execFileSync('git', ['-C', sourceDir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    const detail =
      error && typeof error === 'object' && 'stderr' in error ? String(error.stderr).trim() : '';
    throw new Error(`无法在源仓库执行 git ${args.join(' ')}（${sourceDir}）：${detail || String(error)}`);
  }
}

function resolveSourceCommit(sourceDir, ref) {
  const revision = ref === undefined ? 'HEAD' : ref;
  let commit;
  try {
    commit = runGit(sourceDir, ['rev-parse', '--verify', `${revision}^{commit}`]);
  } catch (error) {
    throw new Error(
      `无法解析 git ref "${revision}"：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`源仓库 commit 不是 40 位十六进制哈希：${commit}`);
  }
  return commit;
}

function resolveSourceRepo(sourceDir, rootDir) {
  try {
    const remote = runGit(sourceDir, ['remote', 'get-url', 'origin']);
    if (remote.length > 0) return remote;
  } catch {
    // Fall back to a stable relative path when the source has no origin remote.
  }
  const relative = path.relative(rootDir, sourceDir).split(path.sep).join('/');
  return relative.length > 0 ? relative : '.';
}

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}
function copyTreeNormalizedLf(sourceDir, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeNormalizedLf(sourcePath, targetPath);
    } else if (entry.isFile()) {
      const raw = readFileSync(sourcePath);
      let text = raw.toString("utf8");
      if (text.includes("\r\n")) {
        text = text.split("\r\n").join("\n");
      }
      writeFileSync(targetPath, text, "utf8");
    }
  }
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

function adaptPackageJson(sourcePkgPath, targetPkgPath, expectedName) {
  const pkg = JSON.parse(readFileSync(sourcePkgPath, 'utf8'));
  if (pkg.name !== expectedName) {
    throw new Error(`源包名不匹配：期望 ${expectedName}，实际 ${String(pkg.name)}`);
  }
  // H1 tests are not vendored, so a bare "vitest run" would exit non-zero.
  pkg.scripts = { ...(pkg.scripts ?? {}), test: 'vitest run --passWithNoTests' };
  writeFileSync(targetPkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
}

function copyVendorPackage(sourceRoot, targetRoot, target) {
  const sourcePkgDir = path.join(sourceRoot, ...target.sourceDir.split('/'));
  const targetPkgDir = path.join(targetRoot, ...target.targetDir.split('/'));
  const sourceSrcDir = path.join(sourcePkgDir, 'src');
  if (!existsSync(sourceSrcDir) || !statSync(sourceSrcDir).isDirectory()) {
    throw new Error(`源目录缺少 src：${sourceSrcDir}`);
  }
  if (!existsSync(path.join(sourcePkgDir, 'package.json'))) {
    throw new Error(`源目录缺少 package.json：${sourcePkgDir}`);
  }

  // Rebuild the vendor directory so deleted or renamed upstream files disappear.
  // Copy sources with LF line endings so VENDOR.json hashes are stable across
  // Windows CRLF checkouts and Linux/macOS CI (the repository stores LF via
  // .gitattributes eol=lf).
  rmSync(targetPkgDir, { recursive: true, force: true });
  mkdirSync(targetPkgDir, { recursive: true });
  copyTreeNormalizedLf(sourceSrcDir, path.join(targetPkgDir, 'src'));

  for (const entry of readdirSync(sourcePkgDir, { withFileTypes: true })) {
    if (entry.isFile() && /^tsconfig.*\.json$/.test(entry.name)) {
      cpSync(path.join(sourcePkgDir, entry.name), path.join(targetPkgDir, entry.name));
    }
  }
  adaptPackageJson(
    path.join(sourcePkgDir, 'package.json'),
    path.join(targetPkgDir, 'package.json'),
    target.packageName,
  );
}

function writeVendorManifest(targetRoot, manifest) {
  const vendorDir = path.join(targetRoot, 'vendor');
  mkdirSync(vendorDir, { recursive: true });
  const manifestPath = path.join(vendorDir, 'VENDOR.json');
  const tempPath = `${manifestPath}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  renameSync(tempPath, manifestPath);
}

function syncAgentCore(options) {
  const sourceCommit = resolveSourceCommit(options.from, options.ref);
  const sourceRepo = resolveSourceRepo(options.from, options.root);

  for (const target of VENDOR_TARGETS) {
    copyVendorPackage(options.from, options.root, target);
  }

  const files = [];
  for (const target of VENDOR_TARGETS) {
    const targetPkgDir = path.join(options.root, ...target.targetDir.split('/'));
    for (const filePath of listFilesRecursively(targetPkgDir)) {
      const relativePath = path.relative(options.root, filePath).split(path.sep).join('/');
      files.push({ path: relativePath, sha256: sha256(filePath) });
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const manifest = {
    sourceRepo,
    sourceCommit,
    syncedAt: new Date().toISOString(),
    files,
    patches: [],
  };
  writeVendorManifest(options.root, manifest);
  console.log(
    `sync-agent-core: 已同步 ${files.length} 个文件（${sourceCommit.slice(0, 7)}，来源 ${sourceRepo}）`,
  );
  return manifest;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  syncAgentCore(options);
}

try {
  main();
} catch (error) {
  console.error(`sync-agent-core 失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
