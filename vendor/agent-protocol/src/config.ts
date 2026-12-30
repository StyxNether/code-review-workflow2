import { z } from 'zod';
import { IsoDateTimeSchema } from './common.js';
import { PermissionModeSchema } from './permissions.js';

/** Any non-empty thinking selector; `budget:<n>` and vendor-specific names are allowed. */
export const ThinkingLevelSchema = z.string().min(1);
export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>;

/** Thinking selectors with documented provider mapping semantics. */
export const KNOWN_THINKING_LEVELS = [
  'off',
  'disabled',
  'none',
  'on',
  'minimal',
  'low',
  'medium',
  'high',
  'max',
  'enabled',
  'enable-off',
] as const;
export type KnownThinkingLevel = (typeof KNOWN_THINKING_LEVELS)[number];

export const ThinkingConfigSchema = z
  .strictObject({
    selected: ThinkingLevelSchema.default('off'),
    levels: z.array(ThinkingLevelSchema).min(1),
  })
  .superRefine((thinking, ctx) => {
    if (new Set(thinking.levels).size !== thinking.levels.length) {
      ctx.addIssue({
        code: 'custom',
        message: 'thinking.levels must not contain duplicates',
        path: ['levels'],
      });
    }
    if (thinking.selected !== 'off' && !thinking.levels.includes(thinking.selected)) {
      ctx.addIssue({
        code: 'custom',
        message: 'thinking.selected must be "off" or one of thinking.levels',
        path: ['selected'],
      });
    }
  });
export type ThinkingConfig = z.infer<typeof ThinkingConfigSchema>;

/**
 * Optional model metadata shared by configured model entries and presets.
 * Values are editable hints (context window / max output / capabilities) used
 * by the UI and optional request defaults; they never change provider URLs.
 */
const ModelMetadataFields = {
  /** Context window size in tokens (positive integer). */
  context_window: z.number().int().min(1).max(100_000_000).optional(),
  /** Maximum output tokens accepted by the provider (positive integer). */
  max_output_tokens: z.number().int().min(1).max(100_000_000).optional(),
  /** Whether the model supports OpenAI-style tool/function calling. */
  supports_tools: z.boolean().optional(),
  /** Whether the model accepts image input. */
  supports_vision: z.boolean().optional(),
};

export const ModelEntrySchema = z.union([
  z.string().min(1),
  z.strictObject({
    name: z.string().min(1),
    thinking: ThinkingConfigSchema.optional(),
    /** Per-model temperature override; wins over the default temperature policy. */
    temperature: z.number().min(0).max(2).optional(),
    ...ModelMetadataFields,
  }),
]);
export type ModelEntry = z.infer<typeof ModelEntrySchema>;

/** Provider names are used as `Provider/model` prefixes and env-var stems. */
const ProviderNameSchema = z.string().min(1).refine((name) => !name.includes('/'), {
  message: 'provider name must not contain "/"',
});

function modelEntryName(model: ModelEntry): string {
  return typeof model === 'string' ? model : model.name;
}

function refineUniqueModelNames(
  models: readonly ModelEntry[],
  providerName: string,
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  models.forEach((model, index) => {
    const name = modelEntryName(model);
    if (seen.has(name)) {
      ctx.addIssue({
        code: 'custom',
        message: `duplicate model name in provider "${providerName}": ${name}`,
        path: ['models', index],
      });
    }
    seen.add(name);
  });
}

export const ProviderConfigSchema = z
  .strictObject({
    name: ProviderNameSchema,
    base_url: z.string().min(1),
    api_key: z.string().optional(),
    models: z.array(ModelEntrySchema).min(1),
  })
  .superRefine((provider, ctx) => {
    refineUniqueModelNames(provider.models, provider.name, ctx);
  });
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

function refineModelsConfig(
  config: { default: string; providers: readonly ProviderConfig[] },
  ctx: z.RefinementCtx,
): void {
  const providerNames = new Set<string>();
  config.providers.forEach((provider, index) => {
    if (providerNames.has(provider.name)) {
      ctx.addIssue({
        code: 'custom',
        message: `duplicate provider name: ${provider.name}`,
        path: ['providers', index, 'name'],
      });
    }
    providerNames.add(provider.name);
  });

  const separator = config.default.indexOf('/');
  if (separator <= 0 || separator === config.default.length - 1) {
    ctx.addIssue({
      code: 'custom',
      message: 'default must use the "Provider/model" format',
      path: ['default'],
    });
    return;
  }
  const providerName = config.default.slice(0, separator);
  const modelName = config.default.slice(separator + 1);
  const provider = config.providers.find((candidate) => candidate.name === providerName);
  if (provider === undefined) {
    ctx.addIssue({
      code: 'custom',
      message: `default references unknown provider: ${providerName}`,
      path: ['default'],
    });
    return;
  }
  const hasModel = provider.models.some((model) => modelEntryName(model) === modelName);
  if (!hasModel) {
    ctx.addIssue({
      code: 'custom',
      message: `default references unknown model "${modelName}" in provider "${providerName}"`,
      path: ['default'],
    });
  }
}

