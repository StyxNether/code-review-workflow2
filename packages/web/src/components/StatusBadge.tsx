/** Colored status badge shared by run/session/approval views. */
export function StatusBadge({
  status,
  label,
  testId,
}: {
  status: string;
  label?: string;
  testId?: string;
}): React.JSX.Element {
  return (
    <span className={`badge badge-status badge-status-${status}`} data-testid={testId} data-status={status}>
      {label ?? status}
    </span>
  );
}
