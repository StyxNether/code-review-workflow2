/**
 * Approval dialog form state keyed by approval id so a late success/error
 * never clears or paints the reason/error of whichever approval is on screen.
 */
export interface ApprovalFormState {
  readonly reasons: Readonly<Record<string, string>>;
  readonly errors: Readonly<Record<string, string>>;
  readonly busyId: string | null;
}

export type ApprovalFormAction =
  | { type: 'reasonChanged'; approvalId: string; reason: string }
  | { type: 'submitStarted'; approvalId: string }
  | { type: 'submitSucceeded'; approvalId: string }
  | { type: 'submitFailed'; approvalId: string; message: string }
  | { type: 'submitFinished'; approvalId: string };

export function createApprovalFormState(): ApprovalFormState {
  return { reasons: {}, errors: {}, busyId: null };
}

function without<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  if (!(key in record)) return { ...record };
  const next = { ...record };
  delete next[key];
  return next;
}

export function isApprovalFormBusy(state: ApprovalFormState): boolean {
  return state.busyId !== null;
}

export function approvalFormReducer(
  state: ApprovalFormState,
  action: ApprovalFormAction,
): ApprovalFormState {
  switch (action.type) {
    case 'reasonChanged':
      return {
        ...state,
        reasons: { ...state.reasons, [action.approvalId]: action.reason },
        errors: without(state.errors, action.approvalId),
      };
    case 'submitStarted':
      return {
        ...state,
        busyId: action.approvalId,
        errors: without(state.errors, action.approvalId),
      };
    case 'submitSucceeded':
      return {
        ...state,
        reasons: without(state.reasons, action.approvalId),
        errors: without(state.errors, action.approvalId),
      };
    case 'submitFailed':
      return {
        ...state,
        errors: { ...state.errors, [action.approvalId]: action.message },
      };
    case 'submitFinished':
      return state.busyId === action.approvalId ? { ...state, busyId: null } : state;
  }
}
