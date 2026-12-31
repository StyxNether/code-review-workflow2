import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunSummaryDto, WorkflowCatalogSummaryDto } from '@crw2/workflow/protocol';
import { api, errorMessage } from '../api';
import { LoadStateNotice } from '../components/LoadState';
import { StatusBadge } from '../components/StatusBadge';
import { buildRunCreateBody, defaultsFromSettings } from '../form-defaults';
import { createLatestRequestGate } from '../latest-request';
import { loadPhase } from '../load-state';
import {
  clearActionError,
  clearLoadError,
  createPageErrorState,
  setActionError,
  setLoadError,
  visibleError,
} from '../page-errors';
import { useApp } from '../App';

/** Run record list/search + direct workflow launch form. */
export function RunsPage(): React.JSX.Element {
  const { bootstrap, navigate, refreshBootstrap } = useApp();
  const [runs, setRuns] = useState<RunSummaryDto[]>([]);
  const [search, setSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [errors, setErrors] = useState(createPageErrorState);
  const [runsLoaded, setRunsLoaded] = useState(false);
  const [runsLoading, setRunsLoading] = useState(true);
  const [workflowId, setWorkflowId] = useState('review-fix-loop');
  const [requirement, setRequirement] = useState('');
  const [maxIterations, setMaxIterations] = useState('');
  const [roundsMode, setRoundsMode] = useState('up-to');
  const [severeOnly, setSevereOnly] = useState(
    () => defaultsFromSettings(bootstrap.config.settings).severeOnly,
  );
  const [parallelReview, setParallelReview] = useState(
    () => defaultsFromSettings(bootstrap.config.settings).parallelReview,
  );
  const [disableExec, setDisableExec] = useState(
    () => defaultsFromSettings(bootstrap.config.settings).disableExec,
  );
  const [touchedFlags, setTouchedFlags] = useState<{
    severeOnly?: boolean;
    disableExec?: boolean;
  }>({});
  const [modelRef, setModelRef] = useState('');
  const [starting, setStarting] = useState(false);
  const requestGate = useRef(createLatestRequestGate());

  const loadRuns = useCallback(async (): Promise<void> => {
    const seq = requestGate.current.next();
    setRunsLoading(true);
    const params = new URLSearchParams();
    if (appliedSearch.trim().length > 0) params.set('search', appliedSearch.trim());
    if (statusFilter !== '') params.set('status', statusFilter);
    const query = params.toString();
    try {
      const data = await api<{ runs: RunSummaryDto[] }>(`/api/runs${query.length > 0 ? `?${query}` : ''}`);
      if (!requestGate.current.isCurrent(seq)) return;
      setRuns(data.runs);
      setRunsLoaded(true);
      setRunsLoading(false);
      setErrors((prev) => clearLoadError(prev, 'list'));
    } catch (caught) {
      if (requestGate.current.isCurrent(seq)) {
        setRunsLoading(false);
        setErrors((prev) => setLoadError(prev, 'list', errorMessage(caught)));
      }
    }
  }, [appliedSearch, statusFilter]);

  useEffect(() => {
    const debounce = setTimeout(() => setAppliedSearch(search), 300);
    return () => clearTimeout(debounce);
  }, [search]);

  useEffect(() => {
    void loadRuns();
    const timer = setInterval(() => {
      void loadRuns();
    }, 4000);
    return () => {
      clearInterval(timer);
      requestGate.current.invalidate();
    };
  }, [loadRuns]);

  const workflows: WorkflowCatalogSummaryDto[] = bootstrap.workflows;

  const error = visibleError(errors, ['list']);
  const listPhase = loadPhase({
    loading: runsLoading,
    loaded: runsLoaded,
    error: errors.loadErrors.list ?? null,
  });

  const startRun = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setErrors((prev) => clearActionError(prev));
    const built = buildRunCreateBody({
      workflowId,
      requirement,
      maxIterationsRaw: maxIterations,
      roundsMode,
      severeOnly,
      parallelReview,
      disableExec,
      touched: touchedFlags,
      modelRef,
    });
    if (!built.ok) {
      setErrors((prev) => setActionError(prev, built.message));
      return;
    }
    setStarting(true);
    try {
      const result = await api<{ runId: string }>('/api/runs', { method: 'POST', body: built.body });
      await refreshBootstrap();
      navigate(`/runs/${encodeURIComponent(result.runId)}`);
    } catch (caught) {
      setErrors((prev) => setActionError(prev, errorMessage(caught)));
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="page" data-testid="runs-page">
      <h1>运行记录</h1>
      {error !== null && (
        <div
          className="notice notice-error notice-row"
          role="alert"
          data-testid="runs-error"
          data-error-source={errors.actionError !== null ? 'action' : 'load'}
        >
          <span>{error}</span>
          {errors.actionError === null && (
            <button
              type="button"
              className="btn btn-small"
              data-testid="runs-retry"
              onClick={() => void loadRuns()}
            >
              重试
            </button>
          )}
        </div>
      )}
      <form className="card form-grid" onSubmit={(event) => void startRun(event)} data-testid="start-run-form">
        <h2>启动工作流</h2>
        <div className="form-row">
          <label className="field">
            <span>工作流</span>
            <select
              data-testid="workflow-select"
              value={workflowId}
              onChange={(event) => setWorkflowId(event.target.value)}
            >
              {workflows.map((workflow) => (
                <option key={workflow.id} value={workflow.id}>
                  {workflow.name}（{workflow.id}）
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>最大轮次（0–10，可选）</span>
            <input
              data-testid="run-max-iterations"
              type="number"
              min={0}
              max={10}
              value={maxIterations}
              onChange={(event) => setMaxIterations(event.target.value)}
              placeholder="使用默认"
            />
          </label>
          <label className="field">
            <span>轮次模式</span>
            <select
              data-testid="run-rounds-mode"
              value={roundsMode}
              onChange={(event) => setRoundsMode(event.target.value)}
            >
              <option value="up-to">up-to（干净即早退）</option>
              <option value="exact">exact（跑满轮次）</option>
            </select>
          </label>
          <label className="field">
            <span>模型（可选）</span>
            <input
              data-testid="run-model-ref"
              value={modelRef}
              onChange={(event) => setModelRef(event.target.value)}
              placeholder="留空使用默认"
            />
          </label>
        </div>
        <label className="field">
          <span>需求 / 任务描述</span>
          <textarea
            data-testid="run-requirement"
            rows={3}
            value={requirement}
            onChange={(event) => setRequirement(event.target.value)}
            placeholder="例如：实现 add 函数并添加测试"
          />
        </label>
        <div className="checkbox-row wrap">
          <label className="checkbox-row">
            <input
              type="checkbox"
              data-testid="run-severe-only"
              checked={severeOnly}
              onChange={(event) => {
                setSevereOnly(event.target.checked);
                setTouchedFlags((prev) => ({ ...prev, severeOnly: true }));
              }}
            />
            <span>仅严重阻塞（severe-only）</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={parallelReview}
              onChange={(event) => setParallelReview(event.target.checked)}
            />
            <span>并行双视角审查（模板 review-fix-loop 时切换到 parallel-review）</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              data-testid="run-disable-exec"
              checked={disableExec}
              onChange={(event) => {
                setDisableExec(event.target.checked);
                setTouchedFlags((prev) => ({ ...prev, disableExec: true }));
              }}
            />
            <span>禁用命令执行（--no-exec）</span>
          </label>
        </div>
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" data-testid="start-run-btn" disabled={starting}>
            {starting ? '启动中…' : '启动运行'}
          </button>
        </div>
      </form>

      <section className="card">
        <div className="list-toolbar">
          <h2>历史记录</h2>
          <div className="inline-form">
            <input
              data-testid="run-search-input"
              aria-label="搜索运行记录"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索 runId / 工作流 / 状态 / 会话"
            />
            <select
              aria-label="按状态筛选运行记录"
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value)}
            >
              <option value="">全部状态</option>
              <option value="running">running</option>
              <option value="interrupted">interrupted</option>
              <option value="completed">completed</option>
              <option value="failed">failed</option>
              <option value="cancelled">cancelled</option>
              <option value="budget_exhausted">budget_exhausted</option>
            </select>
            <button type="button" className="btn btn-small" onClick={() => void loadRuns()}>
              搜索
            </button>
          </div>
        </div>
        <LoadStateNotice
          phase={listPhase}
          loadingText="正在加载运行记录…"
          errorText={errors.loadErrors.list ?? null}
          onRetry={() => void loadRuns()}
          testId="runs"
        />
        {listPhase === 'ready' &&
          (runs.length === 0 ? (
            <p className="muted">暂无运行记录</p>
          ) : (
            <table className="table" data-testid="runs-table">
            <thead>
              <tr>
                <th>runId</th>
                <th>工作流</th>
                <th>状态</th>
                <th>会话</th>
                <th>开始时间</th>
                <th>用量</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((item) => (
                <tr key={item.record.id} data-testid="run-row" data-run-id={item.record.id}>
                  <td>
                    <a
                      href={`/runs/${item.record.id}`}
                      onClick={(event) => {
                        event.preventDefault();
                        navigate(`/runs/${encodeURIComponent(item.record.id)}`);
                      }}
                    >
                      {item.record.id}
                    </a>
                  </td>
                  <td>{item.record.specId}</td>
                  <td>
                    <StatusBadge status={item.record.status} />
                    {item.possiblyInterrupted && (
                      <span className="badge badge-warn" title="运行中超过 30 分钟无写入">
                        可能已中断
                      </span>
                    )}
                  </td>
                  <td>{item.record.sessionId ?? '-'}</td>
                  <td>{item.record.startedAt}</td>
                  <td>
                    {item.record.usage !== undefined
                      ? `${String(item.record.usage.calls ?? 0)} 次调用 / ${String(item.record.usage.inputTokens ?? 0)}↑ ${String(item.record.usage.outputTokens ?? 0)}↓`
                      : '-'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          ))}
      </section>
    </div>
  );
}
