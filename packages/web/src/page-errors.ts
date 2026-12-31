/**
 * Separates loader failures from user-action failures so a successful reload
 * clears only the stale load error while an action error stays visible until
 * the next action attempt.
 */
export interface PageErrorState {
  readonly loadErrors: Readonly<Record<string, string | undefined>>;
  readonly actionError: string | null;
}

export function createPageErrorState(): PageErrorState {
  return { loadErrors: {}, actionError: null };
}

export function setLoadError(state: PageErrorState, source: string, message: string): PageErrorState {
  return { ...state, loadErrors: { ...state.loadErrors, [source]: message } };
}

/** Clears one loader's error; a no-op when that loader has no recorded error. */
export function clearLoadError(state: PageErrorState, source: string): PageErrorState {
  if (state.loadErrors[source] === undefined) return state;
  const loadErrors = { ...state.loadErrors };
  delete loadErrors[source];
  return { ...state, loadErrors };
}

export function setActionError(state: PageErrorState, message: string): PageErrorState {
  return { ...state, actionError: message };
}

export function clearActionError(state: PageErrorState): PageErrorState {
  return state.actionError === null ? state : { ...state, actionError: null };
}

export function hasLoadError(state: PageErrorState): boolean {
  return Object.values(state.loadErrors).some(
    (message) => message !== undefined && message.length > 0,
  );
}

/** Action errors win over load errors in the combined banner. */
export function visibleError(
  state: PageErrorState,
  order: readonly string[] = Object.keys(state.loadErrors),
): string | null {
  if (state.actionError !== null) return state.actionError;
  for (const source of order) {
    const message = state.loadErrors[source];
    if (message !== undefined && message.length > 0) return message;
  }
  return null;
}
