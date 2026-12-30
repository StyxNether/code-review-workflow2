import { JsonView } from '../../components/JsonView';
import { StatusBadge } from '../../components/StatusBadge';
import type { ApprovalDto } from './types';

export interface ApprovalsTabProps {
  approvals: ApprovalDto[];
}

/** Approval history (human/tool/plan/spec_patch + deletion approvals). */
export function ApprovalsTab({ approvals }: ApprovalsTabProps): React.JSX.Element {
  return (
    <div className="card" data-testid="approvals-section">
      <h2>审批记录（{approvals.length}）</h2>
      {approvals.length === 0 ? (
        <p className="muted">本轮没有审批记录</p>
      ) : (
        approvals.map((approval) => (
          <div key={approval.id} className="approval-row" data-testid="approval-history-item">
            <div className="worklog-head">
              <code>{approval.id}</code>
              <span className="badge">{approval.kind}</span>
              <StatusBadge status={approval.status} />
              <span className="muted small">
                node {approval.nodeId} · {approval.createdAt}
              </span>
            </div>
            {approval.prompt !== undefined && <div>{approval.prompt}</div>}
            {approval.path !== undefined && (
              <div className="kv-grid">
                <span className="kv-label">路径</span>
                <code>{approval.path}</code>
                <span className="kv-label">SHA-256</span>
                <code>{approval.sha256 ?? '-'}</code>
                <span className="kv-label">大小</span>
                <span>{approval.size ?? 0} 字节</span>
                <span className="kv-label">理由</span>
                <span>{approval.reason ?? '-'}</span>
                {approval.appliedVersion !== undefined && (
                  <>
                    <span className="kv-label">应用版本</span>
                    <span>{approval.appliedVersion}</span>
                  </>
                )}
              </div>
            )}
            {approval.decision !== undefined && (
              <div className="muted small">
                决定：{approval.decision.decision} · 理由：{approval.decision.reason ?? '-'} · 决定者：
                {approval.decision.actor ?? approval.decision.decidedBy ?? '-'} · {approval.decision.ts}
              </div>
            )}
            <JsonView value={approval.payload} label="payload" />
          </div>
        ))
      )}
    </div>
  );
}
