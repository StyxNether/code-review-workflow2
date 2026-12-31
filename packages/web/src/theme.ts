export type ThemePreference = 'system' | 'light' | 'dark';

export const THEME_STORAGE_KEY = 'crw2-theme';
export const THEME_CHANGE_EVENT = 'crw2-theme-changed';

const THEME_CYCLE: readonly ThemePreference[] = ['system', 'light', 'dark'];

/** Validates an arbitrary stored/input value as a theme preference. */
export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

/** Parses persisted text, falling back to `system` for missing/invalid values. */
export function normalizeThemePreference(value: string | null | undefined): ThemePreference {
  return isThemePreference(value) ? value : 'system';
}

/** Cycles system → light → dark → system for the topbar toggle. */
export function nextThemePreference(current: ThemePreference): ThemePreference {
  const index = THEME_CYCLE.indexOf(current);
  return THEME_CYCLE[(index + 1) % THEME_CYCLE.length] ?? 'system';
}

/** Human-readable label for theme controls. */
export function themeLabel(preference: ThemePreference): string {
  if (preference === 'light') return '浅色';
  if (preference === 'dark') return '深色';
  return '跟随系统';
}

export interface ThemeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ThemeRoot {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  style: { colorScheme: string };
}

export interface ThemeRootReadable {
  getAttribute?(name: string): string | null;
}

let currentPreference: ThemePreference = 'system';

/** Reads the theme currently applied to a root element (`data-theme`). */
export function readThemeFromRoot(root: ThemeRootReadable | null | undefined): ThemePreference {
  if (root === null || root === undefined || typeof root.getAttribute !== 'function') {
    return 'system';
  }
  try {
    const value = root.getAttribute('data-theme');
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}

/**
 * Shared current theme reader. Prefers the live document root so storage being
 * unavailable cannot leave a late-mounting page on a different preference.
 */
export function getCurrentThemePreference(root?: ThemeRootReadable | null): ThemePreference {
  if (root !== undefined) return readThemeFromRoot(root);
  if (typeof document !== 'undefined') {
    const rootElement = document.documentElement as unknown as ThemeRootReadable;
    if (typeof rootElement?.getAttribute === 'function') return readThemeFromRoot(rootElement);
  }
  return currentPreference;
}

/** Reads the persisted preference; storage errors (private mode) degrade to system. */
export function readStoredThemePreference(storage: ThemeStorage | null | undefined): ThemePreference {
  if (storage === null || storage === undefined) return 'system';
  try {
    return normalizeThemePreference(storage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

/**
 * Applies a preference to the document root. `system` removes `data-theme`
 * (CSS `prefers-color-scheme` takes over); explicit light/dark pins it.
 */
export function applyThemeToRoot(root: ThemeRoot, preference: ThemePreference): void {
  if (preference === 'system') {
    root.removeAttribute('data-theme');
  } else {
    root.setAttribute('data-theme', preference);
  }
  root.style.colorScheme = preference === 'system' ? 'light dark' : preference;
}

/** Returns localStorage when accessible; property access itself may throw. */
function safeLocalStorage(): ThemeStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Reads, applies and returns the current browser theme preference. */
export function initTheme(): ThemePreference {
  const preference = readStoredThemePreference(safeLocalStorage());
  currentPreference = preference;
  if (typeof document !== 'undefined') {
    applyThemeToRoot(document.documentElement, preference);
  }
  return preference;
}

/** Persists, applies and notifies listeners about a new theme preference. */
export function setThemePreference(preference: ThemePreference): void {
  currentPreference = preference;
  try {
    safeLocalStorage()?.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Storage may be unavailable (private mode); the root element and shared
    // in-memory state still update for this page view.
  }
  if (typeof document !== 'undefined') {
    applyThemeToRoot(document.documentElement, preference);
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(THEME_CHANGE_EVENT, { detail: preference }));
  }
}

/** Subscribes to theme changes from any control; returns an unsubscribe fn. */
export function subscribeTheme(listener: (preference: ThemePreference) => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const handler = (event: Event): void => {
    const detail = (event as CustomEvent<unknown>).detail;
    listener(isThemePreference(detail) ? detail : 'system');
  };
  window.addEventListener(THEME_CHANGE_EVENT, handler);
  return () => window.removeEventListener(THEME_CHANGE_EVENT, handler);
}
