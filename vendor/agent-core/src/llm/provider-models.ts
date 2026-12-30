import { maskSecretsInText } from '../config/key-mask.js';
import type { ResolvedModel } from '../config/service.js';
import { validateBaseUrl } from './base-url.js';
import { LLMError, translateLLMError } from './errors.js';

export const PROVIDER_MODELS_TIMEOUT_MS = 15_000;

export interface ListProviderModelsOptions {
  /** Injected fetch implementation (fake HTTP in tests / proxy at runtime). */
  fetch?: typeof fetch;
  /** Request timeout in ms (default 15000). */
  timeoutMs?: number;
  /** External cancellation signal. */
  signal?: AbortSignal;
}

type ProviderConnection = Pick<ResolvedModel, 'baseUrl' | 'apiKey'>;

/** Reads the live abort state without TypeScript narrowing it to the initial check. */
function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function truncate(text: string, max = 200): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Builds `<base_url>/models`, tolerating trailing slashes and base paths such
 * as `/v1` (the same base_url already used for `/chat/completions`).
 */
function buildModelsUrl(baseUrl: string): string {
  const validated = validateBaseUrl(baseUrl);
  const url = new URL(validated);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/models`;
  url.hash = '';
  return url.toString();
}

function extractErrorDetail(bodyText: string): string {
  const trimmed = bodyText.trim();
  if (trimmed === '') {
    return '';
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === 'object' && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      const error = record.error;
      if (typeof error === 'string' && error.trim() !== '') {
        return error.trim();
      }
      if (typeof error === 'object' && error !== null) {
        const message = (error as Record<string, unknown>).message;
        if (typeof message === 'string' && message.trim() !== '') {
          return message.trim();
        }
      }
      const message = record.message;
      if (typeof message === 'string' && message.trim() !== '') {
        return message.trim();
      }
    }
  } catch {
    // Non-JSON error bodies are surfaced as raw text.
  }
  return trimmed;
}

/**
 * Parses OpenAI-compatible model listings: `{ data: [{ id }] }`, a top-level
 * array of entries, or a mix of strings/objects. Entries without a usable id
 * are skipped; ids are trimmed, deduplicated and sorted deterministically.
 * Returns undefined when the payload shape is not a model listing.
 */
function parseModelIds(payload: unknown): string[] | undefined {
  let entries: unknown[];
  if (Array.isArray(payload)) {
    entries = payload;
  } else if (typeof payload === 'object' && payload !== null) {
    const data = (payload as Record<string, unknown>).data;
    if (!Array.isArray(data)) {
      return undefined;
    }
    entries = data;
  } else {
    return undefined;
  }
  const ids = new Set<string>();
  for (const entry of entries) {
    let raw: string | undefined;
    if (typeof entry === 'string') {
      raw = entry;
    } else if (typeof entry === 'object' && entry !== null) {
      const id = (entry as Record<string, unknown>).id;
      if (typeof id === 'string') {
        raw = id;
      }
    }
    const trimmed = raw?.trim();
    if (trimmed !== undefined && trimmed !== '') {
      ids.add(trimmed);
    }
  }
  return [...ids].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/**
 * Fetches the provider's model directory (Design §5.1/§5.4): GET
 * `<base_url>/models` with the Bearer API key, parsing OpenAI-compatible
 * responses into a sorted, deduplicated id list. Errors are translated to
 * masked LLMError instances; the key is never logged or echoed back.
 */
export async function listProviderModels(
  resolved: ProviderConnection,
  options: ListProviderModelsOptions = {},
): Promise<string[]> {
  const apiKey = resolved.apiKey.trim();
  if (apiKey === '') {
    throw new LLMError({
      code: 'config',
      retryable: false,
      message: '未配置 API key：请先补充供应商 API key 或设置对应环境变量。',
    });
  }
  const url = buildModelsUrl(resolved.baseUrl);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new LLMError({
      code: 'config',
      retryable: false,
      message: '当前运行环境没有可用的 fetch 实现，无法查询供应商模型目录。',
    });
  }
  if (isSignalAborted(options.signal)) {
    throw new LLMError({
      code: 'aborted',
      retryable: false,
      message: '请求已取消：查询供应商模型列表被中止。',
    });
  }
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : PROVIDER_MODELS_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = (): void => {
    controller.abort();
  };
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const timeoutError = (cause?: unknown): LLMError =>
    new LLMError({
      code: 'timeout',
      retryable: true,
      message: `查询供应商模型列表超时（${String(timeoutMs)}ms）：请检查网络或 Base URL。`,
      ...(cause !== undefined ? { cause } : {}),
    });
  const abortedError = (cause?: unknown): LLMError =>
    new LLMError({
      code: 'aborted',
      retryable: false,
      message: '请求已取消：查询供应商模型列表被中止。',
      ...(cause !== undefined ? { cause } : {}),
    });

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: 'application/json',
      },
      signal: controller.signal,
    });
    let rawText: string;
    try {
      rawText = await response.text();
    } catch (error) {
      if (timedOut) {
        throw timeoutError(error);
      }
      if (isSignalAborted(options.signal)) {
        throw abortedError(error);
      }
      if (!response.ok) {
        // Status still classifies the failure when only the error body read failed.
        rawText = '';
      } else {
        throw translateLLMError(error, { secrets: [apiKey] });
      }
    }
    if (!response.ok) {
      // Extract the JSON/message from the full body before masking and
      // truncating inside translateLLMError (avoids cut-off JSON or key fragments).
      const detail = extractErrorDetail(rawText);
      const failure = Object.assign(
        new Error(detail === '' ? `HTTP ${String(response.status)}` : detail),
        { status: response.status },
      );
      throw translateLLMError(failure, { secrets: [apiKey] });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(rawText) as unknown;
    } catch {
      throw new LLMError({
        code: 'invalid_response',
        retryable: false,
        message: `供应商模型列表响应不是有效 JSON：${truncate(maskSecretsInText(rawText.trim(), [apiKey]))}`,
      });
    }
    const ids = parseModelIds(payload);
    if (ids === undefined) {
      throw new LLMError({
        code: 'invalid_response',
        retryable: false,
        message: '供应商模型列表响应格式无法解析：期望 { "data": [{ "id": "..." }] } 或模型数组。',
      });
    }
    return ids;
  } catch (error) {
    if (error instanceof LLMError) {
      throw error;
    }
    if (timedOut) {
      throw timeoutError(error);
    }
    if (isSignalAborted(options.signal)) {
      throw abortedError(error);
    }
    throw translateLLMError(error, { secrets: [apiKey] });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
