import { JsonView } from '../../components/JsonView';
import { StatusBadge } from '../../components/StatusBadge';
import type { PlanRecordDto } from './types';

export interface PlansTabProps {
  plans: PlanRecordDto[];
  navigate: (to: string) => void;
}

/** Orchestrator plan records, decisions, rejects and materialized child Specs. */
export function PlansTab({ plans, navigate }: PlansTabProps): React.JSX.Element {
  return (
    <div className="card" data-testid="plan-list">
      <h2>计划与决策（{plans.length}）</h2>
      {plans.length === 0 ? (
        <p className="muted">本轮没有动态计划或拒绝记录</p>
      ) : (
        plans.map((plan) => (
          <div key={plan.id} className="plan-card" data-testid="plan-card">
            <div className="worklog-head">
              <code>{plan.id}</code>
              <span className="badge">{plan.kind}</span>
              <StatusBadge status={plan.status} testId="plan-status" />
              <span className="muted small">
                node {plan.nodeId} · 深度 {plan.depth} · {plan.createdAt}
                {plan.decidedAt !== undefined ? ` · 决定 ${plan.decidedAt}` : ''}
              </span>
            </div>
            {plan.reason !== undefined && <div>原因/拒绝理由：{plan.reason}</div>}
            {plan.childRunId !== undefined && (
              <div>
                子运行：
                <a
                  href={`/runs/${plan.childRunId}`}
                  onClick={(event) => {
                    event.preventDefault();
                    navigate(`/runs/${encodeURIComponent(plan.childRunId!)}`);
                  }}
                >
                  {plan.childRunId}
                </a>
              </div>
            )}
            {plan.specHash !== undefined && <div className="muted small">计划子 Spec 哈希：{plan.specHash}</div>}
            <JsonView value={plan.plan} label="计划" defaultOpen />
            {plan.decision !== undefined && <JsonView value={plan.decision} label="审批决定" />}
            {plan.spec !== undefined && <JsonView value={plan.spec} label="不可变计划子 Spec" />}
          </div>
        ))
      )}
    </div>
  );
}
