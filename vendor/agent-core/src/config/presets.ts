import { createHash } from 'node:crypto';
import { ProviderPresetSchema, type ProviderPreset, type ProviderPresetModel } from '@cra2/protocol';
import { DEFAULT_ENV_PREFIX, legacyEnvPrefix } from './paths.js';

const ALWAYS_ON_THINKING_NOTE = '思考不可关闭（always-on）：该模型不提供关闭思考的参数';
const OPENAI_NONE_NOTE = '支持 reasoning_effort=none 的模型可按需关闭思考';
const OPENAI_O_SERIES_NOTE = 'o 系列不支持 reasoning_effort=none，未预填 none';
const REFERENCE_NOTE =
  '模型参数（context_window / max_output_tokens / 能力标记）为可编辑参考值，取自供应商 /models 或 ZCode 内置目录快照；以供应商实际能力为准。';

/**
 * Built-in provider presets (Design §5.4). Provider URLs, model lists and
 * model metadata (context window / max output / capabilities) are editable
 * hints for onboarding/settings; model names may drift over time and
 * `config test` remains the source of truth at runtime.
 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = ProviderPresetSchema.array().parse([
  {
    id: 'deepseek',
    name: 'DeepSeek',
    base_url: 'https://api.deepseek.com',
    env_var: 'CRA2_DEEPSEEK_API_KEY',
    description: 'DeepSeek 官方 OpenAI 兼容 API（默认预设）',
    api_key_url: 'https://platform.deepseek.com/api_keys',
    models: [
      {
        name: 'deepseek-flash',
        thinking: { selected: 'off', levels: ['off', 'none', 'low', 'high', 'max'] },
        context_window: 1_048_576,
        max_output_tokens: 393_216,
        supports_tools: true,
        supports_vision: true,
      },
      {
        name: 'deepseek-v4-pro',
        thinking: { selected: 'off', levels: ['off', 'none', 'low', 'high', 'max'] },
        context_window: 1_048_576,
        max_output_tokens: 393_216,
        supports_tools: true,
        supports_vision: false,
      },
    ],
  },
  {
    id: 'kimi',
    name: 'Kimi',
    base_url: 'https://api.moonshot.cn/v1',
    env_var: 'CRA2_MOONSHOT_API_KEY',
    description: 'Kimi / Moonshot 官方 OpenAI 兼容 API',
    api_key_url: 'https://platform.moonshot.cn/console/api-keys',
    models: [
      {
        name: 'kimi-k3',
        thinking: { selected: 'high', levels: ['low', 'high', 'max'] },
        thinking_note: '思考不可关闭（always-on，仅支持 reasoning_effort：low/high/max）',
        context_window: 1_048_576,
        max_output_tokens: 131_072,
        supports_tools: true,
        supports_vision: true,
      },
      {
        name: 'kimi-k2.6',
        thinking: { selected: 'off', levels: ['off', 'on'] },
        context_window: 262_144,
        max_output_tokens: 98_304,
        supports_tools: true,
        supports_vision: true,
      },
    ],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    base_url: 'https://api.openai.com/v1',
    env_var: 'CRA2_OPENAI_API_KEY',
    description: 'OpenAI 官方 API（OpenAI 兼容）',
    api_key_url: 'https://platform.openai.com/api-keys',
    models: [
      {
        name: 'gpt-6-astra',
        thinking: { selected: 'low', levels: ['low', 'medium', 'high', 'max'] },
        thinking_note: OPENAI_NONE_NOTE,
        context_window: 1_050_000,
        max_output_tokens: 128_000,
        supports_tools: true,
        supports_vision: true,
      },
      {
        name: 'gpt-6-luna',
        thinking: { selected: 'none', levels: ['none', 'low', 'medium', 'high', 'max'] },
        thinking_note: OPENAI_NONE_NOTE,
        context_window: 1_050_000,
        max_output_tokens: 128_000,
        supports_tools: true,
        supports_vision: true,
      },
      {
        name: 'gpt-5',
        thinking: { selected: 'none', levels: ['none', 'low', 'medium', 'high'] },
        thinking_note: OPENAI_NONE_NOTE,
        context_window: 400_000,
        max_output_tokens: 128_000,
        supports_tools: true,
        supports_vision: true,
      },
      {
        name: 'o3',
        thinking: { selected: 'medium', levels: ['low', 'medium', 'high'] },
        thinking_note: OPENAI_O_SERIES_NOTE,
        context_window: 200_000,
        max_output_tokens: 100_000,
        supports_tools: true,
        supports_vision: true,
      },
      {
        name: 'o4-mini',
        thinking: { selected: 'medium', levels: ['low', 'medium', 'high'] },
        thinking_note: OPENAI_O_SERIES_NOTE,
        context_window: 200_000,
        max_output_tokens: 100_000,
        supports_tools: true,
        supports_vision: true,
      },
    ],
  },
  {
    id: 'dashscope',
    name: '阿里云百炼',
    base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    env_var: 'CRA2_DASHSCOPE_API_KEY',
    description: '阿里云百炼 Model Studio（OpenAI 兼容模式）',
    api_key_url: 'https://bailian.console.aliyun.com/',
    models: [
      {
        name: 'qwen3.8-max',
        thinking: { selected: 'enable-off', levels: ['enabled', 'enable-off'] },
        context_window: 1_000_000,
        max_output_tokens: 131_072,
        supports_tools: true,
        supports_vision: true,
      },
      {
        name: 'qwen3.8-flash',
        thinking: { selected: 'enable-off', levels: ['enabled', 'enable-off'] },
        context_window: 1_000_000,
        max_output_tokens: 131_072,
        supports_tools: true,
        supports_vision: true,
      },
      {
        name: 'qwen3-max',
        thinking: { selected: 'enable-off', levels: ['enabled', 'enable-off'] },
        supports_tools: true,
        supports_vision: true,
      },
      {
        name: 'qwen-plus',
        thinking: { selected: 'enable-off', levels: ['enabled', 'enable-off'] },
        supports_tools: true,
      },
      {
        name: 'qwen-flash',
        thinking: { selected: 'enable-off', levels: ['enabled', 'enable-off'] },
        supports_tools: true,
      },
    ],
  },
  {
    id: 'zai-coding',
    name: 'Z.ai Coding',
    base_url: 'https://api.z.ai/api/coding/paas/v4',
    env_var: 'CRA2_ZAI_API_KEY',
    description: 'Z.ai Coding Plan（OpenAI 兼容接入点）',
    api_key_url: 'https://z.ai/manage-apikey/apikey-list',
    thinking_note: ALWAYS_ON_THINKING_NOTE,
    models: [
      {
        name: 'glm-5.3',
        thinking_note: ALWAYS_ON_THINKING_NOTE,
        context_window: 1_000_000,
        max_output_tokens: 131_072,
        supports_tools: true,
        supports_vision: false,
      },
      {
        name: 'glm-5.3-flash',
        thinking_note: ALWAYS_ON_THINKING_NOTE,
        context_window: 1_000_000,
        max_output_tokens: 131_072,
        supports_tools: true,
        supports_vision: true,
      },
    ],
  },
  {
    id: 'zai-api',
    name: 'Z.ai API',
    base_url: 'https://api.z.ai/api/paas/v4',
    env_var: 'CRA2_ZAI_API_KEY',
    description: 'Z.ai 通用 API（OpenAI 兼容接入点）',
    api_key_url: 'https://z.ai/manage-apikey/apikey-list',
    thinking_note: ALWAYS_ON_THINKING_NOTE,
    models: [
      {
        name: 'glm-5.3',
        thinking_note: ALWAYS_ON_THINKING_NOTE,
        context_window: 1_000_000,
        max_output_tokens: 131_072,
        supports_tools: true,
        supports_vision: false,
      },
      {
        name: 'glm-5.3-flash',
        thinking_note: ALWAYS_ON_THINKING_NOTE,
        context_window: 1_000_000,
        max_output_tokens: 131_072,
        supports_tools: true,
        supports_vision: true,
      },
    ],
  },
  {
    id: 'bigmodel-coding',
    name: 'BigModel Coding',
    base_url: 'https://open.bigmodel.cn/api/coding/paas/v4',
    env_var: 'CRA2_ZHIPUAI_API_KEY',
    description: 'BigModel Coding Plan（OpenAI 兼容接入点）',
    api_key_url: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys',
    thinking_note: ALWAYS_ON_THINKING_NOTE,
    models: [
      {
        name: 'glm-5.3',
        thinking_note: ALWAYS_ON_THINKING_NOTE,
        context_window: 1_000_000,
        max_output_tokens: 131_072,
        supports_tools: true,
        supports_vision: false,
      },
      {
        name: 'glm-5.3-flash',
        thinking_note: ALWAYS_ON_THINKING_NOTE,
        context_window: 1_000_000,
        max_output_tokens: 131_072,
        supports_tools: true,
        supports_vision: true,
      },
    ],
  },
  {
    id: 'bigmodel-api',
    name: 'BigModel API',
    base_url: 'https://open.bigmodel.cn/api/paas/v4',
    env_var: 'CRA2_ZHIPUAI_API_KEY',
    description: 'BigModel 通用 API（OpenAI 兼容接入点）',
    api_key_url: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys',
    thinking_note: ALWAYS_ON_THINKING_NOTE,
    models: [
      {
        name: 'glm-5.3',
        thinking_note: ALWAYS_ON_THINKING_NOTE,
        context_window: 1_000_000,
        max_output_tokens: 131_072,
        supports_tools: true,
        supports_vision: false,
      },
      {
        name: 'glm-5.3-flash',
        thinking_note: ALWAYS_ON_THINKING_NOTE,
        context_window: 1_000_000,
        max_output_tokens: 131_072,
        supports_tools: true,
        supports_vision: true,
      },
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    base_url: 'https://openrouter.ai/api/v1',
    env_var: 'CRA2_OPENROUTER_API_KEY',
    description: 'OpenRouter 聚合 API（一个 key 使用多家经典模型）',
    api_key_url: 'https://openrouter.ai/keys',
    docs_url: 'https://openrouter.ai/docs',
    models: [
      {
        name: 'openai/gpt-6-astra',
        thinking: { selected: 'low', levels: ['low', 'medium', 'high', 'max'] },
        context_window: 1_050_000,
        max_output_tokens: 128_000,
        supports_tools: true,
        supports_vision: true,
      },
      {
        name: 'anthropic/claude-sonnet-5.5',
        thinking: { selected: 'low', levels: ['low', 'medium', 'high', 'max'] },
        context_window: 1_000_000,
        max_output_tokens: 128_000,
        supports_tools: true,
        supports_vision: true,
      },
      {
        name: 'anthropic/claude-haiku-5.5',
        thinking: { selected: 'low', levels: ['low', 'medium', 'high', 'max'] },
        context_window: 1_000_000,
        max_output_tokens: 128_000,
        supports_tools: true,
        supports_vision: true,
      },
      {
        name: 'deepseek/deepseek-v4-pro',
        thinking: { selected: 'low', levels: ['low', 'high', 'max'] },
        context_window: 1_048_576,
        max_output_tokens: 393_216,
        supports_tools: true,
        supports_vision: false,
      },
      {
        name: 'deepseek/deepseek-v4.1-flash',
        thinking: { selected: 'low', levels: ['low', 'high', 'max'] },
        context_window: 1_048_576,
        max_output_tokens: 393_216,
        supports_tools: true,
        supports_vision: true,
      },
      {
        name: 'moonshotai/kimi-k3',
        thinking: { selected: 'high', levels: ['low', 'high', 'max'] },
        context_window: 1_048_576,
        max_output_tokens: 131_072,
        supports_tools: true,
        supports_vision: true,
      },
      {
        name: 'z-ai/glm-5.3',
        thinking: { selected: 'high', levels: ['low', 'high', 'max'] },
        context_window: 1_048_576,
        max_output_tokens: 131_072,
        supports_tools: true,
        supports_vision: false,
      },
      {
        name: 'z-ai/glm-5.3-flash',
        thinking: { selected: 'low', levels: ['low', 'high', 'max'] },
        context_window: 1_048_576,
        max_output_tokens: 131_072,
        supports_tools: true,
        supports_vision: true,
      },
      {
        name: 'x-ai/grok-4.7',
        thinking: { selected: 'medium', levels: ['low', 'medium', 'high', 'max'] },
        context_window: 500_000,
        max_output_tokens: 128_000,
        supports_tools: true,
        supports_vision: true,
      },
    ],
  },
]);

/** Shared reference note for preset metadata (exported for docs/UI hints). */
export { REFERENCE_NOTE as PRESET_METADATA_NOTE };

