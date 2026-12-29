import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  EventEnvelopeV1,
  RunDetailDto,
  RunDiffResponseDto,
} from '@crw2/workflow/protocol';
import { api, errorMessage, subscribeRunEvents } from '../api';
import { GraphView } from '../components/GraphView';
import { JsonView } from '../components/JsonView';
import { StatusBadge } from '../components/StatusBadge';
import { useApp } from '../App';

type Detail = RunDetailDto;
type WorkLog = Detail['workLogs'][number];
type PlanRecordDto = Detail['plans'][number];
type FindingDto = Detail['findings'][number];
type FixItemDto = Detail['fixes'][number];
type ApprovalDto = Detail['approvals'][number];
type NodeStatus = Detail['graph']['nodes'][number]['status'];

const TABS = [
  { id: 'overview', label: '概览与工作流图' },
  { id: 'timeline', label: '时间线' },
  { id: 'nodes', label: '节点面板' },
  { id: 'plans', label: '计划与决策' },
  { id: 'findings', label: 'Findings / Fixes' },
  { id: 'versions', label: '版本与 Diff' },
  { id: 'approvals', label: '审批记录' },
] as const;

type TabId = (typeof TABS)[number]['id'];

function detailSummaryText(event: EventEnvelopeV1): string {
  const data = event.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return String(data);
  const record = data as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ['nodeId', 'callId', 'tool', 'name', 'status', 'decision', 'reason', 'planRecordId', 'revisionId', 'approvalId']) {
    if (record[key] !== undefined) parts.push(`${key}=${String(record[key])}`);
  }
  return parts.join(' ');
}

