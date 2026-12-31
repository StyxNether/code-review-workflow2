import { describe, expect, it, vi } from 'vitest';
import {
  createModalFocusController,
  type ModalDocumentLike,
} from '../src/dialog-focus';

class FakeDocument implements ModalDocumentLike {
  activeElement: unknown = null;
  keydownListeners: Array<(event: KeyboardEvent) => void> = [];

  addEventListener(
    type: string,
    listener: (event: KeyboardEvent) => void,
    capture?: boolean,
  ): void {
    if (type === 'keydown' && capture === true) this.keydownListeners.push(listener);
  }

  removeEventListener(
    type: string,
    listener: (event: KeyboardEvent) => void,
    capture?: boolean,
  ): void {
    if (type !== 'keydown' || capture !== true) return;
    const index = this.keydownListeners.indexOf(listener);
    if (index >= 0) this.keydownListeners.splice(index, 1);
  }

  dispatchKey(event: KeyboardEvent): void {
    for (const listener of [...this.keydownListeners]) listener(event);
  }
}

class FakeElement {
  focusCount = 0;
  isConnected = true;

  constructor(private readonly doc: FakeDocument) {}

  focus(): void {
    this.focusCount += 1;
    this.doc.activeElement = this;
  }
}

class FakeDialog extends FakeElement {
  constructor(
    doc: FakeDocument,
    private readonly items: FakeElement[],
    private readonly autofocus: FakeElement | null,
  ) {
    super(doc);
  }

  querySelector(selector: string): unknown {
    return selector === '[data-autofocus]' ? this.autofocus : null;
  }

  querySelectorAll(): ArrayLike<unknown> {
    return this.items;
  }

  contains(node: unknown): boolean {
    return node === this || this.items.includes(node as FakeElement);
  }
}

function keyEvent(key: string, shiftKey = false): KeyboardEvent {
  return {
    key,
    shiftKey,
    preventDefault: vi.fn(),
  } as unknown as KeyboardEvent;
}

describe('approval modal focus controller', () => {
  it('keeps the textarea focused when the approval list grows from 1 to 2', () => {
    const doc = new FakeDocument();
    const trigger = new FakeElement(doc);
    doc.activeElement = trigger;
    const autofocus = new FakeElement(doc);
    const textarea = new FakeElement(doc);
    const dialog = new FakeDialog(doc, [autofocus, textarea], autofocus);
    const onDismiss = vi.fn();
    const controller = createModalFocusController({ document: doc });

    controller.sync(true, dialog, onDismiss);
    expect(controller.isOpen()).toBe(true);
    expect(doc.activeElement).toBe(autofocus);

    // The user moves focus into the reason textarea and starts typing.
    textarea.focus();
    expect(doc.activeElement).toBe(textarea);

    // A new approval arrives while the modal stays open: React runs the
    // component effect again with open=true, which must be a no-op.
    controller.sync(true, dialog, onDismiss);
    expect(doc.activeElement).toBe(textarea);
    expect(textarea.focusCount).toBe(1);
    expect(trigger.focusCount).toBe(0);
    expect(autofocus.focusCount).toBe(1);

    // Escape still reaches the single registered listener.
    const escape = keyEvent('Escape');
    doc.dispatchKey(escape);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(escape.preventDefault).toHaveBeenCalledTimes(1);

    // Closing restores focus to the control that opened the modal.
    controller.close();
    expect(doc.activeElement).toBe(trigger);
    expect(trigger.focusCount).toBe(1);
    expect(doc.keydownListeners).toHaveLength(0);
    controller.close();
    expect(trigger.focusCount).toBe(1);
  });

  it('closes through sync(false) and captures a fresh trigger on reopen', () => {
    const doc = new FakeDocument();
    const firstTrigger = new FakeElement(doc);
    doc.activeElement = firstTrigger;
    const autofocus = new FakeElement(doc);
    const dialog = new FakeDialog(doc, [autofocus], autofocus);
    const controller = createModalFocusController({ document: doc });

    controller.sync(false, dialog, vi.fn());
    expect(controller.isOpen()).toBe(false);
    expect(doc.keydownListeners).toHaveLength(0);

    controller.sync(true, dialog, vi.fn());
    expect(doc.activeElement).toBe(autofocus);

    // visible flips to false while approvals become empty.
    controller.sync(false, dialog, vi.fn());
    expect(controller.isOpen()).toBe(false);
    expect(doc.activeElement).toBe(firstTrigger);
    expect(doc.keydownListeners).toHaveLength(0);

    const secondTrigger = new FakeElement(doc);
    doc.activeElement = secondTrigger;
    controller.sync(true, dialog, vi.fn());
    expect(doc.activeElement).toBe(autofocus);
    controller.close();
    expect(doc.activeElement).toBe(secondTrigger);
  });

  it('traps Tab inside the dialog and handles non-top modals safely', () => {
    const doc = new FakeDocument();
    doc.activeElement = new FakeElement(doc);
    const autofocus = new FakeElement(doc);
    const textarea = new FakeElement(doc);
    const dialog = new FakeDialog(doc, [autofocus, textarea], autofocus);
    const controller = createModalFocusController({ document: doc });

    controller.sync(true, dialog, vi.fn());
    // Focus is on the first focusable control; Shift+Tab wraps to the last.
    const backward = keyEvent('Tab', true);
    doc.dispatchKey(backward);
    expect(backward.preventDefault).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(textarea);
    controller.close();
  });
});
