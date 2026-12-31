/**
 * Round setting validation and precedence (Design §6.3/§11/§14):
 * CLI 0–10, config `0 ≤ default ≤ limit ≤ 20`, message-extracted values are
 * clamped to 10 with an explicit annotation. `limit` is a config-consistency
 * bound only (default ≤ limit), not an execution cap for CLI/message values.
 * Precedence for the round count:
 * CLI > message extraction > current session > config default > built-in 3.
 */

export type RoundsMode = 'up-to' | 'exact';

export const BUILTIN_DEFAULT_ROUNDS = 3;
export const CLI_ROUND_MIN = 0;
export const CLI_ROUND_MAX = 10;
export const CONFIG_ROUND_MAX = 20;
export const MESSAGE_ROUND_CLAMP_MAX = 10;
export const DEFAULT_ROUNDS_CONFIG: RoundsConfig = { default: 3, limit: 10 };

export interface RoundsConfig {
  readonly default: number;
  readonly limit: number;
}

export type RoundsValidationErrorCode =
  | 'invalid_cli_round'
  | 'invalid_rounds_config'
  | 'invalid_message_round';
export type SessionIntent = 'code' | 'review' | 'review_fix' | 'ask';

export class RoundsValidationError extends Error {
  readonly code: RoundsValidationErrorCode;
  constructor(code: RoundsValidationErrorCode, message: string) {
    super(message);
    this.name = 'RoundsValidationError';
    this.code = code;
  }
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

/**
 * Validates a CLI `--max-iter` value: must be an integer in 0–10. Out-of-range
 * values are parameter errors (never silently clamped).
 */
export function validateCliRoundRounds(value: unknown): number {
  if (!isInteger(value) || value < CLI_ROUND_MIN || value > CLI_ROUND_MAX) {
    throw new RoundsValidationError(
      'invalid_cli_round',
      `CLI 轮次必须是 ${CLI_ROUND_MIN}–${CLI_ROUND_MAX} 的整数，收到 ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * Validates `settings.json` `rounds`: must contain exactly `default` and
 * `limit` integers with `0 ≤ default ≤ limit ≤ 20`. Invalid config is a
 * configuration error and is not silently clamped.
 */
export function validateRoundsConfig(value: unknown): RoundsConfig {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RoundsValidationError('invalid_rounds_config', 'rounds 配置必须是 { default, limit } 对象');
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const unknown = keys.filter((key) => key !== 'default' && key !== 'limit');
  if (unknown.length > 0) {
    throw new RoundsValidationError(
      'invalid_rounds_config',
      `rounds 配置包含未知字段：${unknown.join(', ')}（只允许 default 与 limit）`,
    );
  }
  if (!('default' in record) || !('limit' in record)) {
    throw new RoundsValidationError(
      'invalid_rounds_config',
      'rounds 配置必须同时包含 default 与 limit 两个整数字段',
    );
  }
  const defaultRounds = record.default;
  const limit = record.limit;
  if (!isInteger(defaultRounds)) {
    throw new RoundsValidationError(
      'invalid_rounds_config',
      `rounds.default 必须是整数，收到 ${JSON.stringify(defaultRounds)}`,
    );
  }
  if (!isInteger(limit)) {
    throw new RoundsValidationError(
      'invalid_rounds_config',
      `rounds.limit 必须是整数，收到 ${JSON.stringify(limit)}`,
    );
  }
  if (defaultRounds < 0 || limit > CONFIG_ROUND_MAX || defaultRounds > limit) {
    throw new RoundsValidationError(
      'invalid_rounds_config',
      `rounds 配置必须满足 0 ≤ default ≤ limit ≤ ${CONFIG_ROUND_MAX}，收到 default=${defaultRounds}, limit=${limit}`,
    );
  }
  return { default: defaultRounds, limit };
}

/** Resolves absent `rounds` settings to the built-in defaults. */
export function resolveRoundsConfig(value: unknown): RoundsConfig {
  return value === undefined || value === null ? DEFAULT_ROUNDS_CONFIG : validateRoundsConfig(value);
}

export type RoundSettingSource = 'cli' | 'message' | 'session' | 'config' | 'builtin' | 'intent';

export interface ResolveRoundSettingsInput {
  readonly cliRound?: number;
  readonly cliRoundsMode?: RoundsMode;
  /** Raw value extracted from the orchestrator message output (clamped). */
  readonly messageRound?: number;
  readonly messageRoundsMode?: RoundsMode;
  /** Current session setting restored from the session record. */
  readonly sessionRound?: number;
  readonly sessionRoundsMode?: RoundsMode;
  /** Validated config `rounds` (absent → built-in defaults). */
  readonly config?: RoundsConfig;
  readonly builtinDefault?: number;
  readonly intent?: SessionIntent;
}

export interface RoundResolution {
  readonly rounds: number;
  readonly roundsSource: RoundSettingSource;
  readonly roundsMode: RoundsMode;
  readonly roundsModeSource: RoundSettingSource;
  /** Original message-extracted round when it was clamped. */
  readonly clampedFrom?: number;
  readonly notes: readonly string[];
}

function validateMessageRound(value: unknown): number {
  if (!isInteger(value) || value < 0) {
    throw new RoundsValidationError(
      'invalid_message_round',
      `消息提取轮次必须是非负整数，收到 ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * Resolves effective round settings with Design §11 precedence:
 * CLI > message extraction > current session > config default > built-in 3.
 * Message extraction is clamped to 10 and the original value is annotated.
 * `review_fix` defaults to `exact` unless CLI/message explicitly specify a mode.
 */
export function resolveRoundSettings(input: ResolveRoundSettingsInput): RoundResolution {
  const notes: string[] = [];
  const config = input.config === undefined ? DEFAULT_ROUNDS_CONFIG : validateRoundsConfig(input.config);
  const cliRound =
    input.cliRound === undefined ? undefined : validateCliRoundRounds(input.cliRound);
  if (cliRound !== undefined) notes.push(`CLI 轮次=${cliRound}`);

  let messageRound: number | undefined;
  let clampedFrom: number | undefined;
  const rawMessage = input.messageRound as unknown;
  if (rawMessage !== undefined) {
    const parsed = validateMessageRound(rawMessage);
    if (parsed > MESSAGE_ROUND_CLAMP_MAX) {
      messageRound = MESSAGE_ROUND_CLAMP_MAX;
      clampedFrom = parsed;
      notes.push(`消息提取轮次 ${parsed} 超过 ${MESSAGE_ROUND_CLAMP_MAX}，已夹取为 ${MESSAGE_ROUND_CLAMP_MAX}`);
    } else {
      messageRound = parsed;
      notes.push(`消息提取轮次=${parsed}`);
    }
  }

  let sessionRound: number | undefined;
  if (input.sessionRound !== undefined) {
    if (!isInteger(input.sessionRound) || input.sessionRound < 0) {
      throw new RoundsValidationError(
        'invalid_rounds_config',
        `session 当前轮次必须是非负整数，收到 ${JSON.stringify(input.sessionRound)}`,
      );
    }
    sessionRound = Math.min(input.sessionRound, CONFIG_ROUND_MAX);
  }

  const builtin = input.builtinDefault ?? BUILTIN_DEFAULT_ROUNDS;
  if (!isInteger(builtin) || builtin < 0) {
    throw new RoundsValidationError(
      'invalid_rounds_config',
      `内置默认轮次必须是非负整数，收到 ${JSON.stringify(builtin)}`,
    );
  }

  let rounds: number;
  let roundsSource: RoundSettingSource;
  if (cliRound !== undefined) {
    rounds = cliRound;
    roundsSource = 'cli';
  } else if (messageRound !== undefined) {
    rounds = messageRound;
    roundsSource = 'message';
  } else if (sessionRound !== undefined) {
    rounds = sessionRound;
    roundsSource = 'session';
  } else if (input.config !== undefined) {
    rounds = config.default;
    roundsSource = 'config';
    notes.push(`配置默认轮次=${config.default}`);
  } else {
    rounds = builtin;
    roundsSource = 'builtin';
  }

  let roundsMode: RoundsMode;
  let roundsModeSource: RoundSettingSource;
  if (input.cliRoundsMode !== undefined) {
    roundsMode = input.cliRoundsMode;
    roundsModeSource = 'cli';
  } else if (input.messageRoundsMode !== undefined) {
    roundsMode = input.messageRoundsMode;
    roundsModeSource = 'message';
  } else if (input.intent === 'review_fix') {
    roundsMode = 'exact';
    roundsModeSource = 'intent';
  } else if (input.sessionRoundsMode !== undefined) {
    roundsMode = input.sessionRoundsMode;
    roundsModeSource = 'session';
  } else {
    roundsMode = 'up-to';
    roundsModeSource = 'builtin';
  }

  return {
    rounds,
    roundsSource,
    roundsMode,
    roundsModeSource,
    ...(clampedFrom !== undefined ? { clampedFrom } : {}),
    notes,
  };
}
