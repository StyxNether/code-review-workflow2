import { useEffect, useId, useRef, useState } from 'react';
import type { ApprovalDto } from '@crw2/workflow/protocol';
import { errorMessage } from '../api';
import { focusInsideDialog, isTopModal, pushModal, removeModal, trapTabKey } from '../dialog-focus';
import { JsonView } from './JsonView';

export interface ApprovalModalProps {
  approvals: ApprovalDto[];
  visible: boolean;
  onDecide: (approvalId: string, decision: 'approve' | 'deny', reason?: string) => Promise<void>;
  onDismiss: () => void;
}

const KIND_LABEL: Record<string, string> = {
  human_approval: '人工确认',
  deletion: '删除审批',
  tool: '工具调用审批',
  plan: '动态计划审批',
  spec_patch: 'Spec 补丁审批',
};

const DEFAULT_PROMPT: Record<string, string> = {
  human_approval: '请确认是否继续该工作流节点。',
  deletion: '是否批准删除该文件？',
  tool: '是否允许该工具调用？',
  plan: '是否批准执行该受限动态计划？',
  spec_patch: '是否批准该 Spec 补丁提案？',
};

/**
 * Global approval modal (Design §12): human, deletion, tool, plan and spec
 * patch approvals with dialog semantics, Tab focus trap, Escape dismiss and
 * focus restoration to the triggering control.
 */
export function ApprovalModal({
  approvals,
  visible,
  onDecide,
  onDismiss,
}: ApprovalModalProps): React.JSX.Element | null {
  const [reason, setReason] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const onDismissRef = useRef(onDismiss);

  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  useEffect(() => {
    if (index >= approvals.length) setIndex(0);
  }, [approvals.length, index]);
  useEffect(() => {
    setReason('');
    setError(null);
  }, [approvals[index]?.id]);

  useEffect(() => {
    if (!visible || approvals.length === 0) return;
    const token = Symbol('approval-modal');
    const previousFocus =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    pushModal(token);
    const dialog = dialogRef.current;
    if (dialog !== null) focusInsideDialog(dialog);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isTopModal(token)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onDismissRef.current();
        return;
      }
      if (event.key === 'Tab' && dialogRef.current !== null) {
        trapTabKey(event, dialogRef.current);
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      removeModal(token);
      if (previousFocus !== null && previousFocus.isConnected) {
        try {
          previousFocus.focus();
        } catch {
          // The trigger may have been removed after the state transition.
        }
      }
    };
  }, [visible, approvals.length]);

  if (!visible || approvals.length === 0) return null;
  const current = approvals[Math.min(index, approvals.length - 1)]!;
  const submit = async (decision: 'approve' | 'deny'): Promise<void> => {
    setBusyId(current.id);
    setError(null);
    try {
      await onDecide(current.id, decision, reason.trim().length > 0 ? reason.trim() : undefined);
      setReason('');
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="modal-overlay" data-testid="approval-modal">
      <div
        ref={dialogRef}
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="modal-head">
          <h2 id={titleId}>审批请求（{approvals.length}）</h2>
          <button
            type="button"
            className="btn btn-small"
            data-testid="approval-dismiss-btn"
            data-autofocus
            onClick={onDismiss}
          >
            稍后处理
          </button>
        </div>
        {approvals.length > 1 && (
          <div className="modal-tabs" role="tablist" aria-label="待审批列表">
            {approvals.map((item, itemIndex) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={itemIndex === index}
                className={`chip ${itemIndex === index ? 'chip-active' : ''}`}
                onClick={() => setIndex(itemIndex)}
              >
                {KIND_LABEL[item.kind] ?? item.kind} · {item.runId}
              </button>
            ))}
          </div>
        )}
        <div className="modal-body">
          <div className="approval-header">
            <span className={`badge badge-${current.kind}`}>{KIND_LABEL[current.kind] ?? current.kind}</span>
            <span className="muted">
              {current.runId} / {current.nodeId}
            </span>
          </div>
          <p className="approval-prompt">{current.prompt ?? DEFAULT_PROMPT[current.kind] ?? '请确认该审批请求'}</p>
          {current.kind === 'deletion' && (
            <div className="approval-details" data-testid="deletion-approval-details">
              <div className="kv-grid">
                <span className="kv-label">路径</span>
                <code data-testid="approval-deletion-path">{current.path ?? String((current.payload as { path?: string })?.path ?? '')}</code>
                <span className="kv-label">SHA-256</span>
                <code data-testid="approval-deletion-sha">{current.sha256 ?? String((current.payload as { sha256?: string })?.sha256 ?? '')}</code>
                <span className="kv-label">大小</span>
                <span data-testid="approval-deletion-size">
                  {String(current.size ?? (current.payload as { size?: number })?.size ?? 0)} 字节
                </span>
                <span className="kv-label">理由</span>
                <span data-testid="approval-deletion-reason">
                  {current.reason ?? String((current.payload as { reason?: string })?.reason ?? '')}
                </span>
              </div>
            </div>
          )}
          {current.kind !== 'deletion' && (
            <JsonView value={current.payload} label="审批载荷" defaultOpen={current.kind === 'plan'} testId="approval-payload" />
          )}
          <label className="field">
            <span>理由（可选）</span>
            <textarea
              data-testid="approval-reason"
              value={reason}
              rows={3}
              placeholder="填写批准或拒绝的理由"
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          {error !== null && (
            <div className="notice notice-error" role="alert">
              {error}
            </div>
          )}
        </div>
        <div className="modal-actions">
          <button
            type="button"
            className="btn btn-danger"
            data-testid="deny-btn"
            disabled={busyId !== null}
            onClick={() => void submit('deny')}
          >
            拒绝
          </button>
          <button
            type="button"
            className="btn btn-primary"
            data-testid="approve-btn"
            disabled={busyId !== null}
            onClick={() => void submit('approve')}
          >
            批准
          </button>
        </div>
      </div>
    </div>
  );
}
