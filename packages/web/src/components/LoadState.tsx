import type { LoadPhase } from '../load-state';

export interface LoadStateNoticeProps {
  phase: LoadPhase;
  loadingText: string;
  errorText?: string | null | undefined;
  onRetry: () => void;
  /** Prefix for `${prefix}-loading`, `${prefix}-load-error`, `${prefix}-retry`. */
  testId: string;
}

/**
 * Replaces the empty state while a section is loading or failed its first load,
 * with a retry control so a failure is never presented as "no data".
 */
export function LoadStateNotice({
  phase,
  loadingText,
  errorText,
  onRetry,
  testId,
}: LoadStateNoticeProps): React.JSX.Element | null {
  if (phase === 'ready') return null;
  if (phase === 'loading') {
    return (
      <p className="muted" role="status" data-testid={`${testId}-loading`}>
        {loadingText}
      </p>
    );
  }
  return (
    <div className="notice notice-error" role="alert" data-testid={`${testId}-load-error`}>
      <span>{errorText !== null && errorText !== undefined && errorText.length > 0 ? errorText : '加载失败'}</span>
      <button
        type="button"
        className="btn btn-small"
        data-testid={`${testId}-retry`}
        onClick={onRetry}
      >
        重试
      </button>
    </div>
  );
}
