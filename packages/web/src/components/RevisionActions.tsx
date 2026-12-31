export interface RevisionActionsProps {
  reason: string;
  reasonError: string | null;
  busy: boolean;
  disabled: boolean;
  onReasonChange: (value: string) => void;
  onApprove: () => void;
  onReject: () => void;
}

/** Approve/reject controls for one proposed Spec revision. */
export function RevisionActions({
  reason,
  reasonError,
  busy,
  disabled,
  onReasonChange,
  onApprove,
  onReject,
}: RevisionActionsProps): React.JSX.Element {
  return (
    <div className="revision-actions">
      <input
        data-testid="patch-decision-reason"
        aria-label="批准或拒绝理由（可选）"
        aria-invalid={reasonError !== null}
        placeholder="批准/拒绝理由（可选）"
        value={reason}
        onChange={(event) => onReasonChange(event.target.value)}
      />
      <button
        type="button"
        className="btn btn-primary btn-small"
        data-testid="approve-patch-btn"
        disabled={busy || disabled}
        onClick={onApprove}
      >
        批准
      </button>
      <button
        type="button"
        className="btn btn-danger btn-small"
        data-testid="reject-patch-btn"
        disabled={busy || disabled}
        onClick={onReject}
      >
        拒绝
      </button>
      {reasonError !== null && (
        <span className="field-error" role="alert" data-testid="patch-decision-reason-error">
          {reasonError}
        </span>
      )}
    </div>
  );
}
