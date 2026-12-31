/** Keeps a session selection valid after the list is replaced by a bootstrap refresh. */
export function reconcileSelectedSession(
  previousSelectedId: string | null,
  sessions: readonly { readonly id: string }[],
): string | null {
  if (
    previousSelectedId !== null &&
    sessions.some((session) => session.id === previousSelectedId)
  ) {
    return previousSelectedId;
  }
  return sessions[0]?.id ?? null;
}
