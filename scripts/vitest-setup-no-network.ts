import { afterAll, beforeAll } from 'vitest';

/**
 * Shared Vitest setup: blocks real outbound network calls from Node test
 * workers. Loopback URLs stay allowed for local HTTP fixtures; LLM/providers
 * must be mocked (ScriptedChatModel / fake port / injected fetch).
 */
const originalFetch = globalThis.fetch;
let installed = false;

function isLoopback(target: string): boolean {
  try {
    const url = new URL(target, 'http://127.0.0.1');
    return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1';
  } catch {
    return false;
  }
}

beforeAll(() => {
  if (typeof originalFetch !== 'function' || installed) return;
  installed = true;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const target =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : typeof input === 'object' && input !== null && 'url' in input
            ? String(input.url)
            : String(input);
    if (isLoopback(target)) {
      return originalFetch(input, init);
    }
    return Promise.reject(new Error(`测试禁止真实网络请求：${target}`));
  }) as typeof fetch;
});

afterAll(() => {
  if (installed && typeof originalFetch === 'function') {
    globalThis.fetch = originalFetch;
    installed = false;
  }
});
