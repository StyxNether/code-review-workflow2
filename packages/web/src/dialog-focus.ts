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

/** Minimal document surface used by the modal focus lifecycle. */
export interface ModalDocumentLike {
  activeElement: unknown;
  addEventListener(type: string, listener: (event: KeyboardEvent) => void, capture?: boolean): void;
  removeEventListener(
    type: string,
    listener: (event: KeyboardEvent) => void,
    capture?: boolean,
  ): void;
}

export interface ModalFocusController {
  /**
   * Synchronizes the focus lifecycle with the latest render. Repeating
   * `open=true` while already open is a no-op, so approval list updates do not
   * restore/refocus and steal the user's current focus.
   */
  sync(
    open: boolean,
    dialog: (FocusableElement & FocusableContainer) | null,
    onEscape: () => void,
  ): void;
  /** Ends the session, removes global listeners and restores previous focus. */
  close(): void;
  isOpen(): boolean;
}

function captureFocusTarget(value: unknown): FocusableElement | null {
  if (value === null || typeof value !== 'object') return null;
  const candidate = value as { focus?: unknown };
  if (typeof candidate.focus !== 'function') return null;
  return candidate as unknown as FocusableElement;
}

/** Creates the focus trap/Escape/restore lifecycle used by modal dialogs. */
export function createModalFocusController(
  options: { document?: ModalDocumentLike } = {},
): ModalFocusController {
  const doc =
    options.document ??
    (typeof document !== 'undefined' ? (document as unknown as ModalDocumentLike) : null);
  let open = false;
  let token: symbol | null = null;
  let previousFocus: FocusableElement | null = null;
  let activeDialog: (FocusableElement & FocusableContainer) | null = null;
  let keydown: ((event: KeyboardEvent) => void) | null = null;

  const close = (): void => {
    if (!open) return;
    open = false;
    if (doc !== null && keydown !== null) {
      doc.removeEventListener('keydown', keydown, true);
    }
    if (token !== null) removeModal(token);
    keydown = null;
    token = null;
    activeDialog = null;
    const target = previousFocus;
    previousFocus = null;
    const targetConnected = (target as unknown as { isConnected?: boolean } | null)?.isConnected;
    if (target !== null && targetConnected !== false) {
      try {
        target.focus();
      } catch {
        // The trigger may have been removed after the state transition.
      }
    }
  };

  return {
    sync(nextOpen, dialog, onEscape) {
      if (nextOpen === open) return;
      if (!nextOpen) {
        close();
        return;
      }
      open = true;
      token = Symbol('approval-modal');
      previousFocus = captureFocusTarget(doc?.activeElement ?? null);
      pushModal(token);
      activeDialog = dialog;
      if (dialog !== null) focusInsideDialog(dialog);
      keydown = (event: KeyboardEvent): void => {
        if (token === null || !isTopModal(token)) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          onEscape();
          return;
        }
        if (event.key === 'Tab' && activeDialog !== null) {
          trapTabKey(event, activeDialog);
        }
      };
      doc?.addEventListener('keydown', keydown, true);
    },
    close,
    isOpen() {
      return open;
    },
  };
}
