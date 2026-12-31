import { errorMessage } from './api';
import type { LatestRequestGate } from './latest-request';

/**
 * True only when `detail` is loaded and belongs to the active selection.
 * Pages use this before rendering detail-bound controls or running actions so
 * a late response from a previously selected item can never leak into the
 * newly selected item's view.
 */
export function isDetailForSelection<T>(
  detail: T | null,
  selectedId: string | null,
  idOf: (detail: T) => string,
): detail is T {
  return detail !== null && selectedId !== null && idOf(detail) === selectedId;
}

/** Returns `detail` when it matches the active selection, otherwise null. */
export function detailForSelection<T>(
  detail: T | null,
  selectedId: string | null,
  idOf: (detail: T) => string,
): T | null {
  return isDetailForSelection(detail, selectedId, idOf) ? detail : null;
}

export interface GatedDetailRequest<T> {
  gate: LatestRequestGate;
  load: () => Promise<T>;
  onSuccess: (detail: T) => void;
  onError: (message: string) => void;
}

/**
 * Runs one detail fetch through a latest-request gate. Only the most recent
 * request may apply its result; slower earlier responses are dropped silently.
 */
export async function loadGatedDetail<T>(request: GatedDetailRequest<T>): Promise<T | null> {
  const seq = request.gate.next();
  try {
    const detail = await request.load();
    if (!request.gate.isCurrent(seq)) return null;
    request.onSuccess(detail);
    return detail;
  } catch (caught) {
    if (request.gate.isCurrent(seq)) request.onError(errorMessage(caught));
    return null;
  }
}