export function findPreset(idOrName: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((preset) => preset.id === idOrName || preset.name === idOrName);
}

export function findPresetModel(
  providerIdOrName: string,
  modelName: string,
): ProviderPresetModel | undefined {
  const preset = findPreset(providerIdOrName);
  return preset?.models.find((model) => model.name === modelName);
}

/**
 * Provider name -> API key env var stem. Presets keep their historical
 * vendor-specific names (`Kimi` -> `MOONSHOT`, `阿里云百炼` -> `DASHSCOPE`),
 * custom providers use the normalized name rule from Design §5.1.
 */
export function providerEnvStem(name: string): string {
  const preset = PROVIDER_PRESETS.find((candidate) => candidate.name === name);
  if (preset !== undefined) {
    return preset.env_var.slice(`${DEFAULT_ENV_PREFIX}_`.length, -'_API_KEY'.length);
  }
  const parts: string[] = [];
  for (const char of name.toUpperCase()) {
    if (/^[A-Z0-9]$/.test(char)) {
      parts.push(char);
    } else if (char.charCodeAt(0) > 0x7f) {
      // Non-ASCII characters are stripped entirely (Design §5.1).
      continue;
    } else if (parts.length > 0 && parts[parts.length - 1] !== '_') {
      parts.push('_');
    }
  }
  const stem = parts.join('').replace(/^_+|_+$/g, '');
  if (stem !== '') {
    return stem;
  }
  const digest = createHash('sha256').update(name, 'utf8').digest('hex').slice(0, 8).toUpperCase();
  return digest;
}

