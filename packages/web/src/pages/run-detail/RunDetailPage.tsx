import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EventEnvelopeV1, RunDiffResponseDto } from '@crw2/workflow/protocol';
import {
  api,
  apiErrorFromResponse,
  errorMessage,
  fetchAllRunEvents,
  subscribeRunEvents,
} from '../../api';
import { LoadStateNotice } from '../../components/LoadState';
import { StatusBadge } from '../../components/StatusBadge';
import { Tabs } from '../../components/Tabs';
import { createLatestRequestGate } from '../../latest-request';
import { loadPhase } from '../../load-state';
import {
  clearActionError,
  clearLoadError,
  createPageErrorState,
  setActionError,
  setLoadError,
  visibleError,
} from '../../page-errors';
import { useApp } from '../../App';
import { ApprovalsTab } from './ApprovalsTab';
import { FindingsTab } from './FindingsTab';
import { NodesTab } from './NodesTab';
import { OverviewTab } from './OverviewTab';
import { PlansTab } from './PlansTab';
import { TimelineTab } from './TimelineTab';
import { VersionsTab } from './VersionsTab';
import {
  applyDurableToLiveActivity,
  applyEphemeralToLiveActivity,
  type LiveActivityMap,
} from './live-activity';
import { findingLocationPath, type ApprovalDto, type Detail, type FindingDto, type NodeStatus } from './types';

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

