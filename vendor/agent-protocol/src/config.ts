import { z } from 'zod';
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

export const ModelEntrySchema = z.union([
  z.string().min(1),
  z.strictObject({
    name: z.string().min(1),
    thinking: ThinkingConfigSchema.optional(),
  }),
]);
export type ModelEntry = z.infer<typeof ModelEntrySchema>;

export const ProviderConfigSchema = z
  .strictObject({
    name: z.string().min(1).refine((name) => !name.includes('/'), {
      message: 'provider name must not contain "/"',
    }),
    base_url: z.string().min(1),
    api_key: z.string().optional(),
    models: z.array(ModelEntrySchema).min(1),
  })
  .superRefine((provider, ctx) => {
    const seen = new Set<string>();
    provider.models.forEach((model, index) => {
      const name = typeof model === 'string' ? model : model.name;
      if (seen.has(name)) {
        ctx.addIssue({
          code: 'custom',
          message: `duplicate model name in provider "${provider.name}": ${name}`,
          path: ['models', index],
        });
      }
      seen.add(name);
    });
  });
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export const ModelsConfigSchema = z
  .strictObject({
    default: z.string().min(1),
    providers: z.array(ProviderConfigSchema).min(1),
  })
  .superRefine((config, ctx) => {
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
    const hasModel = provider.models.some((model) => (typeof model === 'string' ? model : model.name) === modelName);
    if (!hasModel) {
      ctx.addIssue({
        code: 'custom',
        message: `default references unknown model "${modelName}" in provider "${providerName}"`,
        path: ['default'],
      });
    }
  });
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