export const ModelsConfigSchema = z
  .strictObject({
    default: z.string().min(1),
    providers: z.array(ProviderConfigSchema).min(1),
  })
  .superRefine(refineModelsConfig);
export type ModelsConfig = z.infer<typeof ModelsConfigSchema>;

export const RoundsSettingsSchema = z
  .strictObject({
    default: z.number().int().min(1).max(50).default(10),
    limit: z.number().int().min(1).max(50).default(50),
  })
  .refine((rounds) => rounds.default <= rounds.limit, {
    message: 'rounds.default must be less than or equal to rounds.limit',
    path: ['default'],
  });
export type RoundsSettings = z.infer<typeof RoundsSettingsSchema>;

export const MemorySettingsSchema = z.strictObject({
  enabled: z.boolean().default(true),
});
export type MemorySettings = z.infer<typeof MemorySettingsSchema>;

export const CompactionSettingsSchema = z.strictObject({
  /** Fraction of the context token budget that triggers compaction (default 0.8). */
  threshold: z.number().gt(0).lte(1).default(0.8),
});
export type CompactionSettings = z.infer<typeof CompactionSettingsSchema>;

export const CommandSettingsSchema = z.strictObject({
  timeoutMs: z.number().int().min(1).max(600_000).default(120_000),
});
export type CommandSettings = z.infer<typeof CommandSettingsSchema>;

export const SettingsSchema = z.strictObject({
  permissionMode: PermissionModeSchema.default('ask'),
  rounds: RoundsSettingsSchema.default({ default: 10, limit: 50 }),
  memory: MemorySettingsSchema.default({ enabled: true }),
  compaction: CompactionSettingsSchema.default({ threshold: 0.8 }),
  command: CommandSettingsSchema.default({ timeoutMs: 120_000 }),
});
export type Settings = z.infer<typeof SettingsSchema>;

/**
 * API key write semantics (Design §12.2): property omitted = keep existing key,
 * explicit `null` = clear key, non-empty string = set key. Empty string is invalid.
 */
export const ApiKeyWriteSchema = z.union([z.literal(null), z.string().trim().min(1)]);
export type ApiKeyWrite = z.infer<typeof ApiKeyWriteSchema>;

export const ProviderConfigWriteSchema = z
  .strictObject({
    name: ProviderNameSchema,
    base_url: z.string().min(1),
    api_key: ApiKeyWriteSchema.optional(),
    models: z.array(ModelEntrySchema).min(1),
  })
  .superRefine((provider, ctx) => {
    refineUniqueModelNames(provider.models, provider.name, ctx);
  });
export type ProviderConfigWrite = z.infer<typeof ProviderConfigWriteSchema>;

export const ModelsConfigWriteSchema = z
  .strictObject({
    default: z.string().min(1),
    providers: z.array(ProviderConfigWriteSchema).min(1),
  })
  .superRefine((config, ctx) => {
    // Write providers share the storage shape except for the nullable key field.
    refineModelsConfig(config as unknown as { default: string; providers: readonly ProviderConfig[] }, ctx);
  });
export type ModelsConfigWrite = z.infer<typeof ModelsConfigWriteSchema>;

export const ApiKeyStorageSchema = z.enum(['plain', 'env']);
export type ApiKeyStorage = z.infer<typeof ApiKeyStorageSchema>;

/** One-shot onboarding payload: preset provider + pasted key + default model. */
export const OnboardingProviderSchema = z
  .strictObject({
    preset_id: z.string().min(1).optional(),
    name: ProviderNameSchema,
    base_url: z.string().min(1),
    models: z.array(ModelEntrySchema).min(1),
    api_key: z.string().trim().min(1),
  })
  .superRefine((provider, ctx) => {
    refineUniqueModelNames(provider.models, provider.name, ctx);
  });
export type OnboardingProvider = z.infer<typeof OnboardingProviderSchema>;

