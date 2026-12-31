import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_WEB_DIST = fileURLToPath(new URL('../../web/dist', import.meta.url));

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

export function defaultWebDistDir(): string {
  return DEFAULT_WEB_DIST;
}

async function fileResponse(
  filePath: string,
  headers: Record<string, string> = {},
): Promise<Response | undefined> {
  try {
    const body = await readFile(filePath);
    const type = MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': type,
        'Content-Length': String(body.byteLength),
        ...headers,
      },
    });
  } catch {
    return undefined;
  }
}

async function isReadableFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

/**
 * Serves the built React SPA from `webDistDir` with an index.html fallback for
 * client-side routes. Returns undefined when the request should fall through
 * to the API 404 handler. All filesystem failures are contained so a missing
 * or unreadable asset/index never escapes as an unhandled 500.
 */
export async function serveWebAsset(
  webDistDir: string | undefined,
  pathname: string,
): Promise<Response | undefined> {
  try {
    const distDir = path.resolve(webDistDir ?? DEFAULT_WEB_DIST);
    const indexPath = path.join(distDir, 'index.html');
    if (!(await isReadableFile(indexPath))) return undefined;
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return undefined;
    }
    if (decoded.includes('\0') || decoded.includes('\\')) return undefined;
    if (decoded !== '/' && decoded.endsWith('/')) decoded = `${decoded}index.html`;
    const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    if (relative.split('/').includes('..')) return undefined;
    const candidate = path.resolve(distDir, relative);
    const distRoot = `${distDir}${path.sep}`;
    if (candidate !== indexPath && !candidate.startsWith(distRoot)) return undefined;
    if (relative === 'index.html' || !path.extname(relative)) {
      return fileResponse(indexPath, { 'Cache-Control': 'no-cache' });
    }
    if (!(await isReadableFile(candidate))) return undefined;
    const cacheControl = relative.startsWith('assets/')
      ? 'public, max-age=31536000, immutable'
      : 'no-cache';
    return fileResponse(candidate, { 'Cache-Control': cacheControl });
  } catch {
    return undefined;
  }
}
