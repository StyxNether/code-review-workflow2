import { createHash } from 'node:crypto';
import { ProviderPresetSchema, type ProviderPreset, type ProviderPresetModel } from '@cra2/protocol';
import { DEFAULT_ENV_PREFIX, legacyEnvPrefix } from './paths.js';

const ALWAYS_ON_THINKING_NOTE = '思考不可关闭（always-on）：该模型不提供关闭思考的参数';

/**
 * Built-in provider presets (Design §5.4). Values are editable hints for
 * onboarding/settings; model names may drift over time and `config test`
 * remains the source of truth at runtime.
 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = ProviderPresetSchema.array().parse([
  {
    id: 'deepseek',
    name: 'DeepSeek',
    base_url: 'https://api.deepseek.com',
    env_var: 'CRA2_DEEPSEEK_API_KEY',
    models: [
      {
        name: 'deepseek-flash',
        thinking: { selected: 'off', levels: ['off', 'none', 'low', 'high', 'max'] },
      },
      {
        name: 'deepseek-v4-pro',
        thinking: { selected: 'off', levels: ['off', 'none', 'low', 'high', 'max'] },
      },
    ],
  },
  {
    id: 'kimi',
    name: 'Kimi',
    base_url: 'https://api.moonshot.cn/v1',
    env_var: 'CRA2_MOONSHOT_API_KEY',
    models: [
      {
        name: 'kimi-k2.6',
        thinking: { selected: 'off', levels: ['off', 'on'] },
      },
      {
        name: 'kimi-k3',
        thinking: { selected: 'high', levels: ['low', 'high'] },
        thinking_note: '思考不可关闭（always-on，仅支持 reasoning_effort：low/high）',
      },
    ],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    base_url: 'https://api.openai.com/v1',
    env_var: 'CRA2_OPENAI_API_KEY',
    models: [
      {
        name: 'gpt-5',
        thinking: { selected: 'none', levels: ['none', 'low', 'medium', 'high'] },
        thinking_note: '支持 reasoning_effort=none 的模型可按需关闭思考',
      },
      {
        name: 'o3',
        thinking: { selected: 'medium', levels: ['low', 'medium', 'high'] },
        thinking_note: 'o 系列不支持 reasoning_effort=none，未预填 none',
      },
      {
        name: 'o4-mini',
        thinking: { selected: 'medium', levels: ['low', 'medium', 'high'] },
        thinking_note: 'o 系列不支持 reasoning_effort=none，未预填 none',
      },
    ],
  },
  {
    id: 'dashscope',
    name: '阿里云百炼',
    base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    env_var: 'CRA2_DASHSCOPE_API_KEY',
    models: [
      { name: 'qwen3-max', thinking: { selected: 'enable-off', levels: ['enabled', 'enable-off'] } },
      { name: 'qwen-plus', thinking: { selected: 'enable-off', levels: ['enabled', 'enable-off'] } },
      { name: 'qwen-flash', thinking: { selected: 'enable-off', levels: ['enabled', 'enable-off'] } },
    ],
  },
  {
    id: 'zai-coding',
    name: 'Z.ai Coding',
    base_url: 'https://api.z.ai/api/coding/paas/v4',
    env_var: 'CRA2_ZAI_API_KEY',
    thinking_note: ALWAYS_ON_THINKING_NOTE,
    models: [
      { name: 'glm-5.3', thinking_note: ALWAYS_ON_THINKING_NOTE },
      { name: 'glm-5.3-flash', thinking_note: ALWAYS_ON_THINKING_NOTE },
    ],
  },
  {
    id: 'zai-api',
    name: 'Z.ai API',
    base_url: 'https://api.z.ai/api/paas/v4',
    env_var: 'CRA2_ZAI_API_KEY',
    thinking_note: ALWAYS_ON_THINKING_NOTE,
    models: [
      { name: 'glm-5.3', thinking_note: ALWAYS_ON_THINKING_NOTE },
      { name: 'glm-5.3-flash', thinking_note: ALWAYS_ON_THINKING_NOTE },
    ],
  },
  {
    id: 'bigmodel-coding',
    name: 'BigModel Coding',
    base_url: 'https://open.bigmodel.cn/api/coding/paas/v4',
    env_var: 'CRA2_ZHIPUAI_API_KEY',
    thinking_note: ALWAYS_ON_THINKING_NOTE,
    models: [
      { name: 'glm-5.3', thinking_note: ALWAYS_ON_THINKING_NOTE },
      { name: 'glm-5.3-flash', thinking_note: ALWAYS_ON_THINKING_NOTE },
    ],
  },
  {
    id: 'bigmodel-api',
    name: 'BigModel API',
    base_url: 'https://open.bigmodel.cn/api/paas/v4',
    env_var: 'CRA2_ZHIPUAI_API_KEY',
    thinking_note: ALWAYS_ON_THINKING_NOTE,
    models: [
      { name: 'glm-5.3', thinking_note: ALWAYS_ON_THINKING_NOTE },
      { name: 'glm-5.3-flash', thinking_note: ALWAYS_ON_THINKING_NOTE },
    ],
  },
]);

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
