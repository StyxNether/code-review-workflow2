import path from 'node:path';

export type PlatformName = NodeJS.Platform;

/** Returns the platform-specific path implementation used for pure checks. */
export function pathModule(platform: PlatformName = process.platform): typeof path.posix | typeof path.win32 {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** Converts Windows separators to POSIX for display and glob matching. */
export function toPosixPath(value: string): string {
  return value.replace(/\\/g, '/');
}

/** Normalizes a path for case-insensitive comparison on Windows. */
export function normalizeForCompare(value: string, platform: PlatformName = process.platform): string {
  const impl = pathModule(platform);
  let normalized = impl.normalize(value);
  if (platform === 'win32') {
    normalized = normalized.toLowerCase();
  }
  // Strip trailing separators except for filesystem roots (e.g. `C:\` or `/`).
  const root = impl.parse(normalized).root;
  while (normalized.length > root.length && (normalized.endsWith('/') || normalized.endsWith('\\'))) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/** True when `child` equals `parent` or lies beneath it (lexically). */
export function isPathInside(
  child: string,
  parent: string,
  platform: PlatformName = process.platform,
): boolean {
  const normalizedChild = normalizeForCompare(child, platform);
  const normalizedParent = normalizeForCompare(parent, platform);
  if (normalizedChild === normalizedParent) {
    return true;
  }
  const separator = platform === 'win32' ? '\\' : '/';
  const prefix = normalizedParent.endsWith(separator) ? normalizedParent : `${normalizedParent}${separator}`;
  return normalizedChild.startsWith(prefix);
}

/** True for Windows drive-relative paths such as `C:foo`. */
export function isDriveRelative(value: string): boolean {
  return /^[A-Za-z]:(?![\\/])/.test(value);
}

/** True for Windows UNC paths (`\\server\share\...` or `//server/share/...`). */
export function isUncPath(value: string): boolean {
  return /^\\\\[^\\]+\\[^\\]+/.test(value) || /^\/\/[^/]+\/[^/]+/.test(value);
}

/** True for `~` or `~/...` / `~\...` (never expanded by tools). */
export function isTildePath(value: string): boolean {
  return value === '~' || value.startsWith('~/') || value.startsWith('~\\');
}
