/** Loading/failure flags for a page section, derived from request outcomes. */
export type LoadPhase = 'loading' | 'error' | 'ready';

export interface LoadFlags {
  loading: boolean;
  loaded: boolean;
  error: string | null;
}

/**
 * A section that already showed data stays `ready` during refreshes; only the
 * first load can render as loading or error instead of the empty state.
 */
export function loadPhase(flags: LoadFlags): LoadPhase {
  if (flags.loaded) return 'ready';
  if (flags.loading) return 'loading';
  if (flags.error !== null) return 'error';
  return 'loading';
}
