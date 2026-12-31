import { useEffect, useId, useReducer, useRef, useState } from 'react';
import type { ApprovalDto } from '@crw2/workflow/protocol';
import {
  approvalFormReducer,
  createApprovalFormState,
  isApprovalFormBusy,
} from '../approval-state';
import { errorMessage } from '../api';
import { createModalFocusController, type ModalFocusController } from '../dialog-focus';
import { nextTabIndex } from '../tabs';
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
  const [form, dispatch] = useReducer(approvalFormReducer, undefined, createApprovalFormState);
  const [index, setIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const tabBaseId = useId().replace(/:/g, '');
  const onDismissRef = useRef(onDismiss);
  const focusController = useRef<ModalFocusController | null>(null);
  if (focusController.current === null) {
    focusController.current = createModalFocusController();
  }
  const isOpen = visible && approvals.length > 0;

  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  useEffect(() => {
    if (index >= approvals.length) setIndex(0);
  }, [approvals.length, index]);

  useEffect(() => {
    // Runs after every render, but the controller only opens/closes when the
    // open state itself flips. Approval list updates therefore keep the
    // current focus (e.g. a reason being typed) inside the dialog.
    focusController.current?.sync(isOpen, dialogRef.current, () => onDismissRef.current());
  });
  useEffect(() => () => focusController.current?.close(), []);

  if (!isOpen) return null;
  const currentIndex = Math.min(index, approvals.length - 1);
  const current = approvals[currentIndex]!;
  const hasTabs = approvals.length > 1;
  const panelId = `approval-panel-${tabBaseId}`;
  const tabId = (itemIndex: number): string => `approval-tab-${tabBaseId}-${itemIndex}`;
  const busy = isApprovalFormBusy(form);
  const reason = form.reasons[current.id] ?? '';
  const error = form.errors[current.id] ?? null;

  const selectTab = (nextIndex: number): void => {
    if (busy) return;
    setIndex(nextIndex);
  };

  const handleTabKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    itemIndex: number,
  ): void => {
    if (busy) return;
    const next = nextTabIndex(itemIndex, event.key, approvals.length);
    if (next === null) return;
    event.preventDefault();
    selectTab(next);
    if (typeof document !== 'undefined') document.getElementById(tabId(next))?.focus();
  };

  const submit = async (decision: 'approve' | 'deny'): Promise<void> => {
    const approvalId = current.id;
    const trimmedReason = reason.trim();
    dispatch({ type: 'submitStarted', approvalId });
    try {
      await onDecide(
        approvalId,
        decision,
        trimmedReason.length > 0 ? trimmedReason : undefined,
      );
      dispatch({ type: 'submitSucceeded', approvalId });
    } catch (caught) {
      dispatch({ type: 'submitFailed', approvalId, message: errorMessage(caught) });
    } finally {
      dispatch({ type: 'submitFinished', approvalId });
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
        {hasTabs && (
          <div className="modal-tabs" role="tablist" aria-label="待审批列表">
            {approvals.map((item, itemIndex) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                id={tabId(itemIndex)}
                aria-selected={itemIndex === currentIndex}
                aria-controls={panelId}
                tabIndex={itemIndex === currentIndex ? 0 : -1}
                disabled={busy}
                className={`chip ${itemIndex === currentIndex ? 'chip-active' : ''}`}
                onClick={() => selectTab(itemIndex)}
                onKeyDown={(event) => handleTabKeyDown(event, itemIndex)}
              >
                {KIND_LABEL[item.kind] ?? item.kind} · {item.runId}
              </button>
            ))}
          </div>
        )}
        <div
          className="modal-body"
          role={hasTabs ? 'tabpanel' : undefined}
          id={hasTabs ? panelId : undefined}
          aria-labelledby={hasTabs ? tabId(currentIndex) : undefined}
        >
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
              disabled={busy}
              placeholder="填写批准或拒绝的理由"
              onChange={(event) =>
                dispatch({ type: 'reasonChanged', approvalId: current.id, reason: event.target.value })
              }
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
            disabled={busy}
            onClick={() => void submit('deny')}
          >
            拒绝
          </button>
          <button
            type="button"
            className="btn btn-primary"
            data-testid="approve-btn"
            disabled={busy}
            onClick={() => void submit('approve')}
          >
            批准
          </button>
        </div>
      </div>
    </div>
  );
}
