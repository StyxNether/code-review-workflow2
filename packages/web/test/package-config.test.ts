import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const packageJson = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;
const viteConfig = readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8');

describe('web package manifest and dev server config', () => {
  it('does not advertise Vite-less library entry points', () => {
    expect(packageJson.main).toBeUndefined();
    expect(packageJson.types).toBeUndefined();
    expect(packageJson.exports).toBeUndefined();
    expect(packageJson.private).toBe(true);
    expect(packageJson.build ?? (packageJson.scripts as Record<string, string>).build).toBe(
      'vite build',
    );
    expect(String(packageJson.description)).toContain('Vite');
  });

  it('provides an opt-in Vite dev proxy for /api with loopback Origin rewriting', () => {
    expect(viteConfig).toContain('CRW2_WEB_API_TARGET');
    expect(viteConfig).toContain("'/api'");
    expect(viteConfig).toContain('proxy');
    expect(viteConfig).toContain("setHeader('origin'");
  });
});
