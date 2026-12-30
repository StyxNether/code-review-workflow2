import { existsSync, realpathSync, statSync } from 'node:fs';
import { isCredentialPath } from './credentials.js';
import {
  isDriveRelative,
  isPathInside,
  isTildePath,
  normalizeForCompare,
  pathModule,
  toPosixPath,
  type PlatformName,
} from './path-utils.js';

export type WorkspaceErrorCode = 'invalid_root' | 'invalid_path' | 'not_found';

/** Workspace configuration or path resolution failure. */
export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;

  constructor(message: string, code: WorkspaceErrorCode = 'invalid_path', options?: ErrorOptions) {
    super(message, options);
    this.name = 'WorkspaceError';
    this.code = code;
  }
}

export type OutsideReason = 'tilde' | 'drive_relative' | 'outside' | 'symlink_escape';

export interface ResolvedWorkspacePath {
  input: string;
  /** Lexically normalized absolute path. */
  absolutePath: string;
  /** Real path (symlinks/junctions resolved; missing tails appended). */
  realPath: string;
  /** POSIX path relative to the workspace root when inside; empty otherwise. */
  relativePath: string;
  insideWorkspace: boolean;
  outsideReason?: OutsideReason;
  credential: boolean;
  /** True for data directories and protected app paths (hard deny). */
  denied: boolean;
  denyReason?: string;
  exists: boolean;
  isDirectory: boolean;
}

export interface WorkspaceOptions {
  /** Workspace root directory (absolute). */
  root: string;
  /** Injected data directory (hard-denied for all tools). */
  dataDir?: string;
  /** Injected app home (hard-denied; defaults to dataDir). */
  appHome?: string;
  /** Additional hard-denied directories (e.g. legacy `~/.cra`). */
  deniedDirs?: readonly string[];
  /** Extra credential glob patterns (optional core API; not exposed in Settings v1). */
  credentialPatterns?: readonly string[];
  /** Platform override for tests (default `process.platform`). */
  platform?: PlatformName;
  /** Injectable realpath resolver (tests). */
  realpath?: (target: string) => string;
  /** Injectable existence check (tests). */
  exists?: (target: string) => boolean;
}

export interface Workspace {
  readonly root: string;
  readonly rootReal: string;
  readonly dataDir?: string;
  readonly platform: PlatformName;
  resolve(input: string): ResolvedWorkspacePath;
  toRelative(absolutePath: string): string;
  isInside(absolutePath: string): boolean;
  isDenied(absolutePath: string): boolean;
  isCredential(absolutePath: string): boolean;
}

const PROTECTED_DIR_NAMES = new Set(['.cra2', '.crw2', '.cra']);

function defaultRealpath(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return realpathSync(target);
  }
}

/**
 * Resolves the real path of a possibly-missing path by walking up to an
 * existing ancestor. Throws when an existing path/ancestor cannot be resolved
 * so callers fail closed instead of trusting the lexical path.
 */
function resolveRealPath(
  absolutePath: string,
  platform: PlatformName,
  realpath: (target: string) => string,
  exists: (target: string) => boolean,
): string {
  const impl = pathModule(platform);
  if (exists(absolutePath)) {
    return realpath(absolutePath);
  }
  const tail: string[] = [];
  let current = absolutePath;
  for (let depth = 0; depth < 256; depth += 1) {
    const parent = impl.dirname(current);
    if (parent === current) {
      break;
    }
    tail.unshift(impl.basename(current));
    current = parent;
    if (exists(current)) {
      return impl.join(realpath(current), ...tail);
    }
  }
  return absolutePath;
}

function hasProtectedSegment(target: string, platform: PlatformName): boolean {
  const segments = target.split(/[\\/]+/).filter((segment) => segment !== '');
  for (const segment of segments) {
    const lower = platform === 'win32' ? segment.toLowerCase() : segment;
    if (PROTECTED_DIR_NAMES.has(lower)) {
      return true;
    }
  }
  return false;
}

/**
 * Creates the workspace path-safety boundary: realpath normalization, Windows
 * case-insensitive/UNC comparison, symlink/junction containment, credential
 * classification and data-directory hard denies.
 */
