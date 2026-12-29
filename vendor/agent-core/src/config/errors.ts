export type ConfigErrorCode =
  | 'invalid_env'
  | 'invalid_settings'
  | 'invalid_models'
  | 'invalid_onboarding'
  | 'invalid_config_write'
  | 'missing_key'
  | 'unknown_provider'
  | 'unknown_model'
  | 'ambiguous_model'
  | 'env_var_exists'
  | 'env_var_invalid'
  | 'legacy_not_found'
  | 'legacy_invalid'
  | 'legacy_exists'
  | 'io_error';

/** Configuration failure with an actionable message and a stable machine code. */
export class ConfigError extends Error {
  readonly code: ConfigErrorCode;

  constructor(message: string, code: ConfigErrorCode = 'invalid_models', options?: ErrorOptions) {
    super(message, options);
    this.name = 'ConfigError';
    this.code = code;
  }
}
