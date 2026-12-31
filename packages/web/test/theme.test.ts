import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  THEME_CHANGE_EVENT,
  THEME_STORAGE_KEY,
  applyThemeToRoot,
  getCurrentThemePreference,
  initTheme,
  nextThemePreference,
  normalizeThemePreference,
  readStoredThemePreference,
  readThemeFromRoot,
  setThemePreference,
  subscribeTheme,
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

class FakeDocumentRoot implements ThemeRoot {
  attrs = new Map<string, string>();
  style = { colorScheme: '' };

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('shared theme initialization and current-root reading', () => {
  it('reads the live theme from the root element', () => {
    expect(readThemeFromRoot({ getAttribute: () => 'dark' })).toBe('dark');
    expect(readThemeFromRoot({ getAttribute: () => 'light' })).toBe('light');
    expect(readThemeFromRoot({ getAttribute: () => null })).toBe('system');
    expect(readThemeFromRoot({ getAttribute: () => 'sepia' })).toBe('system');
    expect(readThemeFromRoot(null)).toBe('system');
    expect(
      readThemeFromRoot({
        getAttribute: () => {
          throw new Error('denied');
        },
      }),
    ).toBe('system');
    expect(getCurrentThemePreference({ getAttribute: () => 'dark' })).toBe('dark');
  });

  it('keeps state consistent when storage is disabled by reading/updating the root', () => {
    const root = new FakeDocumentRoot();
    const target = new EventTarget();
    const fakeWindow = {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    };
    const disabledStorage = {
      getItem: () => {
        throw new Error('storage disabled');
      },
      setItem: () => {
        throw new Error('storage disabled');
      },
    };
    vi.stubGlobal('document', { documentElement: root });
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('localStorage', disabledStorage);

    const seen: string[] = [];
    const unsubscribe = subscribeTheme((preference) => seen.push(preference));
    try {
      // initTheme falls back to system without throwing when storage is blocked.
      expect(initTheme()).toBe('system');
      expect(root.getAttribute('data-theme')).toBeNull();

      setThemePreference('dark');
      expect(root.getAttribute('data-theme')).toBe('dark');
      expect(getCurrentThemePreference()).toBe('dark');
      expect(seen).toEqual(['dark']);

      // A late-mounting page (Settings) reads the shared root state rather than
      // storage, so it sees the same preference.
      expect(getCurrentThemePreference()).toBe('dark');

      let dispatchedDetail: unknown = null;
      const listener = (event: Event): void => {
        dispatchedDetail = (event as CustomEvent<unknown>).detail;
      };
      target.addEventListener(THEME_CHANGE_EVENT, listener);
      setThemePreference('light');
      expect(dispatchedDetail).toBe('light');
      expect(root.getAttribute('data-theme')).toBe('light');
      expect(getCurrentThemePreference()).toBe('light');
    } finally {
      unsubscribe();
    }
  });
});