export function createWorkspace(options: WorkspaceOptions): Workspace {
  const platform = options.platform ?? process.platform;
  const impl = pathModule(platform);
  const rawRoot = options.root?.trim() ?? '';
  if (rawRoot === '' || !impl.isAbsolute(rawRoot)) {
    throw new WorkspaceError(`工作区根目录必须是绝对路径，得到：${options.root}`, 'invalid_root');
  }
  const root = impl.resolve(rawRoot);
  const exists = options.exists ?? existsSync;
  const realpath = options.realpath ?? defaultRealpath;
  if (!exists(root)) {
    throw new WorkspaceError(`工作区根目录不存在：${root}`, 'invalid_root');
  }
  let rootReal: string;
  try {
    rootReal = realpath(root);
  } catch (error) {
    throw new WorkspaceError(
      `无法解析工作区根目录：${root}（${error instanceof Error ? error.message : String(error)}）`,
      'invalid_root',
      { cause: error },
    );
  }

  const deniedDirs: string[] = [];
  const deniedRealDirs: string[] = [];
  for (const candidate of [options.dataDir, options.appHome, ...(options.deniedDirs ?? [])]) {
    if (candidate !== undefined && candidate.trim() !== '' && impl.isAbsolute(candidate)) {
      const resolvedDenied = impl.resolve(candidate);
      deniedDirs.push(resolvedDenied);
      if (exists(resolvedDenied)) {
        try {
          deniedRealDirs.push(realpath(resolvedDenied));
        } catch {
          // Lexical denial still applies when realpath is unavailable.
        }
      }
    }
  }

  function isDeniedPath(absolutePath: string, realPath: string): string | undefined {
    for (const denied of deniedDirs) {
      if (isPathInside(absolutePath, denied, platform) || isPathInside(realPath, denied, platform)) {
        return `数据目录禁止访问：${denied}`;
      }
    }
    for (const denied of deniedRealDirs) {
      if (isPathInside(absolutePath, denied, platform) || isPathInside(realPath, denied, platform)) {
        return `数据目录禁止访问：${denied}`;
      }
    }
    if (hasProtectedSegment(absolutePath, platform) || hasProtectedSegment(realPath, platform)) {
      return '数据目录禁止访问（.cra2/.crw2/.cra）';
    }
    return undefined;
  }

  function relativeIfInside(absolutePath: string): string {
    const base = isPathInside(absolutePath, rootReal, platform) ? rootReal : root;
    if (!isPathInside(absolutePath, base, platform)) {
      return '';
    }
    const relative = impl.relative(base, absolutePath);
    return relative === '' ? '' : toPosixPath(relative);
  }

  function resolve(input: string): ResolvedWorkspacePath {
    if (typeof input !== 'string' || input.trim() === '') {
      throw new WorkspaceError('路径不能为空', 'invalid_path');
    }
    if (input.includes('\u0000')) {
      throw new WorkspaceError('路径包含非法空字节', 'invalid_path');
    }
    if (isTildePath(input)) {
      const protectedTilde = hasProtectedSegment(input, platform);
      return {
        input,
        absolutePath: input,
        realPath: input,
        relativePath: '',
        insideWorkspace: false,
        outsideReason: 'tilde',
        credential: isCredentialPath(input, { extraPatterns: options.credentialPatterns }),
        denied: protectedTilde,
        ...(protectedTilde ? { denyReason: '数据目录禁止访问（.cra2/.crw2/.cra）' } : {}),
        exists: false,
        isDirectory: false,
      };
    }
    if (platform === 'win32' && isDriveRelative(input)) {
      return {
        input,
        absolutePath: input,
        realPath: input,
        relativePath: '',
        insideWorkspace: false,
        outsideReason: 'drive_relative',
        credential: isCredentialPath(input, { extraPatterns: options.credentialPatterns }),
        denied: false,
        exists: false,
        isDirectory: false,
      };
    }
    const absolutePath = impl.isAbsolute(input) ? impl.resolve(input) : impl.resolve(root, input);
    let realPath: string;
    try {
      realPath = resolveRealPath(absolutePath, platform, realpath, exists);
    } catch (error) {
      // Fail closed: an unresolvable real path (e.g. broken/inaccessible
      // symlink) must never be treated as inside the workspace.
      return {
        input,
        absolutePath,
        realPath: '',
        relativePath: '',
        insideWorkspace: false,
        outsideReason: 'outside',
        credential: isCredentialPath(input, { extraPatterns: options.credentialPatterns }),
        denied: true,
        denyReason: `无法解析路径的真实路径（拒绝访问）：${error instanceof Error ? error.message : String(error)}`,
        exists: false,
        isDirectory: false,
      };
    }
    const lexicalInside =
      isPathInside(absolutePath, root, platform) || isPathInside(absolutePath, rootReal, platform);
    const realInside =
      isPathInside(realPath, rootReal, platform) || isPathInside(realPath, root, platform);
    const insideWorkspace = lexicalInside && realInside;
    let outsideReason: OutsideReason | undefined;
    if (!insideWorkspace) {
      outsideReason = lexicalInside ? 'symlink_escape' : 'outside';
    }
    const relativePath = insideWorkspace ? relativeIfInside(realPath) || relativeIfInside(absolutePath) : '';
    const denyReason = isDeniedPath(absolutePath, realPath);
    const credentialTarget = insideWorkspace
      ? relativePath || impl.basename(realPath)
      : `${toPosixPath(absolutePath)}`;
    const credentialPatterns = { extraPatterns: options.credentialPatterns };
    const credential =
      isCredentialPath(credentialTarget, credentialPatterns) ||
      isCredentialPath(toPosixPath(absolutePath), credentialPatterns) ||
      isCredentialPath(toPosixPath(realPath), credentialPatterns);
    let fileExists = false;
    let isDirectory = false;
    if (exists(absolutePath)) {
      fileExists = true;
      try {
        isDirectory = statSync(absolutePath).isDirectory();
      } catch {
        isDirectory = false;
      }
    }
    return {
      input,
      absolutePath,
      realPath,
      relativePath,
      insideWorkspace,
      ...(outsideReason !== undefined ? { outsideReason } : {}),
      credential,
      denied: denyReason !== undefined,
      ...(denyReason !== undefined ? { denyReason } : {}),
      exists: fileExists,
      isDirectory,
    };
  }

  return {
    root,
    rootReal,
    ...(options.dataDir !== undefined ? { dataDir: impl.resolve(options.dataDir) } : {}),
    platform,
    resolve,
    toRelative(absolutePath: string): string {
      const resolved = impl.isAbsolute(absolutePath) ? impl.resolve(absolutePath) : absolutePath;
      const relative = relativeIfInside(resolved);
      return relative === '' && normalizeForCompare(resolved, platform) !== normalizeForCompare(rootReal, platform)
        ? toPosixPath(resolved)
        : relative;
    },
    isInside(absolutePath: string): boolean {
      const resolved = impl.isAbsolute(absolutePath) ? impl.resolve(absolutePath) : impl.resolve(root, absolutePath);
      try {
        const real = resolveRealPath(resolved, platform, realpath, exists);
        return (
          (isPathInside(resolved, root, platform) || isPathInside(resolved, rootReal, platform)) &&
          (isPathInside(real, rootReal, platform) || isPathInside(real, root, platform))
        );
      } catch {
        return false;
      }
    },
    isDenied(absolutePath: string): boolean {
      const resolved = impl.isAbsolute(absolutePath) ? impl.resolve(absolutePath) : impl.resolve(root, absolutePath);
      try {
        const real = resolveRealPath(resolved, platform, realpath, exists);
        return isDeniedPath(resolved, real) !== undefined;
      } catch {
        return true;
      }
    },
    isCredential(absolutePath: string): boolean {
      const resolved = impl.isAbsolute(absolutePath) ? impl.resolve(absolutePath) : impl.resolve(root, absolutePath);
      const relative = relativeIfInside(resolved);
      return (
        isCredentialPath(relative || toPosixPath(resolved), {
          extraPatterns: options.credentialPatterns,
        }) ||
        isCredentialPath(toPosixPath(resolved), { extraPatterns: options.credentialPatterns })
      );
    },
  };
}