/** Run detail: live graph, timeline, node worklogs, plans, findings, versions/diff, report, control. */
export function RunDetailPage({ runId }: { runId: string }): React.JSX.Element {
  const { navigate, refreshApprovals } = useApp();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<TabId>('overview');
  const [eventsMap, setEventsMap] = useState<Map<number, EventEnvelopeV1>>(new Map());
  const [sseError, setSseError] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [restartVersion, setRestartVersion] = useState('');
  const [restartLatestRevision, setRestartLatestRevision] = useState(false);
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [fileViewer, setFileViewer] = useState<{ versionName: string; path: string; content: string } | null>(null);
  const [diffFrom, setDiffFrom] = useState('');
  const [diffTo, setDiffTo] = useState('');
  const [diff, setDiff] = useState<RunDiffResponseDto | null>(null);
  const [severityFilter, setSeverityFilter] = useState('');

  const loadDetail = useCallback(async (): Promise<void> => {
    try {
      const data = await api<Detail>(`/api/runs/${encodeURIComponent(runId)}`);
      setDetail(data);
      setDiffFrom((prev) => prev || data.versions[0]?.versionName || '');
      setDiffTo((prev) => prev || data.versions[data.versions.length - 1]?.versionName || '');
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, [runId]);

  useEffect(() => {
    setDetail(null);
    setEventsMap(new Map());
    setDiff(null);
    setFileViewer(null);
    setError(null);
    setNotice(null);
    void loadDetail();
    void (async () => {
      try {
        const data = await api<{ events: EventEnvelopeV1[] }>(
          `/api/runs/${encodeURIComponent(runId)}/events`,
        );
        const next = new Map<number, EventEnvelopeV1>();
        for (const event of data.events) next.set(event.seq, event);
        setEventsMap((prev) => {
          const merged = new Map(prev);
          for (const [seq, event] of next) if (!merged.has(seq)) merged.set(seq, event);
          return merged;
        });
      } catch {
        // SSE replay will populate events if the list request fails transiently.
      }
    })();
    const scheduleReload = (): void => {
      if (reloadTimer.current !== null) clearTimeout(reloadTimer.current);
      reloadTimer.current = setTimeout(() => {
        void loadDetail();
      }, 120);
    };
    const subscription: { unsubscribe?: () => void } = {};
    subscription.unsubscribe = subscribeRunEvents(runId, {
      onEvent: (event) => {
        setEventsMap((prev) => {
          if (prev.has(event.seq)) return prev;
          const next = new Map(prev);
          next.set(event.seq, event);
          return next;
        });
        setSseError(false);
        if (event.type.startsWith('approval.')) {
          void refreshApprovals();
          scheduleReload();
        } else if (
          event.type.startsWith('run.') ||
          event.type.startsWith('node.') ||
          event.type.startsWith('plan.') ||
          event.type.startsWith('spec.patch') ||
          event.type === 'memory.updated' ||
          event.type === 'context.epoch_started' ||
          event.type === 'context.compacted' ||
          event.type === 'artifact.updated'
        ) {
          scheduleReload();
        }
        if (
          event.type === 'run.completed' ||
          event.type === 'run.failed' ||
          event.type === 'run.cancelled'
        ) {
          // Terminal runs need no further live stream; replay already delivered
          // every durable event up to the terminal event.
          subscription.unsubscribe?.();
        }
      },
      onConnectionError: () => setSseError(true),
    });
    return () => {
      subscription.unsubscribe?.();
      if (reloadTimer.current !== null) clearTimeout(reloadTimer.current);
    };
  }, [runId, loadDetail, refreshApprovals]);

  const events = useMemo(
    () => [...eventsMap.values()].sort((left, right) => left.seq - right.seq),
    [eventsMap],
  );

  const liveNodeStatus = useMemo(() => {
    const map = new Map<string, NodeStatus>();
    for (const event of events) {
      const data = event.data;
      if (data === null || typeof data !== 'object' || Array.isArray(data)) continue;
      const nodeId = (data as Record<string, unknown>).nodeId;
      if (typeof nodeId !== 'string') continue;
      if (event.type === 'node.started') map.set(nodeId, 'running');
      else if (event.type === 'node.completed') map.set(nodeId, 'completed');
      else if (event.type === 'node.failed') map.set(nodeId, 'failed');
      else if (event.type === 'node.retried') map.set(nodeId, 'retried');
      else if (event.type === 'node.abandoned') map.set(nodeId, 'abandoned');
    }
    return map;
  }, [events]);

  const runAction = async (
    action: 'cancel' | 'continue' | 'restart',
  ): Promise<void> => {
    setBusy(action);
    setError(null);
    setNotice(null);
    try {
      if (action === 'cancel') {
        const result = await api<{ runId: string; status: string; alreadyTerminal: boolean }>(
          `/api/runs/${encodeURIComponent(runId)}/cancel`,
          { method: 'POST', body: { reason: 'web 用户取消' } },
        );
        setNotice(`取消结果：status=${result.status} alreadyTerminal=${String(result.alreadyTerminal)}`);
        await loadDetail();
      } else if (action === 'continue') {
        const result = await api<{
          runId: string;
          status: string;
          resumed: boolean;
          interrupted?: boolean;
        }>(`/api/runs/${encodeURIComponent(runId)}/continue`, { method: 'POST', body: {} });
        setNotice(
          `继续运行结果：status=${result.status} resumed=${String(result.resumed)} interrupted=${String(result.interrupted ?? false)}`,
        );
        await loadDetail();
        await refreshApprovals();
      } else {
        const body: Record<string, unknown> = {};
        if (restartVersion !== '') body.fromVersion = restartVersion;
        if (restartLatestRevision) body.latestRevision = true;
        const result = await api<{ runId: string; parentRunId: string; status: string; fromVersion?: string }>(
          `/api/runs/${encodeURIComponent(runId)}/restart`,
          { method: 'POST', body },
        );
        navigate(`/runs/${encodeURIComponent(result.runId)}`);
      }
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  };

  const downloadReport = async (format: 'md' | 'json'): Promise<void> => {
    setError(null);
    try {
      const response = await fetch(
        `/api/runs/${encodeURIComponent(runId)}/report?format=${format}`,
        { credentials: 'same-origin' },
      );
      if (!response.ok) throw new Error(`导出失败（${response.status}）`);
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `report-${runId}.${format}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice(`已导出报告（${format}）`);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  const loadFile = async (versionName: string, path: string): Promise<void> => {
    setError(null);
    try {
      const data = await api<{ versionName: string; path: string; content: string }>(
        `/api/runs/${encodeURIComponent(runId)}/versions/${encodeURIComponent(versionName)}/file?path=${encodeURIComponent(path)}`,
      );
      setFileViewer(data);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  const loadDiff = async (): Promise<void> => {
    setError(null);
    if (diffFrom === '' || diffTo === '') {
      setError('请选择要比较的两个版本');
      return;
    }
    try {
      const data = await api<RunDiffResponseDto>(
        `/api/runs/${encodeURIComponent(runId)}/diff?from=${encodeURIComponent(diffFrom)}&to=${encodeURIComponent(diffTo)}`,
      );
      setDiff(data);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  if (detail === null) {
    return (
      <div className="page" data-testid="run-detail">
        {error !== null ? (
          <div className="notice notice-error" role="alert">
            {error}
          </div>
        ) : (
          <p className="muted">正在加载运行详情…</p>
        )}
      </div>
    );
  }

  const record = detail.record;
  const graph = {
    ...detail.graph,
    nodes: detail.graph.nodes.map((node) => ({
      ...node,
      status: liveNodeStatus.get(node.id) ?? node.status,
    })),
  };
  const filteredFindings = detail.findings.filter(
    (finding) => severityFilter === '' || finding.severity === severityFilter,
  );
  const allApprovals: ApprovalDto[] = [...detail.approvals, ...detail.deletionApprovals].sort(
    (left, right) => (left.createdAt < right.createdAt ? 1 : left.createdAt > right.createdAt ? -1 : 0),
  );
  const fixesDeleted =
    detail.state.fixes !== null &&
    typeof detail.state.fixes === 'object' &&
    Array.isArray((detail.state.fixes as { deleted?: unknown }).deleted)
      ? ((detail.state.fixes as { deleted: string[] }).deleted ?? [])
      : [];

  return (
    <div className="page page-wide" data-testid="run-detail" data-run-id={runId}>
      <div className="run-head">
        <div>
          <h1>
            运行 {runId} <StatusBadge status={record.status} testId="run-status" />
            {detail.possiblyInterrupted && <span className="badge badge-warn">可能已中断</span>}
          </h1>
          <div className="muted small">
            工作流 {record.specId} · kind {record.kind}
            {record.specRevision !== undefined ? ` · 修订 ${record.specRevision}` : ''}
            {record.parentRunId !== undefined ? ` · 父运行 ` : ''}
            {record.parentRunId !== undefined && (
              <a
                href={`/runs/${record.parentRunId}`}
                onClick={(event) => {
                  event.preventDefault();
                  navigate(`/runs/${encodeURIComponent(record.parentRunId!)}`);
                }}
              >
                {record.parentRunId}
              </a>
            )}
            {record.sessionId !== undefined ? ` · 会话 ${record.sessionId}` : ''}
            {record.modelRef !== undefined ? ` · 模型 ${record.modelRef}` : ''}
          </div>
          <div className="muted small">
            开始 {record.startedAt}
            {record.finishedAt !== undefined ? ` · 完成 ${record.finishedAt}` : ''}
            {` · events ${String(detail.eventsCount)}`}
          </div>
        </div>
        <div className="run-actions">
          {record.status === 'running' && (
            <button
              type="button"
              className="btn btn-danger"
              data-testid="cancel-run-btn"
              disabled={busy !== null}
              onClick={() => void runAction('cancel')}
            >
              {busy === 'cancel' ? '取消中…' : '取消运行'}
            </button>
          )}
          {record.status === 'interrupted' && (
            <button
              type="button"
              className="btn btn-primary"
              data-testid="continue-run-btn"
              disabled={busy !== null}
              onClick={() => void runAction('continue')}
            >
              {busy === 'continue' ? '继续中…' : '继续运行（continue）'}
            </button>
          )}
          {record.finishedAt !== undefined && (
            <div className="inline-form">
              <select
                data-testid="restart-version-select"
                value={restartVersion}
                onChange={(event) => setRestartVersion(event.target.value)}
              >
                <option value="">最新版本</option>
                {detail.versions.map((version) => (
                  <option key={version.versionName} value={version.versionName}>
                    {version.versionName}
                  </option>
                ))}
              </select>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  data-testid="restart-latest-revision"
                  checked={restartLatestRevision}
                  onChange={(event) => setRestartLatestRevision(event.target.checked)}
                />
                <span>使用最新 Spec 修订</span>
              </label>
              <button
                type="button"
                className="btn"
                data-testid="restart-run-btn"
                disabled={busy !== null}
                onClick={() => void runAction('restart')}
              >
                {busy === 'restart' ? '重启中…' : '从版本重启（restart）'}
              </button>
            </div>
          )}
          <button type="button" className="btn btn-small" data-testid="export-md-btn" onClick={() => void downloadReport('md')}>
            导出 Markdown 报告
          </button>
          <button type="button" className="btn btn-small" data-testid="export-json-btn" onClick={() => void downloadReport('json')}>
            导出 JSON 报告
          </button>
        </div>
      </div>

      {detail.specSnapshotWarning !== undefined && (
        <div className="notice notice-warn" data-testid="spec-snapshot-warning">
          {detail.specSnapshotWarning}
        </div>
      )}
      {record.error !== undefined && (
        <div className="notice notice-error" role="alert" data-testid="run-error">
          运行错误：{record.error.code} — {record.error.message}
        </div>
      )}
      {error !== null && (
        <div className="notice notice-error" role="alert" data-testid="run-action-error">
          {error}
        </div>
      )}
      {notice !== null && (
        <div className="notice notice-ok" data-testid="run-action-notice">
          {notice}
        </div>
      )}
      {sseError && <div className="notice notice-warn">SSE 连接中断，正在自动重连并重放缺失事件…</div>}

      <div className="tabs" role="tablist">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            data-testid={`tab-${item.id}`}
            className={`tab ${tab === item.id ? 'tab-active' : ''}`}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'overview' && (
        <div>
          <div className="card">
            <h2>实时工作流图</h2>
            <GraphView graph={graph} />
            <div className="legend muted small">
              <span>
                <span className="dot dot-running" /> 运行中
              </span>
              <span>
                <span className="dot dot-completed" /> 完成
              </span>
              <span>
                <span className="dot dot-failed" /> 失败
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
      )}

      {tab === 'timeline' && (
        <div className="card" data-testid="timeline">
          <h2>事件时间线（{events.length}）</h2>
          {events.length === 0 ? (
            <p className="muted">暂无事件</p>
          ) : (
            <div className="timeline-list">
              {events.map((event) => (
                <div key={event.seq} className="timeline-event" data-testid="timeline-event" data-type={event.type}>
                  <div className="timeline-head">
                    <span className="seq">#{event.seq}</span>
                    <span className="badge">{event.type}</span>
                    <span className="muted small">{event.ts}</span>
                    <span className="muted small">{detailSummaryText(event)}</span>
                  </div>
                  <JsonView value={event.data} label="data" />
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'nodes' && (
        <div className="card" data-testid="worklog-list">
          <h2>节点工作日志（{detail.workLogs.length}）</h2>
          {detail.workLogs.length === 0 ? (
            <p className="muted">暂无节点日志</p>
          ) : (
            detail.workLogs.map((log: WorkLog) => (
              <div
                key={log.recordId}
                className="worklog-card"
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
      )}

      {tab === 'plans' && (
        <div className="card" data-testid="plan-list">
          <h2>计划与决策（{detail.plans.length}）</h2>
          {detail.plans.length === 0 ? (
            <p className="muted">本轮没有动态计划或拒绝记录</p>
          ) : (
            detail.plans.map((plan: PlanRecordDto) => (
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
      )}

      {tab === 'findings' && (
        <div>
          <div className="card">
            <div className="list-toolbar">
              <h2>Findings（{filteredFindings.length}/{detail.findings.length}）</h2>
              <select value={severityFilter} onChange={(event) => setSeverityFilter(event.target.value)}>
                <option value="">全部严重度</option>
                <option value="严重">严重</option>
                <option value="一般">一般</option>
                <option value="建议">建议</option>
              </select>
            </div>
            {filteredFindings.length === 0 ? (
              <p className="muted">当前筛选下无 findings</p>
            ) : (
              <table className="table" data-testid="findings-table">
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>严重度</th>
                    <th>位置</th>
                    <th>问题</th>
                    <th>建议</th>
                    <th>来源视角</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredFindings.map((finding: FindingDto, index) => (
                    <tr key={finding.id ?? String(index)}>
                      <td>{finding.id ?? `#${String(index + 1)}`}</td>
                      <td>
                        <StatusBadge status={finding.severity} />
                      </td>
                      <td>
                        <code>{finding.location}</code>
                      </td>
                      <td>{finding.issue}</td>
                      <td>{finding.suggestion ?? '-'}</td>
                      <td>{finding.views?.join(', ') ?? '-'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <div className="card">
            <h2>Fixes（{detail.fixes.length}）</h2>
            {fixesDeleted.length > 0 && (
              <div className="muted small">批准删除：{fixesDeleted.join(', ')}</div>
            )}
            {detail.fixes.length === 0 ? (
              <p className="muted">无修复项</p>
            ) : (
              <table className="table" data-testid="fixes-table">
                <thead>
                  <tr>
                    <th>finding_id</th>
                    <th>状态</th>
                    <th>说明</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.fixes.map((fix: FixItemDto, index) => (
                    <tr key={`${fix.finding_id}-${String(index)}`}>
                      <td>{fix.finding_id}</td>
                      <td>
                        <StatusBadge status={fix.status} />
                      </td>
                      <td>{fix.note}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {tab === 'versions' && (
        <div>
          <div className="card" data-testid="versions-list">
            <h2>版本（{detail.versions.length}）</h2>
            {detail.versions.length === 0 ? (
              <p className="muted">无代码版本</p>
            ) : (
              detail.versions.map((version) => (
                <div key={version.versionName} className="version-card">
                  <div className="worklog-head">
                    <strong>{version.versionName}</strong>
                    <span className="muted small">
                      versionNo {version.versionNo ?? '-'} · {version.manifest.files.length} 文件 ·{' '}
                      {version.manifest.totalBytes} 字节 · {version.createdAt}
                    </span>
                  </div>
                  <div className="muted small">
                    fingerprint <code>{version.fingerprint}</code>
                  </div>
                  <ul className="compact-list">
                    {version.manifest.files.map((file) => (
                      <li key={file.path}>
                        <code>{file.path}</code>（{file.bytes} 字节，{file.lines} 行）
                        <button
                          type="button"
                          className="btn btn-small"
                          data-testid="version-file-btn"
                          onClick={() => void loadFile(version.versionName, file.path)}
                        >
                          查看
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ))
            )}
            {fileViewer !== null && (
              <div className="file-viewer" data-testid="file-content">
                <h3>
                  {fileViewer.versionName} / {fileViewer.path}
                </h3>
                <pre className="code-block">{fileViewer.content}</pre>
              </div>
            )}
          </div>
          <div className="card">
            <h2>版本 Diff</h2>
            <div className="inline-form">
              <select data-testid="diff-from" value={diffFrom} onChange={(event) => setDiffFrom(event.target.value)}>
                {detail.versions.map((version) => (
                  <option key={version.versionName} value={version.versionName}>
                    {version.versionName}
                  </option>
                ))}
              </select>
              <span>→</span>
              <select data-testid="diff-to" value={diffTo} onChange={(event) => setDiffTo(event.target.value)}>
                {detail.versions.map((version) => (
                  <option key={version.versionName} value={version.versionName}>
                    {version.versionName}
                  </option>
                ))}
              </select>
              <button type="button" className="btn" data-testid="diff-btn" onClick={() => void loadDiff()}>
                查看 Diff
              </button>
            </div>
            {diff !== null && (
              <div data-testid="diff-result">
                {diff.files.length === 0 ? (
                  <p className="muted">无差异</p>
                ) : (
                  diff.files.map((file) => (
                    <div key={file.path} className="diff-file">
                      <div>
                        <code>{file.path}</code>{' '}
                        <span className={`badge badge-status-${file.status}`}>{file.status}</span>
                      </div>
                      <pre className="code-block diff-lines">
                        {file.lines.map((line, index) => (
                          <span
                            key={index}
                            className={
                              line.startsWith('+')
                                ? 'diff-add'
                                : line.startsWith('-')
                                  ? 'diff-remove'
                                  : 'diff-context'
                            }
                          >
                            {line}
                            {'\n'}
                          </span>
                        ))}
                      </pre>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'approvals' && (
        <div className="card" data-testid="approvals-section">
          <h2>审批记录（{allApprovals.length}）</h2>
          {allApprovals.length === 0 ? (
            <p className="muted">本轮没有审批记录</p>
          ) : (
            allApprovals.map((approval) => (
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
      )}
    </div>
  );
}