export function providerEnvVar(name: string, envPrefix = DEFAULT_ENV_PREFIX): string {
  return `${envPrefix}_${providerEnvStem(name)}_API_KEY`;
}

export function legacyProviderEnvVar(name: string, envPrefix = DEFAULT_ENV_PREFIX): string {
  return providerEnvVar(name, legacyEnvPrefix(envPrefix));
}

/** Ordered env-var fallback chain for a provider's API key (excluding shared legacy var). */
export function providerEnvVarChain(name: string, envPrefix = DEFAULT_ENV_PREFIX): string[] {
  return [...new Set([providerEnvVar(name, envPrefix), legacyProviderEnvVar(name, envPrefix)])];
}

/**
 * Looks up a preset model by model name across all presets (used for the
 * env-fallback path where there is no configured provider name).
 */
export function findPresetModelByName(modelName: string): ProviderPresetModel | undefined {
  for (const preset of PROVIDER_PRESETS) {
    const found = preset.models.find((model) => model.name === modelName);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

/**
 * Returns the preset/model pairing when a model name occurs in exactly one
 * preset (e.g. `gpt-5` -> OpenAI, `deepseek-flash` -> DeepSeek). Ambiguous
 * names shared by multiple presets (e.g. `glm-5.3`) return undefined.
 */
export function findUniquePresetModel(
  modelName: string,
): { preset: ProviderPreset; model: ProviderPresetModel } | undefined {
  const matches: Array<{ preset: ProviderPreset; model: ProviderPresetModel }> = [];
  for (const preset of PROVIDER_PRESETS) {
    const found = preset.models.find((model) => model.name === modelName);
    if (found !== undefined) {
      matches.push({ preset, model: found });
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}
