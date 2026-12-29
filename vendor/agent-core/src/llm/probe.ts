import { maskSecretsInText } from '../config/key-mask.js';
import type { ResolvedModel } from '../config/service.js';
import { LLMError } from './errors.js';
import { createModel, PROBE_MAX_TOKENS, PROBE_TIMEOUT_MS, type LlmClientOptions } from './model.js';

export type ProbeStatus = 'ok' | 'auth' | 'timeout' | 'error';

export interface ProbeResult {
  status: ProbeStatus;
  detail: string;
  model: string;
  modelRef: string;
}

function truncateDetail(text: string, max = 200): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Connectivity self-test: sends one minimal `max_tokens=1` request with a short
 * timeout and zero retries. Never throws for request failures; returns a
 * classified status plus a short, already-masked detail.
 */
export async function probe(
  resolved: ResolvedModel,
  options: LlmClientOptions = {},
): Promise<ProbeResult> {
  const base = { model: resolved.model, modelRef: resolved.modelRef };
  if (resolved.apiKey.trim() === '') {
    return {
      ...base,
      status: 'error',
      detail: 'API key 为空：请补充 key 或设置对应供应商的 API key 环境变量。',
    };
  }
  // Probe controls max_tokens itself (1 for non-reasoning, omitted for
  // reasoning models); a preset output cap must not leak into the ping.
  const probeResolved: ResolvedModel = { ...resolved };
  delete probeResolved.maxOutputTokens;
  try {
    const model = createModel(probeResolved, {
      ...options,
      timeoutMs: options.timeoutMs ?? PROBE_TIMEOUT_MS,
      maxRetries: 0,
      // Reasoning models may reject a tiny max_tokens budget (400); omit it
      // there and keep the minimal ping prompt instead.
      ...(options.maxTokens !== undefined
        ? { maxTokens: options.maxTokens }
        : resolved.reasoning
          ? {}
          : { maxTokens: PROBE_MAX_TOKENS }),
    });
    await model.invoke([{ role: 'user', content: 'ping' }]);
    return { ...base, status: 'ok', detail: '' };
  } catch (error) {
    if (error instanceof LLMError) {
      if (error.code === 'auth') {
        return { ...base, status: 'auth', detail: truncateDetail(error.message) };
      }
      if (error.code === 'timeout' || error.code === 'network') {
        return { ...base, status: 'timeout', detail: truncateDetail(error.message) };
      }
      return { ...base, status: 'error', detail: truncateDetail(error.message) };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...base,
      status: 'error',
      detail: truncateDetail(maskSecretsInText(message, [resolved.apiKey])),
    };
  }
}
