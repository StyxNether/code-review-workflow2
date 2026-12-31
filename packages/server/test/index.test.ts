import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { redactSecrets } from '@crw2/workflow';
import { SERVER_PACKAGE_NAME, sanitizeText } from '../src/index.js';

describe('@crw2/server scaffold', () => {
  it('exposes its package name', () => {
    expect(SERVER_PACKAGE_NAME).toBe('@crw2/server');
  });
});

describe('server text sanitization', () => {
  it('shares secret patterns and JSON-escaped/case-insensitive path masking', () => {
    const secrets = [
      'Authorization: Bearer abcdef1234567890',
      'https://user:pass123@example.com/repo.git',
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'AKIAABCDEFGHIJKLMNOP',
      '-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----',
    ];
    for (const secret of secrets) {
      const cleaned = sanitizeText(secret);
      expect(cleaned).toContain('[REDACTED]');
      expect(cleaned).toBe(redactSecrets(secret));
    }
    expect(sanitizeText(secrets[0]!)).not.toContain('abcdef1234567890');
    expect(sanitizeText(secrets[4]!)).not.toContain('MIIBVQIBADANBgkqhkiG9w0BAQEFAASC');
    const home = os.homedir();
    const escapedHome = JSON.stringify(home).slice(1, -1);
    const jsonPath = JSON.stringify({ p: `${home}\proj` });
    const sanitized = sanitizeText(jsonPath);
    expect(sanitized).not.toContain(escapedHome);
    expect(sanitized).toContain('<home>');
    const fakeAppHome = 'C:\\Users\\Example\\data';
    expect(sanitizeText(`${fakeAppHome}\\settings.json`, fakeAppHome)).toContain('<data>');
    if (process.platform === 'win32') {
      expect(sanitizeText(`${home.toLowerCase()}\\proj`)).toContain('<home>');
    }
  });
});
