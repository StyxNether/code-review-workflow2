const MASK_PREFIX_LENGTH = 3;
const MASK_SUFFIX_LENGTH = 4;

/**
 * Masks an API key for display/API responses. Short keys are fully masked and
 * long keys keep only a tiny prefix/suffix so the value is never recoverable.
 */
export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed === '') {
    return '';
  }
  if (trimmed.length <= MASK_PREFIX_LENGTH + MASK_SUFFIX_LENGTH) {
    return '***';
  }
  const prefix = trimmed.startsWith('sk-') ? 'sk-' : trimmed.slice(0, MASK_PREFIX_LENGTH);
  return `${prefix}***${trimmed.slice(-MASK_SUFFIX_LENGTH)}`;
}

const SK_TOKEN_PATTERN = /\bsk-[A-Za-z0-9_-]{4,}\b/g;

/**
 * Removes API-key-shaped tokens from logs/error text and optionally redacts
 * exact secret values supplied by the caller.
 */
export function maskSecretsInText(text: string, secrets: readonly string[] = []): string {
  let masked = text;
  for (const secret of secrets) {
    if (secret.length >= 4) {
      masked = masked.split(secret).join(maskApiKey(secret));
    }
  }
  return masked.replace(SK_TOKEN_PATTERN, 'sk-***');
}
