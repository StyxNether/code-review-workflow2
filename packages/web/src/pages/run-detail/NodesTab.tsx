import { JsonView } from '../../components/JsonView';
import { StatusBadge } from '../../components/StatusBadge';
import type { WorkLog } from './types';

export interface NodesTabProps {
  logs: WorkLog[];
  selectedNodeId: string | null;
  onlySelected: boolean;
  onOnlySelectedChange: (value: boolean) => void;
  onSelectNode: (nodeId: string | null) => void;
}

/** Per-attempt node work logs with tool calls, model usage and memory refs. */
export function NodesTab({
  logs,
  selectedNodeId,
  onlySelected,
  onOnlySelectedChange,
  onSelectNode,
}: NodesTabProps): React.JSX.Element {
  const matching = selectedNodeId === null ? logs : logs.filter((log) => log.nodeId === selectedNodeId);
  const filtered = selectedNodeId !== null && onlySelected;
  const visible = filtered ? matching : logs;

  return (
    <div className="card" data-testid="worklog-list">
      <div className="list-toolbar">
        <h2>节点工作日志（{visible.length}/{logs.length}）</h2>
        {selectedNodeId !== null && (
          <div className="inline-form" data-testid="node-filter-status" data-node-id={selectedNodeId}>
            <span className="muted small">节点联动：{selectedNodeId}</span>
            <button
              type="button"
              className={`btn btn-small ${onlySelected ? 'btn-toggled' : ''}`}
              data-testid="node-filter-selected"
              onClick={() => onOnlySelectedChange(true)}
            >
              仅看该节点
            </button>
            <button
              type="button"
              className={`btn btn-small ${onlySelected ? '' : 'btn-toggled'}`}
              data-testid="node-filter-all"
              onClick={() => onOnlySelectedChange(false)}
            >
              显示全部
            </button>
            <button
              type="button"
              className="btn btn-small"
              data-testid="node-filter-clear"
              onClick={() => onSelectNode(null)}
            >
              清除联动
            </button>
          </div>
        )}
      </div>
      {logs.length === 0 ? (
        <p className="muted">暂无节点日志</p>
      ) : visible.length === 0 ? (
        <div className="notice" role="status" data-testid="node-filter-empty">
          节点 {selectedNodeId} 暂无工作日志（可能尚未执行）。
          <button
            type="button"
            className="btn btn-small"
            data-testid="node-filter-empty-show-all"
            onClick={() => onOnlySelectedChange(false)}
          >
            显示全部节点
          </button>
        </div>
      ) : (
        visible.map((log) => (
          <div
            key={log.recordId}
            className={`worklog-card${selectedNodeId === log.nodeId ? ' worklog-card-selected' : ''}`}
            data-testid="worklog-card"
            data-node-id={log.nodeId}
            data-outcome={log.outcome}
          >
            <div className="worklog-head">
              <strong>{log.nodeId}</strong>
              <span className="badge">{log.nodeType}</span>
              {log.role !== undefined && <span className="badge">{log.role}</span>}
              <StatusBadge status={log.outcome} />
              <span className="muted small">
                {log.executionKey} / {log.attemptKey}（attempt {log.attempt}） · {Math.round(log.durationMs)} ms
              </span>
            </div>
            <div className="muted small">
              上下文纪元：contextKey <code>{log.contextKey}</code> · executionKey <code>{log.executionKey}</code> ·
              attemptKey <code>{log.attemptKey}</code> · attempt {log.attempt} · specHash{' '}
              <code>{log.specHash.slice(0, 18)}…</code> · rolePrefix{' '}
              <code>{log.rolePrefixFingerprint.slice(0, 12)}…</code>
            </div>
            {log.error !== undefined && (
              <div className="notice notice-error" data-testid="worklog-error">
                错误：{log.error.code} — {log.error.message}
                {log.error.category !== undefined ? `（${log.error.category}）` : ''}
                {log.error.retryable === true ? ' · 可重试' : ''}
              </div>
            )}
            {log.decisions.length > 0 && (
              <div>
                <h4>决策</h4>
                <ul className="compact-list">
                  {log.decisions.map((decision, index) => (
                    <li key={index}>
                      <span className="badge">{decision.kind}</span> {decision.detail}
                      {decision.outcome !== undefined ? ` → ${decision.outcome}` : ''}
                      {decision.reason !== undefined ? `（${decision.reason}）` : ''}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {log.toolEvents.length > 0 && (
              <div data-testid="worklog-tools">
                <h4>工具调用</h4>
                <table className="table table-compact">
                  <thead>
                    <tr>
                      <th>callId</th>
                      <th>工具</th>
                      <th>状态</th>
                      <th>耗时</th>
                      <th>参数摘要</th>
                    </tr>
                  </thead>
                  <tbody>
                    {log.toolEvents.map((tool) => (
                      <tr key={tool.callId}>
                        <td>{tool.callId}</td>
                        <td>{tool.name}</td>
                        <td>
                          <StatusBadge status={tool.status} />
                        </td>
                        <td>{Math.round(tool.durationMs)} ms</td>
                        <td>
                          <code className="args-summary">{tool.argsSummary}</code>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {log.usage.length > 0 && (
              <div data-testid="worklog-usage">
                <h4>模型调用与缓存</h4>
                <table className="table table-compact">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>模型</th>
                      <th>输入</th>
                      <th>输出</th>
                      <th>缓存 tokens</th>
                      <th>命中率</th>
                      <th>epoch</th>
                      <th>前缀指纹</th>
                    </tr>
                  </thead>
                  <tbody>
                    {log.usage.map((entry) => (
                      <tr key={entry.callIndex}>
                        <td>{entry.callIndex}</td>
                        <td>{entry.model}</td>
                        <td>{entry.input}</td>
                        <td>{entry.output}</td>
                        <td>{entry.cachedTokens ?? '-'}</td>
                        <td>
                          {entry.cacheHitRate !== undefined
                            ? `${(entry.cacheHitRate * 100).toFixed(1)}%`
                            : '-'}
                        </td>
                        <td>{entry.epochNo ?? '-'}</td>
                        <td>
                          <code>{entry.prefixFingerprint.slice(0, 12)}…</code>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="muted small">
              记忆召回：{log.memory.recalledIds.length > 0 ? log.memory.recalledIds.join(', ') : '无'} · 提交：
              {log.memory.committedIds.length > 0 ? log.memory.committedIds.join(', ') : '无'}
              {log.approvalIds.length > 0 ? ` · 审批：${log.approvalIds.join(', ')}` : ''}
            </div>
            <div className="json-row">
              <JsonView value={log.inputRefs} label="输入引用" defaultOpen />
              <JsonView value={log.outputRefs} label="输出引用" defaultOpen />
              <JsonView value={log.budgetDelta} label="预算变化" />
            </div>
          </div>
        ))
      )}
    </div>
  );
}
