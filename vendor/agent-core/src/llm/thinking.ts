import { KNOWN_THINKING_LEVELS } from '@cra2/protocol';

export class ThinkingLevelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ThinkingLevelError';
  }
}

const BUDGET_PREFIX = 'budget:';

function isAsciiPositiveInt(text: string): boolean {
  return /^[0-9]+$/.test(text) && Number.parseInt(text, 10) >= 1;
}

export function isBudgetLevel(name: string): boolean {
  const stripped = name.trim();
  if (!stripped.startsWith(BUDGET_PREFIX)) {
    return false;
  }
  return isAsciiPositiveInt(stripped.slice(BUDGET_PREFIX.length));
}

export function isKnownThinkingLevel(name: string): boolean {
  const stripped = name.trim();
  if (stripped === '') {
    return false;
  }
  return (
    (KNOWN_THINKING_LEVELS as readonly string[]).includes(stripped) || isBudgetLevel(stripped)
  );
}

/** Request fields that unknown custom thinking selectors must never override. */
const RESERVED_REQUEST_KEYS = new Set([
  'model',
  'messages',
  'stream',
  'stream_options',
  'temperature',
  'top_p',
  'top_k',
  'max_tokens',
  'max_completion_tokens',
  'n',
  'stop',
  'stop_sequences',
  'tools',
  'tool_choice',
  'tool_calls',
  'parallel_tool_calls',
  'response_format',
  'seed',
  'user',
  'functions',
  'function_call',
  'presence_penalty',
  'frequency_penalty',
  'logit_bias',
  'logprobs',
  'top_logprobs',
  'reasoning_effort',
  'thinking',
  'enable_thinking',
  'thinking_budget',
  'extra_body',
  'modalities',
  'audio',
  'service_tier',
  'verbosity',
  'prompt_cache_key',
  'prompt_cache_retention',
  'prompt_cache_options',
]);

/**
 * Maps a thinking selector to non-standard OpenAI-compatible request body
 * fields (Design §5.2 / old thinking.py semantics).
 *
 * The Python SDK's `extra_body` is a merge instruction; on the wire these
 * fields are top-level JSON body properties (e.g. `thinking`, `enable_thinking`,
 * `thinking_budget`, `reasoning_effort`) and are sent via LangChain's
 * `modelKwargs` (which ChatOpenAI spreads into request params).
 */
export function resolveThinkingParams(level: string): Record<string, unknown> {
  const name = level.trim();
  if (name === '') {
    throw new ThinkingLevelError(`思考挡位不能为空；可用挡位：${KNOWN_THINKING_LEVELS.join(' / ')} / budget:<n>`);
  }
  if (name.startsWith(BUDGET_PREFIX)) {
    const digits = name.slice(BUDGET_PREFIX.length);
    if (!isAsciiPositiveInt(digits)) {
      throw new ThinkingLevelError(`budget 挡位必须形如 budget:<正整数>，得到：${level}`);
    }
    return { thinking_budget: Number.parseInt(digits, 10) };
  }
  if (name === 'off' || name === 'disabled') {
    return { thinking: { type: 'disabled' } };
  }
  if (name === 'on') {
    return { thinking: { type: 'enabled' } };
  }
  if (name === 'none') {
    return { reasoning_effort: 'none' };
  }
  if (name === 'minimal' || name === 'low' || name === 'medium' || name === 'high') {
    return { reasoning_effort: name };
  }
  if (name === 'max') {
    return { reasoning_effort: 'high', thinking: { type: 'enabled' } };
  }
  if (name === 'enabled') {
    return { enable_thinking: true };
  }
  if (name === 'enable-off') {
    return { enable_thinking: false };
  }
  if (RESERVED_REQUEST_KEYS.has(name.toLowerCase())) {
    throw new ThinkingLevelError(
      `未知思考挡位 "${name}" 与请求保留字段冲突，拒绝透传；可用挡位：${KNOWN_THINKING_LEVELS.join(' / ')} / budget:<n>`,
    );
  }
  return { [name]: true };
}
