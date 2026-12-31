import { describe, expect, it } from 'vitest';
import {
  approvalFormReducer,
  createApprovalFormState,
  isApprovalFormBusy,
  type ApprovalFormState,
} from '../src/approval-state';

function apply(state: ApprovalFormState, ...actions: Parameters<typeof approvalFormReducer>[1][]): ApprovalFormState {
  return actions.reduce((current, action) => approvalFormReducer(current, action), state);
}

describe('approval form state keyed by approval id', () => {
  it('keeps reasons and errors isolated per approval when switching tabs', () => {
    let state = createApprovalFormState();
    state = apply(
      state,
      { type: 'reasonChanged', approvalId: 'ap-1', reason: '同意修改' },
      { type: 'submitStarted', approvalId: 'ap-1' },
      { type: 'submitFailed', approvalId: 'ap-1', message: '网络错误' },
      { type: 'submitFinished', approvalId: 'ap-1' },
      // The user switches to ap-2; ap-1's error/reason must not leak.
      { type: 'reasonChanged', approvalId: 'ap-2', reason: '第二条理由' },
    );
    expect(state.errors['ap-1']).toBe('网络错误');
    expect(state.errors['ap-2']).toBeUndefined();
    expect(state.reasons['ap-1']).toBe('同意修改');
    expect(state.reasons['ap-2']).toBe('第二条理由');
  });

  it('clears only the submitted approval reason after success', () => {
    let state = createApprovalFormState();
    state = apply(
      state,
      { type: 'reasonChanged', approvalId: 'ap-1', reason: 'first' },
      { type: 'reasonChanged', approvalId: 'ap-2', reason: 'second' },
      { type: 'submitStarted', approvalId: 'ap-1' },
      { type: 'submitSucceeded', approvalId: 'ap-1' },
      { type: 'submitFinished', approvalId: 'ap-1' },
    );
    expect(state.reasons['ap-1']).toBeUndefined();
    expect(state.reasons['ap-2']).toBe('second');
  });

  it('tracks busy per submission and only clears the matching submission', () => {
    let state = createApprovalFormState();
    expect(isApprovalFormBusy(state)).toBe(false);
    state = apply(state, { type: 'submitStarted', approvalId: 'ap-1' });
    expect(isApprovalFormBusy(state)).toBe(true);
    expect(state.busyId).toBe('ap-1');
    // A late finish from another id must not clear the active busy flag.
    state = apply(state, { type: 'submitFinished', approvalId: 'ap-2' });
    expect(state.busyId).toBe('ap-1');
    state = apply(state, { type: 'submitFinished', approvalId: 'ap-1' });
    expect(state.busyId).toBeNull();
  });

  it('clears the previous error when the user edits that approval reason', () => {
    let state = createApprovalFormState();
    state = apply(
      state,
      { type: 'submitStarted', approvalId: 'ap-1' },
      { type: 'submitFailed', approvalId: 'ap-1', message: '失败' },
      { type: 'submitFinished', approvalId: 'ap-1' },
      { type: 'reasonChanged', approvalId: 'ap-1', reason: '重试' },
    );
    expect(state.errors['ap-1']).toBeUndefined();
    expect(state.reasons['ap-1']).toBe('重试');
  });
});
