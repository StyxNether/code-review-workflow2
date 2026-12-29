export type EnvInput = Record<string, string | undefined>;

const STRIPPED_KEY_PATTERNS: readonly RegExp[] = [
  /API_KEY/i,
  /APIKEY/i,
  /SECRET/i,
  /TOKEN/i,
  /PASSWORD/i,
  /CREDENTIAL/i,
  /^SE_CodeAgent$/i,
  /^CRA2_/i,
  /^CRA_/i,
  /^CRW2_/i,
  /^CRW_/i,
];

/**
 * Builds a sanitized child-process environment (Design §6.6): strips API
 * keys/tokens and CRA/CRW-prefixed variables while keeping PATH/HOME/LANG and
 * platform essentials; forces UTF-8 Python output and no bytecode writes.
 */
export function sanitizeEnv(base: EnvInput): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) {
      continue;
    }
    if (STRIPPED_KEY_PATTERNS.some((pattern) => pattern.test(key))) {
      continue;
    }
    result[key] = value;
  }
  result.PYTHONIOENCODING = 'utf-8';
  result.PYTHONDONTWRITEBYTECODE = '1';
  result.TERM = 'dumb';
  return result;
}
