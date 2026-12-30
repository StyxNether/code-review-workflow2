import { maskSecretsInText } from '../config/key-mask.js';

export type LLMErrorCode =
  | 'auth'
  | 'rate_limit'
  | 'server'
  | 'timeout'
  | 'network'
  | 'aborted'
  | 'context_length'
  | 'invalid_request'
  | 'not_found'
  | 'config'
  | 'invalid_response'
  | 'stream_interrupted'
  | 'unknown';

export interface LLMErrorInit {
  code: LLMErrorCode;
  message: string;
  retryable: boolean;
  status?: number;
  cause?: unknown;
}

/** Unified error surfaced by the LLM layer (masks SDK/framework error types). */
export class LLMError extends Error {
  readonly code: LLMErrorCode;
  readonly retryable: boolean;
  readonly status?: number;

  constructor(init: LLMErrorInit) {
    super(init.message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = 'LLMError';
    this.code = init.code;
    this.retryable = init.retryable;
    if (init.status !== undefined) {
      this.status = init.status;
    }
  }
}

interface ErrorLike {
  name?: unknown;
  message?: unknown;
  status?: unknown;
  statusCode?: unknown;
  code?: unknown;
  type?: unknown;
  response?: { status?: unknown };
  cause?: unknown;
}

const CONTEXT_LENGTH_HINTS = [
  'context_length_exceeded',
  'context length',
  'context_length',
  'maximum context',
  'max context',
  'too many tokens',
  'reduce the length',
  'input tokens exceed',
  'exceeds the context window',
];

const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function asErrorLike(error: unknown): ErrorLike {
  return typeof error === 'object' && error !== null ? (error) : {};
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return typeof error === 'string' ? error : String(error);
}

function statusOf(error: unknown): number | undefined {
  const candidate = asErrorLike(error);
  const direct = candidate.status ?? candidate.statusCode ?? candidate.response?.status;
  if (typeof direct === 'number' && Number.isInteger(direct)) {
    return direct;
  }
  if (candidate.cause !== undefined && candidate.cause !== error) {
    return statusOf(candidate.cause);
  }
  return undefined;
}

function nameOf(error: unknown): string {
  const candidate = asErrorLike(error);
  return typeof candidate.name === 'string' ? candidate.name : '';
}

function codeOf(error: unknown): string {
  const candidate = asErrorLike(error);
  if (typeof candidate.code === 'string') {
    return candidate.code;
  }
  if (candidate.cause !== undefined && candidate.cause !== error) {
    return codeOf(candidate.cause);
  }
  return '';
}

function isTimeout(error: unknown, message: string): boolean {
  const name = nameOf(error);
  if (name === 'APIConnectionTimeoutError' || name === 'TimeoutError') {
    return true;
  }
  if (codeOf(error) === 'ETIMEDOUT') {
    return true;
  }
  return /\btimed?\s*out\b|\btimeout\b/i.test(message);
}

function isAbort(error: unknown, message: string): boolean {
  const name = nameOf(error);
  if (name === 'AbortError' || name === 'APIUserAbortError') {
    return true;
  }
  const code = codeOf(error);
  if (code === 'ABORT_ERR') {
    return true;
  }
  return /^(AbortError|Cancel)/.test(message) || /request was aborted/i.test(message);
}

function isNetwork(error: unknown, message: string): boolean {
  const name = nameOf(error);
  if (name === 'APIConnectionError' || name === 'FetchError') {
    return true;
  }
  if (NETWORK_CODES.has(codeOf(error))) {
    return true;
  }
  return /fetch failed|connection error|network error|socket hang up/i.test(message);
}

function isContextLength(message: string): boolean {
  const lower = message.toLowerCase();
  return CONTEXT_LENGTH_HINTS.some((hint) => lower.includes(hint));
}

function isQuotaExhausted(error: unknown, message: string): boolean {
  const candidate = asErrorLike(error);
  if (candidate.code === 'insufficient_quota') {
    return true;
  }
  const name = nameOf(error);
  if (name === 'InsufficientQuotaError' || name === 'RateLimitQuotaExhaustedError') {
    return true;
  }
  return /insufficient_quota|exceeded your current quota|quota exceeded/i.test(message);
}

function truncate(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Translates SDK/framework errors into LLMError with stable code/retryable
 * semantics and masked text (Design §5.2):
 * - 401/403 fail fast with key guidance;
 * - 429/5xx/timeouts/network are retryable;
 * - errors during an already-started stream are never retried.
 */
export function translateLLMError(
  error: unknown,
  options: { secrets?: readonly string[]; duringStream?: boolean } = {},
): LLMError {
  const secrets = options.secrets ?? [];
  const rawMessage = errorMessage(error);
  const maskedDetail = truncate(maskSecretsInText(rawMessage, secrets));

  if (error instanceof LLMError) {
    if (options.duringStream === true && error.retryable) {
      return new LLMError({
        code: 'stream_interrupted',
        message: `流式响应中断（不重试）：${maskSecretsInText(error.message, secrets)}`,
        retryable: false,
        cause: error,
      });
    }
    return error;
  }

  if (isAbort(error, rawMessage)) {
    return new LLMError({
      code: 'aborted',
      message: `请求已取消：${maskedDetail}`,
      retryable: false,
      cause: error,
    });
  }

  const status = statusOf(error);
  if (status === 401 || status === 403) {
    return new LLMError({
      code: 'auth',
      status,
      retryable: false,
      message:
        `认证失败（HTTP ${status}）：API key 无效、未激活或无权访问该模型，已停止重试。` +
        `请检查供应商配置中的 key 或其 API key 环境变量。详情：${maskedDetail}`,
      cause: error,
    });
  }
  if (status === 408) {
    return new LLMError({
      code: 'timeout',
      status,
      retryable: true,
      message: `模型请求超时（HTTP 408，可重试）：${maskedDetail}`,
      cause: error,
    });
  }
  if (isContextLength(rawMessage)) {
    return new LLMError({
      code: 'context_length',
      status,
      retryable: false,
      message: `请求超出模型上下文窗口：本轮内容过长，请压缩上下文或改用更大窗口的模型。详情：${maskedDetail}`,
      cause: error,
    });
  }
  if (status === 429) {
    const quotaExhausted = isQuotaExhausted(error, rawMessage);
    return new LLMError({
      code: 'rate_limit',
      status,
      retryable: !quotaExhausted,
      message: quotaExhausted
        ? `请求被限流（HTTP 429）：额度已用尽，重试无意义，请检查配额与账单。详情：${maskedDetail}`
        : `请求被限流（HTTP 429），可重试。详情：${maskedDetail}`,
      cause: error,
    });
  }
  if (status !== undefined && status >= 500) {
    return new LLMError({
      code: 'server',
      status,
      retryable: true,
      message: `模型服务端错误（HTTP ${status}），可重试。详情：${maskedDetail}`,
      cause: error,
    });
  }
  if (status === 404) {
    return new LLMError({
      code: 'not_found',
      status,
      retryable: false,
      message: `模型或接口不存在（HTTP 404）：请检查模型名与 base_url。详情：${maskedDetail}`,
      cause: error,
    });
  }
  if (status !== undefined && status >= 400) {
    return new LLMError({
      code: 'invalid_request',
      status,
      retryable: false,
      message: `模型请求被拒绝（HTTP ${status}）：${maskedDetail}`,
      cause: error,
    });
  }
  if (options.duringStream === true) {
    return new LLMError({
      code: 'stream_interrupted',
      message: `流式响应中断（不重试）：${maskedDetail}`,
      retryable: false,
      cause: error,
    });
  }
  if (isTimeout(error, rawMessage)) {
    return new LLMError({
      code: 'timeout',
      retryable: true,
      message: `模型请求超时（可重试）：${maskedDetail}`,
      cause: error,
    });
  }
  if (isNetwork(error, rawMessage)) {
    return new LLMError({
      code: 'network',
      retryable: true,
      message: `连接模型服务失败（可重试）：${maskedDetail}`,
      cause: error,
    });
  }
  return new LLMError({
    code: 'unknown',
    retryable: false,
    message: maskSecretsInText(rawMessage, secrets),
    cause: error,
  });
}
