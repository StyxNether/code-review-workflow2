import { toPosixPath } from './path-utils.js';

/** Directory names whose contents are always treated as credential-class. */
export const CREDENTIAL_DIRECTORIES: readonly string[] = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
];

/** Exact basenames treated as credential-class. */
export const CREDENTIAL_BASENAMES: readonly string[] = [
  '.env',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.pypirc',
  '.htpasswd',
  '.pgpass',
];

/** Basename prefixes treated as credential-class. */
export const CREDENTIAL_BASENAME_PREFIXES: readonly string[] = [
  '.env.',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'credentials',
];

/** Basename suffixes treated as credential-class. */
export const CREDENTIAL_BASENAME_SUFFIXES: readonly string[] = [
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.ppk',
  '.kdbx',
];

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

export interface CredentialCheckOptions {
  /** Extra glob patterns (relative POSIX path or basename) from settings. */
  extraPatterns?: readonly string[];
}

/**
 * Conservative credential-path classifier (Design §6.2). Matching is based on
 * path segments and basename patterns so hidden files like `.github/` remain
 * visible while `.env`, `*.pem`, `.ssh/`, `.aws/` etc. require approval.
 */
function normalizeCredentialSegment(segment: string): string {
  const lower = segment.toLowerCase();
  // Windows alternate data streams (`.env:$DATA`) and trailing dots/spaces
  // (`.env ` / `.env.`) resolve to the same file; normalize before matching.
  const colon = lower.indexOf(':');
  const withoutAds = colon >= 0 ? lower.slice(0, colon) : lower;
  return withoutAds.replace(/[. ]+$/g, '');
}

export function isCredentialPath(inputPath: string, options: CredentialCheckOptions = {}): boolean {
  const posix = toPosixPath(inputPath).replace(/^\.\//, '');
  const segments = posix.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0) {
    return false;
  }
  const lowerSegments = segments.map(normalizeCredentialSegment);
  for (const directory of CREDENTIAL_DIRECTORIES) {
    if (lowerSegments.includes(directory)) {
      return true;
    }
  }
  const basename = lowerSegments[lowerSegments.length - 1] ?? '';
  if (CREDENTIAL_BASENAMES.includes(basename)) {
    return true;
  }
  if (CREDENTIAL_BASENAME_PREFIXES.some((prefix) => basename.startsWith(prefix))) {
    return true;
  }
  if (CREDENTIAL_BASENAME_SUFFIXES.some((suffix) => basename.endsWith(suffix))) {
    return true;
  }
  if (options.extraPatterns !== undefined && options.extraPatterns.length > 0) {
    const normalizedPosix = lowerSegments.join('/');
    for (const pattern of options.extraPatterns) {
      const regex = globToRegExp(toPosixPath(pattern));
      if (regex.test(posix) || regex.test(normalizedPosix) || regex.test(basename)) {
        return true;
      }
    }
  }
  return false;
}
