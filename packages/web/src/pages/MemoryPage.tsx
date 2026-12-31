import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  RoleMemoryDetailResponseDto,
  RoleMemoryListResponseDto,
} from '@crw2/workflow/protocol';
import { api, errorMessage } from '../api';
import { JsonView } from '../components/JsonView';
import { LoadStateNotice } from '../components/LoadState';
import { Markdown } from '../components/Markdown';
import { MemoryFilters } from '../components/MemoryFilters';
import { StatusBadge } from '../components/StatusBadge';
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
import {
  validateMemoryCompact,
  validateMemoryCorrection,
  validateMemoryRollback,
  type FieldErrors,
} from '../validation';

type MemoryEntry = RoleMemoryDetailResponseDto['entries'][number];
type Compaction = RoleMemoryDetailResponseDto['compactions'][number];

/** Role memory page: browse/search, correct (append), compact and rollback. */
export function MemoryPage(): React.JSX.Element {
  const [roles, setRoles] = useState<RoleMemoryListResponseDto['roles']>([]);
  const [selectedRole, setSelectedRole] = useState<string | null>(null);
  const [detail, setDetail] = useState<RoleMemoryDetailResponseDto | null>(null);
  const [errors, setErrors] = useState(createPageErrorState);
  const [rolesLoaded, setRolesLoaded] = useState(false);
  const [rolesLoading, setRolesLoading] = useState(true);
  const [detailLoaded, setDetailLoaded] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [scopeFilter, setScopeFilter] = useState<'' | 'project' | 'session'>('');
  const [scopeIdFilter, setScopeIdFilter] = useState('');
  const [includeInactive, setIncludeInactive] = useState(true);
  const [search, setSearch] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');
  const [editReason, setEditReason] = useState('user_correct');
  const [compactScope, setCompactScope] = useState<'project' | 'session'>('project');
  const [compactScopeId, setCompactScopeId] = useState('');
  const [compactReason, setCompactReason] = useState('manual');
  const [busy, setBusy] = useState(false);
  const [rollbackReason, setRollbackReason] = useState('');
  const detailGate = useRef(createLatestRequestGate());
  const selectedRoleRef = useRef<string | null>(selectedRole);

  const loadRoles = useCallback(async (): Promise<void> => {
    setRolesLoading(true);
    try {
      const data = await api<RoleMemoryListResponseDto>('/api/memory/roles');
      setRoles(data.roles);
      setSelectedRole((prev) => prev ?? data.roles[0]?.role ?? null);
      setRolesLoaded(true);
      setRolesLoading(false);
      setErrors((prev) => clearLoadError(prev, 'roles'));
    } catch (caught) {
      setRolesLoading(false);
      setErrors((prev) => setLoadError(prev, 'roles', errorMessage(caught)));
    }
  }, []);

  const scopeFilterActive = scopeFilter !== '' && scopeIdFilter.trim().length > 0;
  const activeDetail = detailForSelection(detail, selectedRole, (item) => item.role);
  const error = visibleError(errors, ['detail', 'roles']);
  const rolesPhase = loadPhase({
    loading: rolesLoading,
    loaded: rolesLoaded,
    error: errors.loadErrors.roles ?? null,
  });
  const detailPhase = loadPhase({
    loading: detailLoading,
    loaded: detailLoaded || activeDetail !== null,
    error: errors.loadErrors.detail ?? null,
  });

  const loadDetail = useCallback(async (role: string): Promise<void> => {
    setDetailLoading(true);
    const params = new URLSearchParams();
    if (scopeFilter !== '' && scopeIdFilter.trim().length > 0) {
      params.set('scope', scopeFilter);
      if (scopeFilter === 'project') params.set('projectId', scopeIdFilter.trim());
      else params.set('sessionId', scopeIdFilter.trim());
    }
    if (includeInactive) params.set('includeInactive', '1');
    if (search.trim().length > 0) params.set('search', search.trim());
    const query = params.toString();
    await loadGatedDetail({
      gate: detailGate.current,
      load: () =>
        api<RoleMemoryDetailResponseDto>(
          `/api/memory/roles/${encodeURIComponent(role)}${query.length > 0 ? `?${query}` : ''}`,
        ),
      onSuccess: (data) => {
        if (data.role === role && selectedRoleRef.current === role) {
          setDetail(data);
          setDetailLoaded(true);
          setDetailLoading(false);
          setErrors((prev) => clearLoadError(prev, 'detail'));
        } else {
          setDetailLoading(false);
        }
      },
      onError: (message) => {
        setDetailLoading(false);
        setErrors((prev) => setLoadError(prev, 'detail', message));
      },
    });
  }, [scopeFilter, scopeIdFilter, includeInactive, search]);

  useEffect(() => {
    void loadRoles();
  }, [loadRoles]);

  useEffect(() => {
    // Switching roles drops the previous role's entries immediately so they
    // cannot be viewed or corrected against the new role.
    selectedRoleRef.current = selectedRole;
    setDetail(null);
    setEditingId(null);
    setDetailLoaded(false);
    setErrors((prev) => clearLoadError(prev, 'detail'));
    setDetailLoading(selectedRole !== null);
  }, [selectedRole]);

  useEffect(() => {
    if (selectedRole === null) return;
    detailGate.current.invalidate();
    const timer = setTimeout(() => {
      void loadDetail(selectedRole);
    }, 250);
    return () => {
      clearTimeout(timer);
      detailGate.current.invalidate();
    };
  }, [selectedRole, loadDetail]);

  const refreshAll = async (): Promise<void> => {
    await loadRoles();
    const currentRole = selectedRoleRef.current;
    if (currentRole !== null) await loadDetail(currentRole);
  };

  const startEdit = (entry: MemoryEntry): void => {
    setEditingId(entry.id);
    setEditContent(entry.content);
    setEditReason('user_correct');
  };

  const submitCorrect = async (entry: MemoryEntry): Promise<void> => {
    if (selectedRole === null || activeDetail === null) return;
    const role = activeDetail.role;
    const validation = validateMemoryCorrection({ content: editContent, reason: editReason });
    if (!validation.ok) {
      setFieldErrors((prev) => ({
        ...prev,
        content: validation.fieldErrors.content ?? '',
        reason: validation.fieldErrors.reason ?? '',
      }));
      return;
    }
    setFieldErrors((prev) => ({ ...prev, content: '', reason: '' }));
    setErrors((prev) => clearActionError(prev));
    setNotice(null);
    setBusy(true);
    try {
      await api(
        `/api/memory/roles/${encodeURIComponent(role)}/entries/${encodeURIComponent(entry.id)}/correct`,
        {
          method: 'POST',
          body: {
            scope: entry.scope,
            ...(entry.scope === 'session' ? { sessionId: entry.sessionId } : { projectId: entry.projectId }),
            content: validation.content,
            ...(validation.reason !== undefined ? { reason: validation.reason } : {}),
          },
        },
      );
      setEditingId(null);
      setNotice(`已追加 correct 事件修正条目 ${entry.id}`);
      await refreshAll();
    } catch (caught) {
      setErrors((prev) => setActionError(prev, errorMessage(caught)));
    } finally {
      setBusy(false);
    }
  };

  const compact = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (selectedRole === null) return;
    const validation = validateMemoryCompact({ scopeId: compactScopeId, reason: compactReason });
    if (!validation.ok) {
      setFieldErrors((prev) => ({
        ...prev,
        compactScopeId: validation.fieldErrors.scopeId ?? '',
        compactReason: validation.fieldErrors.reason ?? '',
      }));
      return;
    }
    setFieldErrors((prev) => ({ ...prev, compactScopeId: '', compactReason: '' }));
    setErrors((prev) => clearActionError(prev));
    setNotice(null);
    setBusy(true);
    try {
      const result = await api<{ batchId: string; merged: unknown[]; expired: string[] }>(
        `/api/memory/roles/${encodeURIComponent(selectedRole)}/compact`,
        {
          method: 'POST',
          body: {
            scope: compactScope,
            ...(compactScope === 'project'
              ? { projectId: validation.scopeId }
              : { sessionId: validation.scopeId }),
            ...(validation.reason !== undefined ? { reason: validation.reason } : {}),
          },
        },
      );
      setNotice(`整理完成：批次 ${result.batchId}（合并 ${result.merged.length}，过期 ${result.expired.length}）`);
      await refreshAll();
    } catch (caught) {
      setErrors((prev) => setActionError(prev, errorMessage(caught)));
    } finally {
      setBusy(false);
    }
  };

  const rollback = async (compaction: Compaction): Promise<void> => {
    if (selectedRole === null || activeDetail === null) return;
    const role = activeDetail.role;
    const validation = validateMemoryRollback(rollbackReason);
    if (!validation.ok) {
      setFieldErrors((prev) => ({ ...prev, rollbackReason: validation.message }));
      return;
    }
    setFieldErrors((prev) => ({ ...prev, rollbackReason: '' }));
    setErrors((prev) => clearActionError(prev));
    setNotice(null);
    setBusy(true);
    try {
      const result = await api<{ rolledBack: boolean; alreadyRolledBack: boolean; restoredIds: string[] }>(
        `/api/memory/roles/${encodeURIComponent(role)}/rollback`,
        {
          method: 'POST',
          body: {
            batchId: compaction.batchId,
            ...(validation.value !== undefined ? { reason: validation.value } : {}),
          },
        },
      );
      setNotice(
        result.alreadyRolledBack
          ? `批次 ${compaction.batchId} 之前已回滚`
          : `批次 ${compaction.batchId} 已回滚（恢复 ${result.restoredIds.length} 条）`,
      );
      await refreshAll();
    } catch (caught) {
      setErrors((prev) => setActionError(prev, errorMessage(caught)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page page-wide" data-testid="memory-page">
      <h1>角色记忆</h1>
      <p className="muted">
        记忆按角色隔离：canonical 为 append-only 事件日志，UI 编辑追加 correct 事件；用户条目在整理中受保护。
      </p>
      {error !== null && (
        <div
          className="notice notice-error notice-row"
          role="alert"
          data-testid="memory-error"
          data-error-source={errors.actionError !== null ? 'action' : 'load'}
        >
          <span>{error}</span>
          {errors.actionError === null && (
            <button
              type="button"
              className="btn btn-small"
              data-testid="memory-retry"
              onClick={() => {
                void loadRoles();
                if (selectedRole !== null) void loadDetail(selectedRole);
              }}
            >
              重试
            </button>
          )}
        </div>
      )}
      {notice !== null && (
        <div className="notice notice-ok" data-testid="memory-notice">
          {notice}
        </div>
      )}
      <div className="two-col">
        <div className="col col-narrow">
          <div className="card">
            <h2>角色</h2>
            <LoadStateNotice
              phase={rolesPhase}
              loadingText="正在加载角色…"
              errorText={errors.loadErrors.roles ?? null}
              onRetry={() => void loadRoles()}
              testId="memory-roles"
            />
            {rolesPhase === 'ready' &&
              (roles.length === 0 ? (
                <p className="muted">暂无角色记忆</p>
              ) : (
                <ul className="plain-list">
                  {roles.map((role) => (
                    <li key={role.role}>
                      <button
                        type="button"
                        className={`list-item ${role.role === selectedRole ? 'list-item-active' : ''}`}
                        data-testid="memory-role-item"
                        data-role={role.role}
                        onClick={() => setSelectedRole(role.role)}
                      >
                        <span>{role.role}</span>
                        <span className="muted small">
                          条目 {role.activeEntries}/{role.entries} · 事件 {role.eventCount}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ))}
          </div>
          <form className="card form-grid" onSubmit={(event) => void compact(event)}>
            <h2>整理</h2>
            <label className="field">
              <span>作用域</span>
              <select value={compactScope} onChange={(event) => setCompactScope(event.target.value as 'project' | 'session')}>
                <option value="project">project</option>
                <option value="session">session</option>
              </select>
            </label>
            <label className="field">
              <span>{compactScope === 'project' ? 'projectId' : 'sessionId'}</span>
              <input
                data-testid="compact-scope-id"
                value={compactScopeId}
                onChange={(event) => {
                  setCompactScopeId(event.target.value);
                  setFieldErrors((prev) => ({ ...prev, compactScopeId: '' }));
                }}
                placeholder={compactScope === 'project' ? '工作区 id（如 ws_...）' : '会话 id（s-...）'}
              />
              {fieldErrors.compactScopeId !== undefined && fieldErrors.compactScopeId.length > 0 && (
                <span className="field-error" role="alert" data-testid="compact-scope-id-error">
                  {fieldErrors.compactScopeId}
                </span>
              )}
            </label>
            <label className="field">
              <span>理由</span>
              <input
                value={compactReason}
                onChange={(event) => {
                  setCompactReason(event.target.value);
                  setFieldErrors((prev) => ({ ...prev, compactReason: '' }));
                }}
              />
              {fieldErrors.compactReason !== undefined && fieldErrors.compactReason.length > 0 && (
                <span className="field-error" role="alert" data-testid="compact-reason-error">
                  {fieldErrors.compactReason}
                </span>
              )}
            </label>
            <div className="form-actions">
              <button type="submit" className="btn" data-testid="memory-compact-btn" disabled={busy || compactScopeId.trim().length === 0}>
                整理记忆
              </button>
            </div>
          </form>
        </div>

        <div className="col col-grow">
          {selectedRole === null ? (
            <div className="card">
              <p className="muted">选择一个角色查看记忆条目。</p>
            </div>
          ) : activeDetail !== null ? (
            <div data-testid="memory-detail" data-role={activeDetail.role}>
              <div className="card">
                <div className="list-toolbar">
                  <h2>{selectedRole} 的记忆</h2>
                  <MemoryFilters
                    scopeFilter={scopeFilter}
                    scopeIdFilter={scopeIdFilter}
                    search={search}
                    includeInactive={includeInactive}
                    scopeFilterActive={scopeFilterActive}
                    onScopeFilterChange={(value) => {
                      setScopeFilter(value);
                      setScopeIdFilter('');
                    }}
                    onScopeIdFilterChange={setScopeIdFilter}
                    onSearchChange={setSearch}
                    onIncludeInactiveChange={setIncludeInactive}
                    onApply={() => void loadDetail(selectedRole)}
                  />
                </div>
                {activeDetail.markdown !== undefined && (
                  <details>
                    <summary>MEMORY.md（只读投影）</summary>
                    <div data-testid="memory-markdown">
                      <Markdown>{activeDetail.markdown}</Markdown>
                    </div>
                  </details>
                )}
              </div>

              <div className="card">
                <h2>条目（{activeDetail.entries.length}）</h2>
                {activeDetail.entries.length === 0 ? (
                  <p className="muted">暂无条目</p>
                ) : (
                  activeDetail.entries.map((entry) => (
                    <div
                      key={entry.id}
                      className="memory-entry"
                      data-testid="memory-entry"
                      data-entry-id={entry.id}
                      data-status={entry.status}
                    >
                      <div className="memory-entry-head">
                        <code>{entry.id}</code>
                        <StatusBadge status={entry.status} />
                        <span className="badge">{entry.kind}</span>
                        <span className={`badge ${entry.authoredBy === 'user' ? 'badge-user' : ''}`}>
                          {entry.authoredBy}
                        </span>
                        <span className="muted small">
                          key {entry.key} · scope {entry.scope}:{entry.scope === 'session' ? entry.sessionId : entry.projectId} · importance {entry.importance}
                        </span>
                      </div>
                      <p className="memory-content">{entry.content}</p>
                      <div className="muted small">
                        创建 {entry.createdAt} · 更新 {entry.updatedAt}
                        {entry.validUntil !== undefined ? ` · 有效期至 ${entry.validUntil}` : ''}
                        {entry.authoredBy === 'user' ? ' · 用户条目受保护' : ''}
                      </div>
                      <JsonView value={entry.evidence} label="证据" />
                      {editingId === entry.id ? (
                        <div className="edit-form">
                          <label className="field">
                            <span>修正内容（追加 correct 事件）</span>
                            <textarea
                              data-testid="memory-edit-content"
                              rows={3}
                              value={editContent}
                              onChange={(event) => {
                                setEditContent(event.target.value);
                                setFieldErrors((prev) => ({ ...prev, content: '' }));
                              }}
                            />
                            {fieldErrors.content !== undefined && fieldErrors.content.length > 0 && (
                              <span className="field-error" role="alert" data-testid="memory-content-error">
                                {fieldErrors.content}
                              </span>
                            )}
                          </label>
                          <label className="field">
                            <span>理由</span>
                            <input
                              data-testid="memory-edit-reason"
                              value={editReason}
                              onChange={(event) => {
                                setEditReason(event.target.value);
                                setFieldErrors((prev) => ({ ...prev, reason: '' }));
                              }}
                            />
                            {fieldErrors.reason !== undefined && fieldErrors.reason.length > 0 && (
                              <span className="field-error" role="alert" data-testid="memory-reason-error">
                                {fieldErrors.reason}
                              </span>
                            )}
                          </label>
                          <div className="form-actions">
                            <button
                              type="button"
                              className="btn btn-primary btn-small"
                              data-testid="memory-correct-submit"
                              disabled={busy || editContent.trim().length === 0}
                              onClick={() => void submitCorrect(entry)}
                            >
                              提交修正
                            </button>
                            <button type="button" className="btn btn-small" onClick={() => setEditingId(null)}>
                              取消
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="form-actions">
                          <button
                            type="button"
                            className="btn btn-small"
                            data-testid="memory-edit-btn"
                            disabled={entry.status !== 'active'}
                            onClick={() => startEdit(entry)}
                          >
                            编辑修正
                          </button>
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>

              <div className="card">
                <h2>整理批次（{activeDetail.compactions.length}）</h2>
                <label className="field">
                  <span>回滚理由（可选）</span>
                  <input
                    value={rollbackReason}
                    onChange={(event) => {
                      setRollbackReason(event.target.value);
                      setFieldErrors((prev) => ({ ...prev, rollbackReason: '' }));
                    }}
                  />
                  {fieldErrors.rollbackReason !== undefined && fieldErrors.rollbackReason.length > 0 && (
                    <span className="field-error" role="alert" data-testid="memory-rollback-reason-error">
                      {fieldErrors.rollbackReason}
                    </span>
                  )}
                </label>
                {activeDetail.compactions.length === 0 ? (
                  <p className="muted">暂无整理批次</p>
                ) : (
                  activeDetail.compactions.map((compaction) => (
                    <div key={compaction.batchId} className="compaction-row" data-testid="compaction-row">
                      <code>{compaction.batchId}</code>
                      <span className="muted small">
                        {compaction.scope}:{compaction.scopeId} · {compaction.reason ?? ''} · {compaction.createdAt ?? ''}
                        {compaction.rolledBackAt !== undefined ? ' · 已回滚' : ''}
                      </span>
                      <button
                        type="button"
                        className="btn btn-small"
                        data-testid="memory-rollback-btn"
                        disabled={busy || compaction.rolledBackAt !== undefined}
                        onClick={() => void rollback(compaction)}
                      >
                        回滚
                      </button>
                    </div>
                  ))
                )}
              </div>

              <div className="card">
                <h2>事件日志（{activeDetail.events.length}）</h2>
                <JsonView value={activeDetail.events} label="事件（append-only）" testId="memory-events" />
              </div>
            </div>
          ) : (
            <div className="card" data-testid="memory-detail-placeholder">
              <LoadStateNotice
                phase={detailPhase}
                loadingText="正在加载角色记忆…"
                errorText={errors.loadErrors.detail ?? null}
                onRetry={() => void loadDetail(selectedRole)}
                testId="memory-detail"
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
