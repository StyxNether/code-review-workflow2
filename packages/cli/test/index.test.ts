import { describe, expect, it } from 'vitest';
import { redactSecrets } from '@crw2/workflow';
import { CLI_PACKAGE_NAME } from '../src/index.js';
import { sanitizeCliText } from '../src/commands/shared.js';
import type { CliRuntime } from '../src/runtime.js';

describe('@crw2/cli scaffold', () => {
  it('exposes its package name', () => {
    expect(CLI_PACKAGE_NAME).toBe('@crw2/cli');
  });
});

describe('CLI text sanitization', () => {
  it('shares secret patterns and JSON-escaped/case-insensitive path masking', () => {
    const home = 'C:\\Users\\Example';
    const appHome = `${home}\\data`;
    const runtime = {
      io: { homeDir: home },
      appHome,
    } as unknown as CliRuntime;
    const secrets = [
      'Authorization: Bearer abcdef1234567890',
      'https://user:pass123@example.com/repo.git',
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'AKIAABCDEFGHIJKLMNOP',
      '-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----',
    ];
    for (const secret of secrets) {
      const cleaned = sanitizeCliText(secret, runtime);
      expect(cleaned).toContain('[REDACTED]');
      expect(cleaned).toBe(redactSecrets(secret));
    }
    expect(sanitizeCliText(secrets[1]!, runtime)).not.toContain('pass123');
    const jsonPath = `"${JSON.stringify(home).slice(1, -1)}\\proj"`;
    const sanitized = sanitizeCliText(jsonPath, runtime);
    expect(sanitized).not.toContain('Example');
    expect(sanitized).toContain('<home>');
    expect(sanitizeCliText(`${appHome}/settings.json`, runtime)).toContain('<data>');
    if (process.platform === 'win32') {
      expect(sanitizeCliText('c:\\users\\example\\proj', runtime)).toContain('<home>');
    }
  });
});
