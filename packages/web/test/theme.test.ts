import { describe, expect, it } from 'vitest';
import {
  THEME_STORAGE_KEY,
  applyThemeToRoot,
  nextThemePreference,
  normalizeThemePreference,
  readStoredThemePreference,
  themeLabel,
  type ThemeRoot,
} from '../src/theme';

function fakeRoot(): ThemeRoot & { attrs: Map<string, string> } {
  const attrs = new Map<string, string>();
  return {
    attrs,
    style: { colorScheme: '' },
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    },
    removeAttribute(name: string) {
      attrs.delete(name);
    },
  };
}

describe('theme helpers', () => {
  it('normalizes stored values and falls back to system', () => {
    expect(normalizeThemePreference('dark')).toBe('dark');
    expect(normalizeThemePreference('light')).toBe('light');
    expect(normalizeThemePreference('system')).toBe('system');
    expect(normalizeThemePreference(null)).toBe('system');
    expect(normalizeThemePreference('sepia')).toBe('system');
  });

  it('cycles system → light → dark → system', () => {
    expect(nextThemePreference('system')).toBe('light');
    expect(nextThemePreference('light')).toBe('dark');
    expect(nextThemePreference('dark')).toBe('system');
  });

  it('applies explicit themes and clears the attribute for system', () => {
    const root = fakeRoot();
    applyThemeToRoot(root, 'dark');
    expect(root.attrs.get('data-theme')).toBe('dark');
    expect(root.style.colorScheme).toBe('dark');
    applyThemeToRoot(root, 'light');
    expect(root.attrs.get('data-theme')).toBe('light');
    expect(root.style.colorScheme).toBe('light');
    applyThemeToRoot(root, 'system');
    expect(root.attrs.has('data-theme')).toBe(false);
    expect(root.style.colorScheme).toBe('light dark');
  });

  it('reads persisted theme safely when storage is missing or throws', () => {
    expect(readStoredThemePreference(null)).toBe('system');
    expect(
      readStoredThemePreference({
        getItem(key: string) {
          return key === THEME_STORAGE_KEY ? 'dark' : null;
        },
        setItem: () => undefined,
      }),
    ).toBe('dark');
    expect(
      readStoredThemePreference({
        getItem() {
          throw new Error('storage disabled');
        },
        setItem: () => undefined,
      }),
    ).toBe('system');
    expect(
      readStoredThemePreference({
        getItem: () => 'invalid',
        setItem: () => undefined,
      }),
    ).toBe('system');
  });

  it('labels each preference for controls', () => {
    expect(themeLabel('system')).toBe('跟随系统');
    expect(themeLabel('light')).toBe('浅色');
    expect(themeLabel('dark')).toBe('深色');
  });
});