export const OnboardingRequestSchema = z
  .strictObject({
    provider: OnboardingProviderSchema,
    default: z.string().min(1),
    api_key_storage: ApiKeyStorageSchema,
    permission_mode: PermissionModeSchema.optional(),
  })
  .superRefine((request, ctx) => {
    const { provider, default: defaultRef } = request;
    const separator = defaultRef.indexOf('/');
    if (separator <= 0 || separator === defaultRef.length - 1) {
      ctx.addIssue({
        code: 'custom',
        message: 'default must use the "Provider/model" format',
        path: ['default'],
      });
      return;
    }
    const providerName = defaultRef.slice(0, separator);
    const modelName = defaultRef.slice(separator + 1);
    if (providerName !== provider.name) {
      ctx.addIssue({
        code: 'custom',
        message: `default must reference provider "${provider.name}"`,
        path: ['default'],
      });
      return;
    }
    if (!provider.models.some((model) => modelEntryName(model) === modelName)) {
      ctx.addIssue({
        code: 'custom',
        message: `default references unknown model "${modelName}"`,
        path: ['default'],
      });
    }
  });
export type OnboardingRequest = z.infer<typeof OnboardingRequestSchema>;

/** Public config snapshot DTO: API keys are only ever exposed masked. */
export const ProviderConfigViewSchema = z.strictObject({
  name: ProviderNameSchema,
  base_url: z.string().min(1),
  models: z.array(ModelEntrySchema).min(1),
  has_api_key: z.boolean(),
  api_key_masked: z.string().min(1).optional(),
});
export type ProviderConfigView = z.infer<typeof ProviderConfigViewSchema>;

export const ModelsConfigViewSchema = z.strictObject({
  default: z.string().min(1),
  providers: z.array(ProviderConfigViewSchema).min(1),
});
export type ModelsConfigView = z.infer<typeof ModelsConfigViewSchema>;

export const ConfigSnapshotSchema = z.strictObject({
  settings: SettingsSchema,
  models: ModelsConfigViewSchema.nullable(),
  // NOTE: `has_api_key` reflects any resolvable key source (inline or env).
  needs_onboarding: z.boolean(),
  data_dir: z.string().min(1),
  config_errors: z.array(z.string()),
});
export type ConfigSnapshot = z.infer<typeof ConfigSnapshotSchema>;

/** Config write request (PUT /api/config); at least one section is required. */
export const ConfigWriteRequestSchema = z
  .strictObject({
    settings: SettingsSchema.optional(),
    models: ModelsConfigWriteSchema.optional(),
  })
  .refine((request) => request.settings !== undefined || request.models !== undefined, {
    message: 'at least one of settings or models is required',
  });
/** Input type allows sparse `settings` patches (omitted fields keep existing/default semantics). */
export type ConfigWriteRequest = z.input<typeof ConfigWriteRequestSchema>;

/** Provider preset DTO for onboarding/settings UI (values are editable hints). */
export const ProviderPresetModelSchema = z.strictObject({
  name: z.string().min(1),
  thinking: ThinkingConfigSchema.optional(),
  thinking_note: z.string().min(1).optional(),
  /** Optional per-model temperature hint (0–2). */
  temperature: z.number().min(0).max(2).optional(),
  ...ModelMetadataFields,
});
export type ProviderPresetModel = z.infer<typeof ProviderPresetModelSchema>;

export const ProviderPresetSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  base_url: z.string().min(1),
  env_var: z.string().min(1),
  models: z.array(ProviderPresetModelSchema).min(1),
  thinking_note: z.string().min(1).optional(),
  /** Short provider description shown in the onboarding/settings preset library. */
  description: z.string().min(1).optional(),
  /** Official API-key management page for this provider (http/https only). */
  api_key_url: z
    .string()
    .min(1)
    .refine((value) => /^https?:\/\//i.test(value), { message: 'api_key_url must be an http(s) URL' })
    .optional(),
  /** Optional documentation link for provider-specific parameters (http/https only). */
  docs_url: z
    .string()
    .min(1)
    .refine((value) => /^https?:\/\//i.test(value), { message: 'docs_url must be an http(s) URL' })
    .optional(),
});
export type ProviderPreset = z.infer<typeof ProviderPresetSchema>;

/** `env-vars.json` records variable names and set times only — never values. */
export const EnvVarNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, {
  message: 'invalid environment variable name',
});

export const EnvVarEntrySchema = z.strictObject({
  name: EnvVarNameSchema,
  set_at: IsoDateTimeSchema,
});
export type EnvVarEntry = z.infer<typeof EnvVarEntrySchema>;

export const EnvVarsFileSchema = z.strictObject({
  env_vars: z.array(EnvVarEntrySchema),
});
export type EnvVarsFile = z.infer<typeof EnvVarsFileSchema>;
