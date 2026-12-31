import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

function blockAt(selector: string): string {
  const selectorIndex = css.indexOf(selector);
  expect(selectorIndex, `selector ${selector}`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', selectorIndex);
  const close = css.indexOf('}', open);
  expect(open).toBeGreaterThan(selectorIndex);
  expect(close).toBeGreaterThan(open);
  return css.slice(open + 1, close);
}

function tokens(block: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const match of block.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    const name = match[1];
    const value = match[2]?.trim();
    if (name !== undefined && value !== undefined) result[name] = value;
  }
  return result;
}

function luminance(hex: string): number {
  const normalized = hex.replace('#', '');
  const full =
    normalized.length === 3
      ? normalized
          .split('')
          .map((part) => part + part)
          .join('')
      : normalized;
  const channels = [0, 2, 4].map((offset) => {
    const channel = Number.parseInt(full.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
}

function contrastRatio(foreground: string, background: string): number {
  const first = luminance(foreground);
  const second = luminance(background);
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

describe('theme color tokens and danger button contrast', () => {
  it('defines danger-ink per theme with AA contrast against danger backgrounds', () => {
    const blocks = {
      light: tokens(blockAt(':root {')),
      darkExplicit: tokens(blockAt(":root[data-theme='dark'] {")),
      darkSystem: tokens(blockAt(':root:not([data-theme=\'light\']) {')),
    };
    for (const [name, theme] of Object.entries(blocks)) {
      expect(theme.danger, `${name} danger`).toMatch(/^#[0-9a-f]{6}$/i);
      expect(theme['danger-ink'], `${name} danger-ink`).toMatch(/^#[0-9a-f]{6}$/i);
      const ratio = contrastRatio(theme['danger-ink']!, theme.danger!);
      expect(ratio, `${name} danger contrast ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
    }
    // The dark theme must not keep white ink on the light-red danger fill.
    expect(contrastRatio('#ffffff', blocks.darkExplicit.danger!)).toBeLessThan(4.5);
    expect(blocks.darkExplicit['danger-ink']).not.toBe('#ffffff');
  });

  it('uses the danger-ink token in .btn-danger instead of hard-coded white', () => {
    const rule = blockAt('.btn-danger {');
    expect(rule).toContain('color: var(--danger-ink)');
    expect(rule).not.toContain('#fff');
  });
});

describe('chip rules', () => {
  it('has a single .chip rule before .chip-active so active chips keep their highlight', () => {
    const baseRule = /^\.chip\s*\{/gm;
    const baseMatches = [...css.matchAll(baseRule)];
    expect(baseMatches).toHaveLength(1);
    const baseIndex = baseMatches[0]!.index ?? 0;
    const activeIndex = css.indexOf('.chip-active {');
    expect(activeIndex).toBeGreaterThan(baseIndex);
    expect(css.indexOf('.chip {', activeIndex)).toBe(-1);

    const activeBlock = blockAt('.chip-active {');
    expect(activeBlock).toContain('border-color: var(--accent)');
    expect(activeBlock).toContain('background: var(--accent-soft)');
  });
});
