import { useEffect, useState } from 'react';
import { JsonView } from '../../components/JsonView';
import { StatusBadge } from '../../components/StatusBadge';
import type { WorkLog } from './types';
import {
  formatElapsed,
  visibleLiveEntries,
  type LiveActivityMap,
  type LiveNodeActivity,
} from './live-activity';

export interface NodesTabProps {
  logs: WorkLog[];
  liveActivity?: LiveActivityMap;
  selectedNodeId: string | null;
  onlySelected: boolean;
  onOnlySelectedChange: (value: boolean) => void;
  onSelectNode: (nodeId: string | null) => void;
}

function LiveActivityCard({ entry, nowMs }: { entry: LiveNodeActivity; nowMs: number }): React.JSX.Element {
  const elapsed = formatElapsed(nowMs - entry.startedAtMs);
  return (
    <div
      className="live-card"
      data-testid="live-activity"
      data-node-id={entry.nodeId}
      data-running={entry.completed ? 'false' : 'true'}
      aria-live="polite"
    >
      <div className="worklog-head">
        <strong>{entry.nodeId}</strong>
        {entry.nodeType !== undefined && <span className="badge">{entry.nodeType}</span>}
        <span className={`badge ${entry.completed ? '' : 'badge-live'}`}>
          {entry.completed ? '节点已结束' : '运行中'}
        </span>
        <span className="muted small">
          {entry.executionKey ?? '-'} / {entry.attemptKey ?? '-'}
          {entry.attempt !== undefined ? `（attempt ${entry.attempt}）` : ''} · 耗时 {elapsed}
        </span>
      </div>
      {entry.reasoning.length > 0 && (
        <details className="reasoning" open data-testid="live-reasoning">
          <summary>模型思考过程（provider reasoning）</summary>
          <pre>{entry.reasoning}</pre>
        </details>
      )}
      {entry.finalText !== undefined || entry.text.length > 0 ? (
        <div data-testid="live-output">
          <h4>{entry.finalText !== undefined ? '最终回答' : '输出增量'}</h4>
          <pre>{entry.finalText ?? entry.text}</pre>
        </div>
      ) : null}
      {entry.tools.length > 0 && (
        <div data-testid="live-tools">
          <h4>工具调用（{entry.tools.length}）</h4>
          <table className="table table-compact">
            <thead>
              <tr>
                <th>callId</th>
                <th>工具</th>
                <th>状态</th>
                <th>耗时</th>
                <th>参数</th>
              </tr>
            </thead>
            <tbody>
              {entry.tools.map((tool) => (
                <tr key={tool.callId} data-testid="live-tool" data-call-id={tool.callId} data-status={tool.status}>
                  <td>{tool.callId}</td>
                  <td>{tool.tool}</td>
                  <td>
                    <StatusBadge status={tool.status} />
                  </td>
                  <td>{tool.durationMs !== undefined ? `${Math.round(tool.durationMs)} ms` : '-'}</td>
                  <td>
                    <code className="args-summary">{tool.argsSummary}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {entry.tools.map((tool) =>
            tool.preview !== undefined || tool.error !== undefined ? (
              <details key={`result-${tool.callId}`} data-testid="live-tool-result" data-call-id={tool.callId}>
                <summary>工具结果：{tool.tool}（{tool.callId}）</summary>
                <pre>{tool.error ?? tool.preview}</pre>
              </details>
            ) : null,
          )}
        </div>
      )}
      {entry.reasoning.length === 0 &&
        entry.text.length === 0 &&
        entry.finalText === undefined &&
        entry.tools.length === 0 && <p className="muted small">等待模型输出…</p>}
    </div>
  );
}

/** Live per-node activity plus per-attempt work logs with JSON view/download. */
export function NodesTab({
  logs,
  liveActivity,
  selectedNodeId,
  onlySelected,
  onOnlySelectedChange,
  onSelectNode,
}: NodesTabProps): React.JSX.Element {
  const matching = selectedNodeId === null ? logs : logs.filter((log) => log.nodeId === selectedNodeId);
  const filtered = selectedNodeId !== null && onlySelected;
  const visible = filtered ? matching : logs;
  const loggedAttemptKeys = new Set(logs.map((log) => log.attemptKey));
  const liveVisible = visibleLiveEntries(liveActivity ?? {}, selectedNodeId).filter(
    (entry) => entry.attemptKey === undefined || !loggedAttemptKeys.has(entry.attemptKey),
  );
  const hasRunning = liveVisible.some((entry) => !entry.completed);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!hasRunning) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(timer);
  }, [hasRunning]);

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
      {liveVisible.length > 0 && (
        <div className="live-activity-section" data-testid="live-activity-section">
          <h3>实时工作（{liveVisible.length}）</h3>
          <p className="muted small">
            实时增量经 SSE 推送，不落盘不重放；节点结束后以不可变工作日志为准。
          </p>
          {liveVisible.map((entry) => (
            <LiveActivityCard key={entry.attemptKey ?? entry.nodeId} entry={entry} nowMs={nowMs} />
          ))}
        </div>
      )}
      {logs.length === 0 ? (
        <p className="muted">
          {liveVisible.length > 0 ? '节点尚未结束，暂无持久化工作日志' : '暂无节点日志'}
        </p>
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
              <a
                className="btn btn-small"
                data-testid="worklog-download-json"
                href={`/api/runs/${encodeURIComponent(log.runId)}/worklogs/${encodeURIComponent(log.recordId)}?download=1`}
                download={`worklog-${log.nodeId}-${log.attemptKey}.json`}
              >
                下载 JSON
              </a>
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
            {log.modelOutput !== undefined && (
              <div data-testid="worklog-model-output">
                <h4>模型输出</h4>
                {log.modelOutput.reasoning !== undefined && (
                  <details className="reasoning">
                    <summary>
                      模型思考过程{log.modelOutput.reasoningTruncated === true ? '（已截断）' : ''}
                    </summary>
                    <pre>{log.modelOutput.reasoning}</pre>
                  </details>
                )}
                {log.modelOutput.text.length > 0 && (
                  <pre data-testid="worklog-model-text">
                    {log.modelOutput.text}
                    {log.modelOutput.textTruncated === true ? '\n…（已截断）' : ''}
                  </pre>
                )}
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
            <details data-testid="worklog-json">
              <summary>查看规范 JSON（WorkLogRecord v1）</summary>
              <JsonView value={log} label="完整 JSON" defaultOpen />
            </details>
          </div>
        ))
      )}
    </div>
  );
}
