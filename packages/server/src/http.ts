import { timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import type { z } from 'zod';
import { ApiError } from './errors.js';

export const SESSION_COOKIE = 'crw2_session';

export const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': CSP_HEADER,
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

const MAX_BODY_BYTES = 2 * 1024 * 1024;

export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (header === undefined) return result;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name !== '') {
      try {
        result[name] = decodeURIComponent(value);
      } catch {
        result[name] = value;
      }
    }
  }
  return result;
}

function tokenEquals(candidate: string, expected: string): boolean {
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function isAuthenticated(c: Context, token: string): boolean {
  const authorization = c.req.header('authorization');
  if (authorization !== undefined) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match?.[1] !== undefined && tokenEquals(match[1].trim(), token)) {
      return true;
    }
  }
  const cookies = parseCookies(c.req.header('cookie'));
  const cookieValue = cookies[SESSION_COOKIE];
  return cookieValue !== undefined && tokenEquals(cookieValue, token);
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

export function isAllowedHostHeader(hostHeader: string | undefined): boolean {
  if (hostHeader === undefined) return true;
  if (hostHeader.trim() === '') return false;
  try {
    const url = new URL(`http://${hostHeader}`);
    return isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

export function isAllowedOrigin(origin: string | undefined, requestUrl: string): boolean {
  if (origin === undefined || origin.trim() === '') return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (!isLoopbackHostname(parsed.hostname)) return false;
  const originPort = parsed.port === '' ? (parsed.protocol === 'https:' ? '443' : '80') : parsed.port;
  let requestUrlParsed: URL;
  try {
    requestUrlParsed = new URL(requestUrl);
  } catch {
    return false;
  }
  if (requestUrlParsed.port !== '') {
    return originPort === requestUrlParsed.port;
  }
  return originPort === (requestUrlParsed.protocol === 'https:' ? '443' : '80');
}

export function setSessionCookie(c: Context, token: string): void {
  c.header(
    'Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`,
  );
}

export function requireParam(c: Context, name: string): string {
  const value = c.req.param(name);
  if (value === undefined || value === '') {
    throw new ApiError(400, 'bad_request', `缺少路径参数：${name}`);
  }
  return value;
}

export function parseWith<T>(
  schema: z.ZodType<T>,
  data: unknown,
  message = '请求参数校验失败',
): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new ApiError(422, 'validation_failed', message, {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    });
  }
  return parsed.data;
}

export async function readJsonBody(
  c: Context,
  options: { allowEmpty?: boolean } = {},
): Promise<unknown> {
  const contentLength = c.req.header('content-length');
  if (contentLength !== undefined) {
    const trimmed = contentLength.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new ApiError(400, 'bad_request', 'Content-Length 头无效');
    }
    const length = Number(trimmed);
    if (!Number.isSafeInteger(length)) {
      throw new ApiError(400, 'bad_request', 'Content-Length 头无效');
    }
    if (length > MAX_BODY_BYTES) {
      throw new ApiError(413, 'bad_request', '请求体过大');
    }
  }
  // Count bytes while streaming: Content-Length may be missing or forged, and
  // buffering an unbounded body (e.g. unauthenticated /api/auth/session) would
  // let a small request exhaust memory.
  const stream = c.req.raw.body;
  let text = '';
  if (stream !== null) {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        total += value.byteLength;
        if (total > MAX_BODY_BYTES) {
          try {
            await reader.cancel();
          } catch {
            // Best-effort cancel of the oversized request stream.
          }
          throw new ApiError(413, 'bad_request', '请求体过大');
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(400, 'bad_request', '读取请求体失败');
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Reader already released/cancelled.
      }
    }
    text = Buffer.concat(chunks).toString('utf8');
  }
  if (text.trim() === '') {
    if (options.allowEmpty === true) return {};
    throw new ApiError(400, 'bad_request', '请求体不能为空');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError(400, 'bad_request', '请求体不是合法的 JSON');
  }
}

export function parseQueryInt(
  value: string | undefined,
  name: string,
  options: { readonly min?: number } = {},
): number | undefined {
  if (value === undefined || value === '') return undefined;
  const min = options.min ?? 0;
  const pattern = min < 0 ? /^-?\d+$/ : /^\d+$/;
  if (!pattern.test(value)) {
    throw new ApiError(
      400,
      'bad_request',
      min < 0 ? `查询参数 ${name} 必须是不小于 ${min} 的整数` : `查询参数 ${name} 必须是非负整数`,
    );
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new ApiError(
      400,
      'bad_request',
      min < 0 ? `查询参数 ${name} 必须是不小于 ${min} 的整数` : `查询参数 ${name} 超出范围`,
    );
  }
  return parsed;
}
