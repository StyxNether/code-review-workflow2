/**
 * Shared modal keyboard helpers. Modals register on `document` in the capture
 * phase so Tab/Shift+Tab and Escape still work when focus falls back to body
 * after a state transition or a control becomes disabled.
 */
export const FOCUSABLE_SELECTOR =
  'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

const openModals: symbol[] = [];

/** Registers an open modal so only the top-most dialog handles keys. */
export function pushModal(token: symbol): void {
  const existing = openModals.indexOf(token);
  if (existing >= 0) openModals.splice(existing, 1);
  openModals.push(token);
}

/** Removes a modal registration (safe to call more than once). */
export function removeModal(token: symbol): void {
  const existing = openModals.indexOf(token);
  if (existing >= 0) openModals.splice(existing, 1);
}

/** True when `token` is the most recently opened modal still mounted. */
export function isTopModal(token: symbol): boolean {
  return openModals.length > 0 && openModals[openModals.length - 1] === token;
}

export interface FocusableContainer {
  querySelector(selector: string): unknown;
  querySelectorAll(selector: string): ArrayLike<unknown>;
}

export interface FocusableElement {
  focus(): void;
}

/** Lists focusable descendants of a dialog in DOM order. */
export function focusableElements<T extends FocusableElement>(container: FocusableContainer): T[] {
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)) as T[];
}

/** Moves focus to `[data-autofocus]`, else the first control, else the dialog itself. */
export function focusInsideDialog(dialog: FocusableElement & FocusableContainer): void {
  const target =
    (dialog.querySelector('[data-autofocus]') as FocusableElement | null) ??
    focusableElements<FocusableElement>(dialog)[0] ??
    dialog;
  target.focus();
}

/**
 * Keeps Tab/Shift+Tab cycling inside `dialog`. Returns true when the event was
 * handled (and default prevented). `active` defaults to `document.activeElement`.
 */
export function trapTabKey(
  event: {
    key: string;
    shiftKey: boolean;
    preventDefault(): void;
  },
  dialog: FocusableContainer,
  active?: object | null,
): boolean {
  const items = focusableElements<FocusableElement>(dialog);
  if (items.length === 0) {
    event.preventDefault();
    (dialog as unknown as FocusableElement).focus?.();
    return true;
  }
  const first = items[0]!;
  const last = items[items.length - 1]!;
  const current =
    active !== undefined
      ? active
      : typeof document !== 'undefined'
        ? document.activeElement
        : null;
  const inside =
    current !== null &&
    typeof (dialog as unknown as { contains?: (node: unknown) => boolean }).contains === 'function' &&
    (dialog as unknown as { contains: (node: unknown) => boolean }).contains(current) &&
    current !== (dialog as unknown as object);
  if (!inside) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return true;
  }
  if (event.shiftKey && current === first) {
    event.preventDefault();
    last.focus();
    return true;
  }
  if (!event.shiftKey && current === last) {
    event.preventDefault();
    first.focus();
    return true;
  }
  return false;
}
