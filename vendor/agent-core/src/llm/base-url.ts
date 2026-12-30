import { LLMError } from './errors.js';

/**
 * Validates an OpenAI-compatible http(s) base URL (trimmed) or throws an
 * LLMError with code `config` before any network call is attempted.
 */
export function validateBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (trimmed === '') {
    throw new LLMError({
      code: 'config',
      retryable: false,
      message: '未配置 base_url：请在供应商配置中补充有效的 http(s) 接入点。',
    });
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('unsupported protocol');
    }
  } catch (error) {
    throw new LLMError({
      code: 'config',
      retryable: false,
      message: `base_url 不是有效的 http(s) 地址：${trimmed}`,
      cause: error,
    });
  }
  return trimmed;
}
