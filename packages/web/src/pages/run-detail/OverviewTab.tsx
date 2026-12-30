import { GraphView } from '../../components/GraphView';
import { JsonView } from '../../components/JsonView';
import { StatusBadge } from '../../components/StatusBadge';
import type { Detail, GraphDto, RunRecord } from './types';

export interface OverviewTabProps {
  detail: Detail;
  record: RunRecord;
  graph: GraphDto;
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
  navigate: (to: string) => void;
}

/** Run overview: live graph, usage/cache, budget and final state snapshot. */
export function OverviewTab({
  detail,
  record,
  graph,
  selectedNodeId,
  onSelectNode,
  navigate,
}: OverviewTabProps): React.JSX.Element {
  return (
    <div>
      <div className="card">
        <h2>实时工作流图</h2>
        <GraphView graph={graph} selectedNodeId={selectedNodeId} onSelectNode={onSelectNode} />
        <div className="legend muted small" data-testid="graph-legend">
          <span>
            <span className="dot dot-running" /> 运行中
          </span>
          <span>
            <span className="dot dot-completed" /> 完成
          </span>
          <span>
            <span className="dot dot-failed" /> 失败/放弃
          </span>
          <span>
            <span className="dot dot-warn" /> 重试
          </span>
          <span>
            <span className="dot dot-idle" /> 未执行
          </span>
        </div>
        <details>
          <summary>Mermaid 源码</summary>
          <pre className="code-block">{detail.graph.mermaid}</pre>
        </details>
      </div>

      <div className="cards-grid">
        <div className="card">
          <h3>用量与缓存</h3>
          <div className="kv-grid">
            <span className="kv-label">调用次数</span>
            <span>{record.usage?.calls ?? 0}</span>
            <span className="kv-label">输入 tokens</span>
            <span>{record.usage?.inputTokens ?? 0}</span>
            <span className="kv-label">输出 tokens</span>
            <span>{record.usage?.outputTokens ?? 0}</span>
            <span className="kv-label">缓存 tokens</span>
            <span>{record.usage?.cachedTokens ?? 0}</span>
            <span className="kv-label">缓存命中率</span>
            <span>
              {record.usage?.cacheHitRate !== undefined
                ? `${(record.usage.cacheHitRate * 100).toFixed(1)}%`
                : '未知'}
            </span>
            <span className="kv-label">角色前缀指纹</span>
            <span>{record.cache?.rolePrefixFingerprints.length ?? 0} 个</span>
            <span className="kv-label">请求前缀指纹</span>
            <span>{record.cache?.requestPrefixFingerprints.length ?? 0} 个</span>
          </div>
          {record.cache !== undefined && (
            <JsonView value={record.cache} label="cache 报表" testId="cache-report" />
          )}
        </div>
        <div className="card">
          <h3>预算</h3>
          <div className="kv-grid">
            <span className="kv-label">已用 tokens</span>
            <span>
              {record.budget?.spentTokens ?? 0}
              {record.budget?.maxTokens !== undefined ? ` / ${record.budget.maxTokens}` : ''}
            </span>
            <span className="kv-label">工具轮次</span>
            <span>
              {record.budget?.toolRounds ?? 0}
              {record.budget?.maxToolRounds !== undefined ? ` / ${record.budget.maxToolRounds}` : ''}
            </span>
            <span className="kv-label">节点执行</span>
            <span>
              {record.budget?.nodeExecutions ?? 0}
              {record.budget?.maxNodeExecutions !== undefined ? ` / ${record.budget.maxNodeExecutions}` : ''}
            </span>
            <span className="kv-label">代码版本</span>
            <span>{detail.versions.length}</span>
            <span className="kv-label">工作日志</span>
            <span>{detail.workLogs.length}</span>
            <span className="kv-label">Spec 哈希</span>
            <code>{record.specHash}</code>
          </div>
        </div>
      </div>

      <div className="card">
        <h2>最终状态快照</h2>
        <JsonView value={detail.state} label="state.json" testId="state-snapshot" />
      </div>

      {detail.children.length > 0 && (
        <div className="card">
          <h2>子运行（{detail.children.length}）</h2>
          <ul className="plain-list">
            {detail.children.map((child) => (
              <li key={child.id}>
                <a
                  href={`/runs/${child.id}`}
                  onClick={(event) => {
                    event.preventDefault();
                    navigate(`/runs/${encodeURIComponent(child.id)}`);
                  }}
                >
                  {child.id}
                </a>{' '}
                <StatusBadge status={child.status} /> <span className="muted small">{child.specId}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
