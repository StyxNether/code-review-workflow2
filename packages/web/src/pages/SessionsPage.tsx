import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  SessionDetailResponseDto,
  SessionMessageResponse,
} from '@crw2/workflow/protocol';
import { api, errorMessage, subscribeRunEvents } from '../api';
import { LoadStateNotice } from '../components/LoadState';
import { StatusBadge } from '../components/StatusBadge';
import { buildSessionCreateBody, sessionDefaultsFromSettings } from '../form-defaults';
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
import { detailForSelection, loadGatedDetail } from '../selected-detail';
import { reconcileSelectedSession } from '../sessions-sync';
import { useApp } from '../App';

type SessionRecord = SessionDetailResponseDto['session'];
type SessionRound = SessionRecord['rounds'][number];

const EXAMPLE_PROMPTS = [
  '实现一个 add 函数并补充测试',
  '审查当前工作区的代码',
  '修复审查发现的问题',
] as const;

/** Chat sessions: create/select, orchestrator rounds, live run progress, resume. */
export function SessionsPage(): React.JSX.Element {
  const { bootstrap, navigate, refreshBootstrap, refreshApprovals } = useApp();
  const [sessions, setSessions] = useState<SessionRecord[]>(bootstrap.sessions);
  const [selectedId, setSelectedId] = useState<string | null>(
    bootstrap.sessions[0]?.id ?? null,
  );
  const [detail, setDetail] = useState<SessionDetailResponseDto | null>(null);
  const [errors, setErrors] = useState(createPageErrorState);
  const [notice, setNotice] = useState<string | null>(null);
  const [sessionsLoaded, setSessionsLoaded] = useState(bootstrap.sessions.length > 0);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [detailLoaded, setDetailLoaded] = useState(false);
  const [detailLoading, setDetailLoading] = useState(bootstrap.sessions[0] !== undefined);
  const [creating, setCreating] = useState(false);

  // Create-session form state (defaults come from saved settings; untouched
  // flags are omitted from the request so server defaults stay authoritative).
  const [workspaceId, setWorkspaceId] = useState('');
  const [maxIterations, setMaxIterations] = useState('');
  const [roundsMode, setRoundsMode] = useState('up-to');
  const [severeOnly, setSevereOnly] = useState(
    () => sessionDefaultsFromSettings(bootstrap.config.settings).severeOnly,
  );
  const [modelRef, setModelRef] = useState('');
  const [disableExec, setDisableExec] = useState(
    () => sessionDefaultsFromSettings(bootstrap.config.settings).disableExec,
  );
  const [touchedFlags, setTouchedFlags] = useState<{
    severeOnly?: boolean;
    disableExec?: boolean;
  }>({});

  // Message form state.
  const [message, setMessage] = useState('');
  const [round, setRound] = useState('');
  const [sending, setSending] = useState(false);
  const [tracked, setTracked] = useState<{ sessionId: string; runId: string } | null>(null);
  const [liveEvent, setLiveEvent] = useState<string | null>(null);
  const [liveConnectionLost, setLiveConnectionLost] = useState(false);
  const selectedIdRef = useRef<string | null>(selectedId);
  const detailGate = useRef(createLatestRequestGate());
  const activeDetail = detailForSelection(detail, selectedId, (item) => item.session.id);

  const loadSessions = useCallback(async (): Promise<void> => {
    setSessionsLoading(true);
    try {
      const data = await api<{ sessions: SessionRecord[] }>('/api/sessions');
      setSessions(data.sessions);
      setSessionsLoaded(true);
      setSessionsLoading(false);
      setErrors((prev) => clearLoadError(prev, 'sessions'));
    } catch (caught) {
      setSessionsLoading(false);
      setErrors((prev) => setLoadError(prev, 'sessions', errorMessage(caught)));
    }
  }, []);

  const loadDetail = useCallback(async (sessionId: string): Promise<void> => {
    setDetailLoading(true);
    await loadGatedDetail({
      gate: detailGate.current,
      load: () => api<SessionDetailResponseDto>(`/api/sessions/${encodeURIComponent(sessionId)}`),
      onSuccess: (data) => {
        if (data.session.id === sessionId && selectedIdRef.current === sessionId) {
          setDetail(data);
          setDetailLoaded(true);
          setDetailLoading(false);
          setErrors((prev) => clearLoadError(prev, 'detail'));
        } else {
          setDetailLoading(false);
        }
      },
      onError: (message) => {
        if (selectedIdRef.current === sessionId) {
          setDetailLoading(false);
          setErrors((prev) => setLoadError(prev, 'detail', message));
        }
      },
    });
  }, []);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  // Topbar refresh updates bootstrap.sessions; keep the list and selection in
  // sync with the latest server snapshot instead of only reading it at mount.
  useEffect(() => {
    setSessions(bootstrap.sessions);
    setSelectedId((prev) => reconcileSelectedSession(prev, bootstrap.sessions));
  }, [bootstrap.sessions]);

  useEffect(() => {
    selectedIdRef.current = selectedId;
    setTracked((prev) => (prev !== null && prev.sessionId !== selectedId ? null : prev));
    setDetail((prev) => (prev !== null && prev.session.id === selectedId ? prev : null));
    setErrors((prev) => clearLoadError(prev, 'detail'));
    if (selectedId !== null) {
      setDetailLoaded(false);
      setDetailLoading(true);
      void loadDetail(selectedId);
    } else {
      setDetailLoaded(false);
      setDetailLoading(false);
      detailGate.current.invalidate();
    }
  }, [selectedId, loadDetail]);

  const trackedForSelected = tracked !== null && tracked.sessionId === selectedId ? tracked : null;
  const serverActiveRunId = activeDetail?.activeRunId;
  const activeRunId = trackedForSelected?.runId ?? serverActiveRunId ?? null;

  // Poll the session while the current round runs (driven by the server's
  // activeRunId so a page refresh also shows/cancels an in-flight round).
  useEffect(() => {
    if (selectedId === null || activeRunId === null) {
      setLiveEvent(null);
      setLiveConnectionLost(false);
      return;
    }
    const sessionId = selectedId;
    const runId = activeRunId;
    setLiveEvent((prev) => prev ?? 'run.started');
    setLiveConnectionLost(false);
    const unsubscribe = subscribeRunEvents(runId, {
      onEvent: (event) => {
        setLiveEvent(event.type);
        setLiveConnectionLost(false);
        if (event.type === 'approval.requested' || event.type === 'approval.resolved') {
          void refreshApprovals();
        }
      },
      onConnectionError: () => setLiveConnectionLost(true),
      onOpen: () => setLiveConnectionLost(false),
    });
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    const stop = (): void => {
      stopped = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      unsubscribe();
      setLiveConnectionLost(false);
    };
    const poll = async (): Promise<void> => {
      try {
        const data = await api<SessionDetailResponseDto>(
          `/api/sessions/${encodeURIComponent(sessionId)}`,
        );
        if (stopped || selectedIdRef.current !== sessionId) return;
        const hasRound = data.session.rounds.some((item) => item.runId === runId);
        setDetail(data);
        setDetailLoaded(true);
        setDetailLoading(false);
        setErrors((prev) => clearLoadError(prev, 'detail'));
        if (hasRound) {
          stop();
          setTracked(null);
          setLiveEvent(null);
          void loadSessions();
          void refreshBootstrap();
        } else if (data.activeRunId === undefined) {
          stop();
          setTracked(null);
          setLiveEvent(null);
          setNotice(`本轮运行未生成轮次记录（run ${runId}），请查看运行日志或重试`);
          void loadSessions();
        }
      } catch {
        // Transient poll failures retry on the next tick.
      }
    };
    timer = setInterval(() => {
      if (!stopped) void poll();
    }, 400);
    return () => {
      stop();
    };
  }, [selectedId, activeRunId, loadSessions, refreshBootstrap, refreshApprovals]);

  const createSession = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setErrors((prev) => clearActionError(prev));
    setNotice(null);
    const built = buildSessionCreateBody({
      workspaceId,
      maxIterationsRaw: maxIterations,
      roundsMode,
      severeOnly,
      disableExec,
      touched: touchedFlags,
      modelRef,
    });
    if (!built.ok) {
      setErrors((prev) => setActionError(prev, built.message));
      return;
    }
    setCreating(true);
    try {
      const created = await api<SessionDetailResponseDto>('/api/sessions', {
        method: 'POST',
        body: built.body,
      });
      setDetail(created);
      setSelectedId(created.session.id);
      await loadSessions();
      await refreshBootstrap();
      setNotice(`会话 ${created.session.id} 已创建`);
    } catch (caught) {
      setErrors((prev) => setActionError(prev, errorMessage(caught)));
    } finally {
      setCreating(false);
    }
  };

  const sendMessage = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (activeDetail === null || message.trim().length === 0) return;
    const sessionId = activeDetail.session.id;
    setErrors((prev) => clearActionError(prev));
    setNotice(null);
    setSending(true);
    try {
      const body: Record<string, unknown> = { message: message.trim() };
      if (round.trim().length > 0) body.round = Number(round);
      const response = await api<SessionMessageResponse>(
        `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
        { method: 'POST', body },
      );
      if (selectedIdRef.current !== sessionId) return;
      setMessage('');
      setRound('');
      setNotice(`第 ${response.roundNo} 轮已开始（run ${response.runId}）`);
      setTracked({ sessionId, runId: response.runId });
    } catch (caught) {
      if (selectedIdRef.current === sessionId) {
        setErrors((prev) => setActionError(prev, errorMessage(caught)));
      }
    } finally {
      setSending(false);
    }
  };

  const resumeSession = async (): Promise<void> => {
    if (activeDetail === null) return;
    const sessionId = activeDetail.session.id;
    setErrors((prev) => clearActionError(prev));
    setNotice(null);
    try {
      const fresh = await api<SessionDetailResponseDto>(
        `/api/sessions/${encodeURIComponent(sessionId)}/resume`,
        { method: 'POST', body: {} },
      );
      if (selectedIdRef.current !== sessionId) return;
      setDetail(fresh);
      const latest = fresh.session.latestVersion;
      setNotice(
        `会话已恢复：轮次 ${String(fresh.session.rounds.length)}，最新版本 ${latest?.versionName ?? '无'}，设置已恢复`,
      );
    } catch (caught) {
      if (selectedIdRef.current === sessionId) {
        setErrors((prev) => setActionError(prev, errorMessage(caught)));
      }
    }
  };

  const cancelRound = async (): Promise<void> => {
    if (activeDetail === null) return;
    const sessionId = activeDetail.session.id;
    setErrors((prev) => clearActionError(prev));
    try {
      await api<{ cancelled: boolean; status?: string }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/cancel`,
        { method: 'POST', body: {} },
      );
      if (selectedIdRef.current !== sessionId) return;
      setNotice('已请求取消当前轮次');
      await loadDetail(sessionId);
    } catch (caught) {
      if (selectedIdRef.current === sessionId) {
        setErrors((prev) => setActionError(prev, errorMessage(caught)));
      }
    }
  };

  const renderRound = (item: SessionRound): React.JSX.Element => (
    <div key={item.runId} className="round-card" data-testid="session-round" data-run-id={item.runId}>
      <div className="round-head">
        <strong>第 {item.roundNo} 轮</strong>
        <StatusBadge status={item.status} />
        <span className="badge">{item.intent}</span>
        <span className="muted small">{item.runId}</span>
        <a
          href={`/runs/${item.runId}`}
          onClick={(event) => {
            event.preventDefault();
            navigate(`/runs/${encodeURIComponent(item.runId)}`);
          }}
        >
          查看运行详情
        </a>
      </div>
      <div className="bubble bubble-user">
        <span className="bubble-label">用户</span>
        <p>{item.message}</p>
      </div>
      <div className="bubble bubble-assistant" data-testid="session-reply">
        <span className="bubble-label">orchestrator</span>
        <p>{item.reply}</p>
      </div>
      <div className="round-meta muted small">
        工作流：{item.selectedWorkflow}（{item.selectionReason}） · 轮次 {item.maxIterations}/{item.roundsMode}
        {item.roundsSource !== undefined ? `（来源 ${item.roundsSource}）` : ''}
        {item.roundsModeSource !== undefined ? `（模式来源 ${item.roundsModeSource}）` : ''}
        {item.clampedFrom !== undefined ? ` · 消息轮次由 ${item.clampedFrom} 夹取` : ''}
        {item.baseVersion !== undefined ? ` · 起点 ${item.baseVersion}` : ''}
        {item.latestVersion !== undefined ? ` → 终点 ${item.latestVersion}` : ''}
        {item.blockingCount !== undefined ? ` · 阻塞 ${item.blockingCount}` : ''}
        {item.planKind !== undefined ? ` · 计划 ${item.planKind}/${item.planStatus ?? ''}` : ''}
        {item.degraded === true ? ` · 已降级：${item.degradationReason ?? ''}` : ''}
        {item.error !== undefined ? ` · 错误：${item.error}` : ''}
      </div>
    </div>
  );

  const error = visibleError(errors, ['detail', 'sessions']);
  const listPhase = loadPhase({
    loading: sessionsLoading,
    loaded: sessionsLoaded || sessions.length > 0,
    error: errors.loadErrors.sessions ?? null,
  });
  const detailPhase = loadPhase({
    loading: detailLoading,
    loaded: detailLoaded || activeDetail !== null,
    error: errors.loadErrors.detail ?? null,
  });

  return (
    <div className="page page-wide" data-testid="sessions-page">
      <h1>会话</h1>
      {error !== null && (
        <div
          className="notice notice-error notice-row"
          role="alert"
          data-testid="sessions-error"
          data-error-source={errors.actionError !== null ? 'action' : 'load'}
        >
          <span>{error}</span>
          {errors.actionError === null && (
            <button
              type="button"
              className="btn btn-small"
              data-testid="sessions-retry"
              onClick={() => {
                void loadSessions();
                if (selectedId !== null) void loadDetail(selectedId);
              }}
            >
              重试
            </button>
          )}
        </div>
      )}
      {notice !== null && (
        <div className="notice notice-ok" role="status" data-testid="sessions-notice">
          {notice}
        </div>
      )}
      <div className="two-col">
        <div className="col">
          <form className="card form-grid" onSubmit={(event) => void createSession(event)} data-testid="create-session-form">
            <h2>新建会话</h2>
            <label className="field">
              <span>工作区（项目记忆隔离，可选）</span>
              <select value={workspaceId} onChange={(event) => setWorkspaceId(event.target.value)}>
                <option value="">不绑定工作区</option>
                {bootstrap.workspaces.map((workspace) => (
                  <option key={workspace.id} value={workspace.id}>
                    {workspace.name}（{workspace.id}）
                  </option>
                ))}
              </select>
            </label>
            <div className="form-row">
              <label className="field">
                <span>初始轮次（0–20）</span>
                <input
                  type="number"
                  min={0}
                  max={20}
                  value={maxIterations}
                  onChange={(event) => setMaxIterations(event.target.value)}
                  placeholder="默认"
                />
              </label>
              <label className="field">
                <span>轮次模式</span>
                <select value={roundsMode} onChange={(event) => setRoundsMode(event.target.value)}>
                  <option value="up-to">up-to</option>
                  <option value="exact">exact</option>
                </select>
              </label>
            </div>
            <label className="field">
              <span>模型（可选）</span>
              <input value={modelRef} onChange={(event) => setModelRef(event.target.value)} placeholder="留空使用默认" />
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                data-testid="session-severe-only"
                checked={severeOnly}
                onChange={(event) => {
                  setSevereOnly(event.target.checked);
                  setTouchedFlags((prev) => ({ ...prev, severeOnly: true }));
                }}
              />
              <span>仅严重阻塞</span>
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                data-testid="session-disable-exec"
                checked={disableExec}
                onChange={(event) => {
                  setDisableExec(event.target.checked);
                  setTouchedFlags((prev) => ({ ...prev, disableExec: true }));
                }}
              />
              <span>禁用命令执行</span>
            </label>
            <div className="form-actions">
              <button type="submit" className="btn btn-primary" data-testid="create-session-btn" disabled={creating}>
                {creating ? '创建中…' : '新建会话'}
              </button>
            </div>
          </form>

          <div className="card">
            <h2>会话列表</h2>
            <LoadStateNotice
              phase={listPhase}
              loadingText="正在加载会话…"
              errorText={errors.loadErrors.sessions ?? null}
              onRetry={() => void loadSessions()}
              testId="sessions-list"
            />
            {listPhase === 'ready' &&
              (sessions.length === 0 ? (
                <div data-testid="sessions-empty-state">
                  <p className="muted">暂无会话。填写左侧参数后点击“新建会话”，即可开始编排对话。</p>
                  <p className="muted small">
                    示例需求：{EXAMPLE_PROMPTS.join('；')}
                  </p>
                </div>
              ) : (
                <ul className="plain-list" data-testid="session-list">
                  {sessions.map((session) => (
                    <li key={session.id}>
                      <button
                        type="button"
                        className={`list-item ${session.id === selectedId ? 'list-item-active' : ''}`}
                        data-testid="session-item"
                        data-session-id={session.id}
                        onClick={() => setSelectedId(session.id)}
                      >
                        <span>{session.id}</span>
                        <span className="muted small">
                          {session.rounds.length} 轮 · 更新 {session.updatedAt.slice(0, 19).replace('T', ' ')}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ))}
          </div>
        </div>

        <div className="col col-grow">
          {activeDetail !== null ? (
            <div className="card" data-testid="session-detail">
              <div className="list-toolbar">
                <div>
                  <h2>会话 {activeDetail.session.id}</h2>
                  <div className="muted small">
                    状态 {activeDetail.session.status} · 轮次 {activeDetail.session.rounds.length}
                    {activeDetail.session.latestVersion !== undefined
                      ? ` · 最新版本 ${activeDetail.session.latestVersion.versionName}`
                      : ''}
                    {activeDetail.session.totalUsage !== undefined
                      ? ` · 累计调用 ${String(activeDetail.session.totalUsage.calls ?? 0)} 次`
                      : ''}
                  </div>
                </div>
                <div className="inline-form">
                  <button
                    type="button"
                    className="btn btn-small"
                    data-testid="session-resume-btn"
                    disabled={activeDetail === null}
                    onClick={() => void resumeSession()}
                  >
                    恢复会话
                  </button>
                  {activeRunId !== null && (
                    <button type="button" className="btn btn-small btn-danger" onClick={() => void cancelRound()}>
                      取消当前轮
                    </button>
                  )}
                </div>
              </div>

              {activeRunId !== null && (
                <div className="notice" role="status" aria-live="polite" data-testid="session-live-status">
                  运行中：{activeRunId} · 最新事件 {liveEvent ?? '—'}
                  {liveConnectionLost ? ' · SSE 连接中断，轮询继续' : ''}
                </div>
              )}

              <div className="rounds" data-testid="session-rounds">
                {activeDetail.session.rounds.length === 0 ? (
                  <div data-testid="session-rounds-empty">
                    <p className="muted">还没有轮次，发送消息开始编排。可以从下面的示例开始：</p>
                    <div className="inline-form">
                      {EXAMPLE_PROMPTS.map((example) => (
                        <button
                          key={example}
                          type="button"
                          className="btn btn-small"
                          data-testid="session-example"
                          onClick={() => setMessage(example)}
                        >
                          {example}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  activeDetail.session.rounds.map(renderRound)
                )}
              </div>

              <form className="message-form" onSubmit={(event) => void sendMessage(event)}>
                <label className="field field-grow">
                  <span>消息</span>
                  <textarea
                    data-testid="session-message-input"
                    rows={3}
                    value={message}
                    onChange={(event) => setMessage(event.target.value)}
                    placeholder="描述你的需求，orchestrator 将路由到 code / review / review_fix / ask 或受限计划"
                  />
                </label>
                <div className="message-controls">
                  <label className="field">
                    <span>CLI 轮次（0–10，可选）</span>
                    <input
                      data-testid="session-round-input"
                      type="number"
                      min={0}
                      max={10}
                      value={round}
                      onChange={(event) => setRound(event.target.value)}
                      placeholder="默认"
                    />
                  </label>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    data-testid="session-send-btn"
                    disabled={
                      sending ||
                      message.trim().length === 0 ||
                      activeRunId !== null ||
                      activeDetail === null
                    }
                  >
                    {sending ? '发送中…' : '发送'}
                  </button>
                </div>
              </form>
            </div>
          ) : selectedId === null ? (
            <div className="card" data-testid="session-empty-state">
              <h2>开始编排对话</h2>
              <p className="muted">
                选择左侧已有会话，或先新建一个会话（可绑定工作区启用项目级角色记忆）。
              </p>
              <ul className="compact-list muted small">
                {EXAMPLE_PROMPTS.map((example) => (
                  <li key={example}>{example}</li>
                ))}
              </ul>
            </div>
          ) : (
            <div className="card" data-testid="session-detail-placeholder">
              <LoadStateNotice
                phase={detailPhase}
                loadingText="正在加载会话详情…"
                errorText={errors.loadErrors.detail ?? null}
                onRetry={() => void loadDetail(selectedId)}
                testId="session-detail"
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
