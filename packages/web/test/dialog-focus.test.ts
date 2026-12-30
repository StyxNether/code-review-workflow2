import { describe, expect, it } from 'vitest';
import {
  focusInsideDialog,
  focusableElements,
  isTopModal,
  pushModal,
  removeModal,
  trapTabKey,
} from '../src/dialog-focus';

interface FakeElement {
  focusCount: number;
  focus(): void;
}

function element(): FakeElement {
  return {
    focusCount: 0,
    focus() {
      this.focusCount += 1;
    },
  };
}

function fakeDialog(items: FakeElement[], autofocus?: FakeElement) {
  const dialog = {
    focusCount: 0,
    focus() {
      this.focusCount += 1;
    },
    querySelector(selector: string) {
      if (selector === '[data-autofocus]') return autofocus ?? null;
      return null;
    },
    querySelectorAll() {
      return items;
    },
    contains(node: unknown) {
      return items.includes(node as FakeElement) || node === dialog;
    },
  };
  return dialog;
}

function keyEvent(key: string, shiftKey = false) {
  return {
    key,
    shiftKey,
    prevented: false,
    preventDefault() {
      this.prevented = true;
    },
  };
}

describe('dialog focus helpers', () => {
  it('tracks only the top-most modal', () => {
    const first = Symbol('first');
    const second = Symbol('second');
    pushModal(first);
    pushModal(second);
    expect(isTopModal(second)).toBe(true);
    expect(isTopModal(first)).toBe(false);
    removeModal(second);
    expect(isTopModal(first)).toBe(true);
    removeModal(first);
    expect(isTopModal(first)).toBe(false);
  });

  it('lists focusable elements and prefers the autofocus target', () => {
    const first = element();
    const second = element();
    const auto = element();
    const dialog = fakeDialog([first, second], auto);
    expect(focusableElements(dialog)).toEqual([first, second]);
    focusInsideDialog(dialog);
    expect(auto.focusCount).toBe(1);
    focusInsideDialog(fakeDialog([first, second]));
    expect(first.focusCount).toBe(1);
    const empty = fakeDialog([]);
    focusInsideDialog(empty);
    expect(empty.focusCount).toBe(1);
  });

  it('wraps Tab and Shift+Tab inside the dialog', () => {
    const first = element();
    const last = element();
    const dialog = fakeDialog([first, last]);

    const forward = keyEvent('Tab');
    expect(trapTabKey(forward, dialog, last)).toBe(true);
    expect(forward.prevented).toBe(true);
    expect(first.focusCount).toBe(1);

    const backward = keyEvent('Tab', true);
    expect(trapTabKey(backward, dialog, first)).toBe(true);
    expect(last.focusCount).toBe(1);

    const middle = keyEvent('Tab');
    expect(trapTabKey(middle, dialog, element())).toBe(true);
    expect(first.focusCount).toBe(2);
  });

  it('pulls focus back when the active element escaped the dialog', () => {
    const first = element();
    const last = element();
    const dialog = fakeDialog([first, last]);
    const escaped = keyEvent('Tab', true);
    expect(trapTabKey(escaped, dialog, element())).toBe(true);
    expect(last.focusCount).toBe(1);

    const empty = fakeDialog([]);
    const event = keyEvent('Tab');
    expect(trapTabKey(event, empty, null)).toBe(true);
    expect(event.prevented).toBe(true);
    expect(empty.focusCount).toBe(1);
  });
});