/** Run detail shell: live data/SSE, sticky status bar, tabs and cross-tab linkage. */
export function RunDetailPage({ runId }: { runId: string }): React.JSX.Element {
  const { navigate, refreshApprovals } = useApp();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [errors, setErrors] = useState(createPageErrorState);
  const [detailLoading, setDetailLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<TabId>('overview');
  const [eventsMap, setEventsMap] = useState<Map<number, EventEnvelopeV1>>(new Map());
  const [liveActivity, setLiveActivity] = useState<LiveActivityMap>({});
  const [sseError, setSseError] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [restartVersion, setRestartVersion] = useState('');
  const [restartLatestRevision, setRestartLatestRevision] = useState(false);
  const [fileViewer, setFileViewer] = useState<{ versionName: string; path: string; content: string } | null>(null);
  const [diffFrom, setDiffFrom] = useState('');
  const [diffTo, setDiffTo] = useState('');
  const [diff, setDiff] = useState<RunDiffResponseDto | null>(null);
  const [severityFilter, setSeverityFilter] = useState('');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [onlySelectedNode, setOnlySelectedNode] = useState(true);
  const [locateHint, setLocateHint] = useState<string | null>(null);
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const detailGate = useRef(createLatestRequestGate());
  const fileGate = useRef(createLatestRequestGate());
  const diffGate = useRef(createLatestRequestGate());

  const loadDetail = useCallback(async (): Promise<void> => {
    const seq = detailGate.current.next();
    setDetailLoading(true);
    try {
      const data = await api<Detail>(`/api/runs/${encodeURIComponent(runId)}`);
      if (!detailGate.current.isCurrent(seq)) return;
      setDetail(data);
      setDetailLoading(false);
      setErrors((prev) => clearLoadError(prev, 'detail'));
      setDiffFrom((prev) => prev || data.versions[0]?.versionName || '');
      setDiffTo((prev) => prev || data.versions[data.versions.length - 1]?.versionName || '');
    } catch (caught) {
      if (detailGate.current.isCurrent(seq)) {
        setDetailLoading(false);
        setErrors((prev) => setLoadError(prev, 'detail', errorMessage(caught)));
      }
    }
  }, [runId]);

  useEffect(() => {
    detailGate.current.invalidate();
    setDetail(null);
    setDetailLoading(true);
    setEventsMap(new Map());
    setLiveActivity({});
    setDiff(null);
    setFileViewer(null);
    setErrors(createPageErrorState());
    setNotice(null);
    setSelectedNodeId(null);
    setOnlySelectedNode(true);
    setLocateHint(null);
    setSeverityFilter('');
    void loadDetail();
    let eventsCancelled = false;
    void (async () => {
      try {
        // Fetch all pages so long runs (>1000 events) keep a complete timeline.
        const loaded = await fetchAllRunEvents(runId);
        if (eventsCancelled) return;
        setEventsMap((prev) => {
          const merged = new Map(prev);
          for (const event of loaded) if (!merged.has(event.seq)) merged.set(event.seq, event);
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
        setLiveActivity((prev) => applyDurableToLiveActivity(prev, event, Date.now()));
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
      onEphemeralEvent: (event) => {
        setLiveActivity((prev) => applyEphemeralToLiveActivity(prev, event, Date.now()));
      },
      onConnectionError: () => setSseError(true),
      onOpen: () => setSseError(false),
    });
    return () => {
      eventsCancelled = true;
      detailGate.current.invalidate();
      fileGate.current.invalidate();
      diffGate.current.invalidate();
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
    setErrors((prev) => clearActionError(prev));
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
      setErrors((prev) => setActionError(prev, errorMessage(caught)));
    } finally {
      setBusy(null);
    }
  };

  const downloadReport = async (format: 'md' | 'json'): Promise<void> => {
    setErrors((prev) => clearActionError(prev));
    try {
      const response = await fetch(
        `/api/runs/${encodeURIComponent(runId)}/report?format=${format}`,
        { credentials: 'same-origin' },
      );
      if (!response.ok) throw await apiErrorFromResponse(response);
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
      setErrors((prev) => setActionError(prev, errorMessage(caught)));
    }
  };

  const loadFile = async (versionName: string, path: string): Promise<void> => {
    const seq = fileGate.current.next();
    setErrors((prev) => clearActionError(prev));
    try {
      const data = await api<{ versionName: string; path: string; content: string }>(
        `/api/runs/${encodeURIComponent(runId)}/versions/${encodeURIComponent(versionName)}/file?path=${encodeURIComponent(path)}`,
      );
      if (!fileGate.current.isCurrent(seq)) return;
      setFileViewer(data);
    } catch (caught) {
      if (fileGate.current.isCurrent(seq)) {
        setErrors((prev) => setActionError(prev, errorMessage(caught)));
      }
    }
  };

  const loadDiffWith = async (from: string, to: string): Promise<void> => {
    const seq = diffGate.current.next();
    setErrors((prev) => clearActionError(prev));
    if (from === '' || to === '') {
      setErrors((prev) => setActionError(prev, '请选择要比较的两个版本'));
      return;
    }
    try {
      const data = await api<RunDiffResponseDto>(
        `/api/runs/${encodeURIComponent(runId)}/diff?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      );
      if (!diffGate.current.isCurrent(seq)) return;
      setDiff(data);
    } catch (caught) {
      if (diffGate.current.isCurrent(seq)) {
        setErrors((prev) => setActionError(prev, errorMessage(caught)));
      }
    }
  };

  const loadDiff = async (): Promise<void> => {
    await loadDiffWith(diffFrom, diffTo);
  };

  const selectNodeForLogs = (nodeId: string): void => {
    setSelectedNodeId(nodeId);
    setOnlySelectedNode(true);
    setTab('nodes');
  };

  const locateFinding = (finding: FindingDto): void => {
    if (detail === null) return;
    const path = findingLocationPath(finding.location);
    if (path === null) return;
    setTab('versions');
    setSelectedNodeId(null);
    setLocateHint(null);
    setFileViewer(null);
    setDiff(null);
    if (detail.versions.length === 0) {
      setNotice('该运行尚无代码版本，无法跳转到文件');
      return;
    }
    const containing = [...detail.versions]
      .reverse()
      .find((version) => version.manifest.files.some((file) => file.path === path));
    const first = detail.versions[0]?.versionName ?? '';
    const last = detail.versions[detail.versions.length - 1]?.versionName ?? '';
    if (first !== '' && last !== '' && first !== last) {
      setDiffFrom(first);
      setDiffTo(last);
      void loadDiffWith(first, last);
    }
    if (containing !== undefined) {
      void loadFile(containing.versionName, path);
      setLocateHint(`已定位 finding 位置：${containing.versionName} / ${path}`);
    } else {
      setLocateHint(`未在代码版本中找到 ${path}，已显示版本列表`);
    }
  };

  const error = visibleError(errors, ['detail']);
  const detailPhase = loadPhase({
    loading: detailLoading,
    loaded: detail !== null,
    error: errors.loadErrors.detail ?? null,
  });

  if (detail === null) {
    return (
      <div className="page" data-testid="run-detail">
        <div className="card">
          <LoadStateNotice
            phase={detailPhase}
            loadingText="正在加载运行详情…"
            errorText={errors.loadErrors.detail ?? null}
            onRetry={() => void loadDetail()}
            testId="run-detail"
          />
        </div>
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
  const allApprovals: ApprovalDto[] = [...detail.approvals, ...detail.deletionApprovals].sort(
    (left, right) => (left.createdAt < right.createdAt ? 1 : left.createdAt > right.createdAt ? -1 : 0),
  );
  const fixesDeleted =
    detail.state.fixes !== null &&
    typeof detail.state.fixes === 'object' &&
    Array.isArray((detail.state.fixes as { deleted?: unknown }).deleted)
      ? ((detail.state.fixes as { deleted: string[] }).deleted ?? [])
      : [];
  const usage = record.usage;
  const cacheRate =
    usage?.cacheHitRate !== undefined ? `${(usage.cacheHitRate * 100).toFixed(1)}%` : '—';

  const renderTabPanel = (panelId: TabId): React.ReactNode => {
    if (panelId === 'overview') {
      return (
        <OverviewTab
          detail={detail}
          record={record}
          graph={graph}
          selectedNodeId={selectedNodeId}
          onSelectNode={selectNodeForLogs}
          navigate={navigate}
        />
      );
    }
    if (panelId === 'timeline') return <TimelineTab events={events} />;
    if (panelId === 'nodes') {
      return (
        <NodesTab
          logs={detail.workLogs}
          liveActivity={liveActivity}
          selectedNodeId={selectedNodeId}
          onlySelected={onlySelectedNode}
          onOnlySelectedChange={setOnlySelectedNode}
          onSelectNode={(nodeId) => {
            setSelectedNodeId(nodeId);
            if (nodeId === null) setOnlySelectedNode(true);
          }}
        />
      );
    }
    if (panelId === 'plans') return <PlansTab plans={detail.plans} navigate={navigate} />;
    if (panelId === 'findings') {
      return (
        <FindingsTab
          findings={detail.findings}
          fixes={detail.fixes}
          fixesDeleted={fixesDeleted}
          severityFilter={severityFilter}
          onSeverityFilter={setSeverityFilter}
          onLocateFinding={locateFinding}
        />
      );
    }
    if (panelId === 'versions') {
      return (
        <VersionsTab
          versions={detail.versions}
          diffFrom={diffFrom}
          diffTo={diffTo}
          diff={diff}
          fileViewer={fileViewer}
          locateHint={locateHint}
          onDiffFromChange={setDiffFrom}
          onDiffToChange={setDiffTo}
          onLoadDiff={() => void loadDiff()}
          onLoadFile={(versionName, path) => void loadFile(versionName, path)}
        />
      );
    }
    return <ApprovalsTab approvals={allApprovals} />;
  };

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
              {record.previousRunId !== undefined ? ` · 上一轮 ` : ''}
              {record.previousRunId !== undefined && (
                <a
                  href={`/runs/${record.previousRunId}`}
                  onClick={(event) => {
                    event.preventDefault();
                    navigate(`/runs/${encodeURIComponent(record.previousRunId!)}`);
                  }}
                >
                  {record.previousRunId}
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
            <div className="run-summary" data-testid="run-summary">
              <span className="chip">调用 {usage?.calls ?? 0}</span>
              <span className="chip">
                tokens {(usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0)}
              </span>
              <span className="chip">缓存命中 {cacheRate}</span>
              <span className="chip">
                预算 {record.budget?.spentTokens ?? 0}
                {record.budget?.maxTokens !== undefined ? ` / ${record.budget.maxTokens}` : ''}
              </span>
            </div>
        </div>
      </div>
      <div className="run-sticky">
        <span className="muted small" data-testid="run-sticky-status">
          状态 {record.status}
        </span>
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
                  aria-label="重启起始版本"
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
        <div
          className="notice notice-error notice-row"
          role="alert"
          data-testid="run-action-error"
          data-error-source={errors.actionError !== null ? 'action' : 'load'}
        >
          <span>{error}</span>
          {errors.actionError === null && (
            <button
              type="button"
              className="btn btn-small"
              data-testid="run-detail-retry"
              onClick={() => void loadDetail()}
            >
              重试
            </button>
          )}
        </div>
      )}
      {notice !== null && (
        <div className="notice notice-ok" role="status" data-testid="run-action-notice">
          {notice}
        </div>
      )}
      {sseError && (
        <div className="notice notice-warn" role="status" data-testid="sse-warning">
          SSE 连接中断，正在自动重连并重放缺失事件…
        </div>
      )}

      <Tabs
        items={TABS}
        active={tab}
        onChange={setTab}
        ariaLabel="运行详情视图"
        tabIdPrefix="tab"
        panelIdPrefix="panel"
        testIdPrefix="tab"
        renderPanel={renderTabPanel}
      />
    </div>
  );
}
