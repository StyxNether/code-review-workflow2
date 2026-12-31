import { useCallback, useEffect, useState } from 'react';
import type { SettingsSnapshotDto } from '@crw2/workflow/protocol';
import { api, errorMessage } from '../api';
import { JsonView } from '../components/JsonView';
import { isSettingsDirty, type SettingsFormValues } from '../settings-form';
import { themeLabel, type ThemePreference } from '../theme';
import { validateSettingsForm, type FieldErrors } from '../validation';
import { useApp } from '../App';

/** Settings page: shared CLI/Web validation semantics, model probe, legacy import, workspaces. */
export function SettingsPage(): React.JSX.Element {
  const { bootstrap, refreshBootstrap, theme, changeTheme } = useApp();
  const [snapshot, setSnapshot] = useState<SettingsSnapshotDto | null>(null);
  const [modelRef, setModelRef] = useState('');
  const [thinking, setThinking] = useState('');
  const [roundDefault, setRoundDefault] = useState('3');
  const [roundLimit, setRoundLimit] = useState('10');
  const [permissionMode, setPermissionMode] = useState('ask');
  const [disableExec, setDisableExec] = useState(false);
  const [parallelReview, setParallelReview] = useState(false);
  const [severeOnly, setSevereOnly] = useState(false);
  const [contextTokenBudget, setContextTokenBudget] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [probeResult, setProbeResult] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<unknown>(null);
  const [workspacePath, setWorkspacePath] = useState('');
  const [workspaceName, setWorkspaceName] = useState('');
  const [saving, setSaving] = useState(false);

  const clearFieldError = useCallback((field: string): void => {
    setFieldErrors((prev) => {
      if (prev[field] === undefined) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }, []);

  const applySnapshot = useCallback((data: SettingsSnapshotDto): void => {
    setSnapshot(data);
    setModelRef(data.settings.modelRef ?? '');
    setThinking(data.settings.thinking ?? '');
    setRoundDefault(String(data.settings.rounds.default));
    setRoundLimit(String(data.settings.rounds.limit));
    setPermissionMode(data.settings.permissionMode);
    setDisableExec(data.settings.disableExec);
    setParallelReview(data.settings.parallelReview);
    setSevereOnly(data.settings.severeOnly);
    setContextTokenBudget(
      data.settings.contextTokenBudget !== undefined ? String(data.settings.contextTokenBudget) : '',
    );
  }, []);

  const loadSnapshot = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const data = await api<SettingsSnapshotDto>('/api/config');
      applySnapshot(data);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, [applySnapshot]);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  const save = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setMessage(null);
    setError(null);
    const values: SettingsFormValues = {
      modelRef,
      thinking,
      roundDefault,
      roundLimit,
      permissionMode,
      disableExec,
      parallelReview,
      severeOnly,
      contextTokenBudget,
    };
    const validation = validateSettingsForm(values, {
      thinkingLevels: snapshot?.defaults.thinkingLevels ?? [],
    });
    if (!validation.ok) {
      setFieldErrors(validation.fieldErrors);
      const messages = Object.values(validation.fieldErrors);
      setError(`设置校验失败：${messages.join('；')}`);
      return;
    }
    setFieldErrors({});
    setSaving(true);
    try {
      const data = await api<SettingsSnapshotDto>('/api/config', {
        method: 'PUT',
        body: validation.payload,
      });
      applySnapshot(data);
      setMessage('设置已保存');
      await refreshBootstrap();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  };

  const probe = async (): Promise<void> => {
    setProbeResult(null);
    setError(null);
    try {
      const result = await api<{ ok: boolean; message: string; modelRef: string }>('/api/config/test', {
        method: 'POST',
        body: modelRef.trim().length > 0 ? { modelRef: modelRef.trim() } : {},
      });
      setProbeResult(`${result.ok ? '连通性正常' : '连通性失败'}：${result.message}（${result.modelRef}）`);
    } catch (caught) {
      setProbeResult(`连通性测试失败：${errorMessage(caught)}`);
    }
  };

  const importLegacy = async (): Promise<void> => {
    setError(null);
    try {
      const result = await api<unknown>('/api/config/import-legacy', { method: 'POST', body: {} });
      setImportResult(result);
      const fresh = await api<SettingsSnapshotDto>('/api/config');
      applySnapshot(fresh);
      setMessage('旧配置导入流程已完成');
      await refreshBootstrap();
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  const addWorkspace = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    try {
      await api('/api/workspaces', {
        method: 'POST',
        body: {
          path: workspacePath.trim(),
          ...(workspaceName.trim().length > 0 ? { name: workspaceName.trim() } : {}),
        },
      });
      setWorkspacePath('');
      setWorkspaceName('');
      setMessage('工作区已添加');
      await refreshBootstrap();
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  const removeWorkspace = async (id: string): Promise<void> => {
    setError(null);
    try {
      await api(`/api/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await refreshBootstrap();
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  const levels = snapshot?.defaults.thinkingLevels ?? [];
  const formValues: SettingsFormValues = {
    modelRef,
    thinking,
    roundDefault,
    roundLimit,
    permissionMode,
    disableExec,
    parallelReview,
    severeOnly,
    contextTokenBudget,
  };
  const dirty = isSettingsDirty(formValues, snapshot);

  return (
    <div className="page" data-testid="settings-page">
      <h1>设置</h1>
      <p className="muted">
        与 CLI 共用同一套校验语义：配置轮次 <code>0 ≤ default ≤ limit ≤ 20</code>、权限模式 ask/auto/full、思考挡位来自 core 表。
        <code>limit</code> 仅用于配置一致性校验（要求 <code>default ≤ limit</code>），不限制单次 <code>--max-iter</code>（固定 0–10）或消息提取轮次（夹取 10）。
      </p>

      {snapshot !== null && !snapshot.valid && (
        <div className="notice notice-error" role="alert">
          settings.json 当前无效：{snapshot.errors.join('；')}
        </div>
      )}
      {error !== null && (
        <div className="notice notice-error" role="alert" data-testid="settings-error">
          {error}
        </div>
      )}
      {message !== null && (
        <div className="notice notice-ok" role="status" data-testid="settings-message">
          {message}
        </div>
      )}

      {snapshot === null ? (
        <div className="card">
          <p className="muted" data-testid="settings-loading">
            正在加载设置…
          </p>
          <div className="form-actions">
            <button type="button" className="btn btn-small" data-testid="settings-retry" onClick={() => void loadSnapshot()}>
              重试加载
            </button>
          </div>
        </div>
      ) : (
      <form className="card form-grid" onSubmit={(event) => void save(event)} data-testid="settings-form">
        <h2>模型与运行</h2>
        <label className="field">
          <span>外观主题</span>
          <select
            data-testid="settings-theme"
            value={theme}
            onChange={(event) => changeTheme(event.target.value as ThemePreference)}
          >
            <option value="system">跟随系统</option>
            <option value="light">浅色</option>
            <option value="dark">深色</option>
          </select>
          <span className="muted small">当前：{themeLabel(theme)}（保存在本地浏览器，仅影响界面显示）</span>
        </label>
        <label className="field">
          <span>默认模型（modelRef）</span>
          <input
            data-testid="settings-model-ref"
            aria-invalid={fieldErrors.modelRef !== undefined}
            value={modelRef}
            onChange={(event) => {
              setModelRef(event.target.value);
              clearFieldError('modelRef');
            }}
            placeholder="例如 Provider/model-name"
          />
          {fieldErrors.modelRef !== undefined && (
            <span className="field-error" role="alert" data-testid="settings-model-ref-error">
              {fieldErrors.modelRef}
            </span>
          )}
        </label>
        <label className="field">
          <span>思考挡位（thinking；可填已知挡位或 budget:&lt;n&gt;）</span>
          <input
            data-testid="settings-thinking"
            aria-invalid={fieldErrors.thinking !== undefined}
            list="thinking-levels"
            value={thinking}
            onChange={(event) => {
              setThinking(event.target.value);
              clearFieldError('thinking');
            }}
            placeholder="留空不设置"
          />
          <datalist id="thinking-levels">
            {levels.map((level) => (
              <option key={level} value={level} />
            ))}
          </datalist>
          {fieldErrors.thinking !== undefined && (
            <span className="field-error" role="alert" data-testid="settings-thinking-error">
              {fieldErrors.thinking}
            </span>
          )}
        </label>
        <label className="field">
          <span>默认轮次 default（0–20）</span>
          <input
            data-testid="settings-rounds-default"
            aria-invalid={fieldErrors.roundDefault !== undefined}
            type="number"
            min={0}
            max={20}
            value={roundDefault}
            onChange={(event) => {
              setRoundDefault(event.target.value);
              clearFieldError('roundDefault');
            }}
          />
          {fieldErrors.roundDefault !== undefined && (
            <span className="field-error" role="alert" data-testid="settings-round-default-error">
              {fieldErrors.roundDefault}
            </span>
          )}
        </label>
        <label className="field">
          <span>配置校验上限 limit（0–20）</span>
          <input
            data-testid="settings-rounds-limit"
            aria-invalid={fieldErrors.roundLimit !== undefined}
            type="number"
            min={0}
            max={20}
            value={roundLimit}
            onChange={(event) => {
              setRoundLimit(event.target.value);
              clearFieldError('roundLimit');
            }}
          />
          {fieldErrors.roundLimit !== undefined && (
            <span className="field-error" role="alert" data-testid="settings-round-limit-error">
              {fieldErrors.roundLimit}
            </span>
          )}
        </label>
        <label className="field">
          <span>权限模式</span>
          <select
            data-testid="settings-permission-mode"
            aria-invalid={fieldErrors.permissionMode !== undefined}
            value={permissionMode}
            onChange={(event) => {
              setPermissionMode(event.target.value);
              clearFieldError('permissionMode');
            }}
          >
            <option value="ask">ask（高风险操作询问）</option>
            <option value="auto">auto（自动允许）</option>
            <option value="full">full（完全放行）</option>
          </select>
          {fieldErrors.permissionMode !== undefined && (
            <span className="field-error" role="alert" data-testid="settings-permission-mode-error">
              {fieldErrors.permissionMode}
            </span>
          )}
        </label>
        <label className="field">
          <span>上下文 token 预算（可选）</span>
          <input
            data-testid="settings-context-budget"
            aria-invalid={fieldErrors.contextTokenBudget !== undefined}
            type="number"
            min={1024}
            max={1000000}
            value={contextTokenBudget}
            onChange={(event) => {
              setContextTokenBudget(event.target.value);
              clearFieldError('contextTokenBudget');
            }}
            placeholder="留空使用默认"
          />
          {fieldErrors.contextTokenBudget !== undefined && (
            <span className="field-error" role="alert" data-testid="settings-context-budget-error">
              {fieldErrors.contextTokenBudget}
            </span>
          )}
        </label>
        <label className="checkbox-row">
          <input
            type="checkbox"
            data-testid="settings-disable-exec"
            checked={disableExec}
            onChange={(event) => setDisableExec(event.target.checked)}
          />
          <span>默认禁用命令执行（--no-exec 等价）</span>
        </label>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={parallelReview}
            onChange={(event) => setParallelReview(event.target.checked)}
          />
          <span>默认并行双视角审查（会话不提供）</span>
        </label>
        <label className="checkbox-row">
          <input
            type="checkbox"
            data-testid="settings-severe-only"
            checked={severeOnly}
            onChange={(event) => setSevereOnly(event.target.checked)}
          />
          <span>默认仅严重 findings 阻塞</span>
        </label>
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" data-testid="settings-save" disabled={saving}>
            {saving ? '保存中…' : '保存设置'}
          </button>
          {dirty && (
            <span className="badge badge-warn" data-testid="settings-dirty">
              有未保存的更改
            </span>
          )}
          <button type="button" className="btn" data-testid="settings-test" onClick={() => void probe()}>
            测试模型连通性
          </button>
          <button
            type="button"
            className="btn"
            data-testid="settings-import"
            onClick={() => void importLegacy()}
          >
            导入旧 ~/.crw 配置
          </button>
        </div>
        {probeResult !== null && (
          <div className="notice" data-testid="probe-result">
            {probeResult}
          </div>
        )}
        {importResult !== null && (
          <JsonView value={importResult} label="旧配置导入结果" defaultOpen testId="import-result" />
        )}
      </form>
      )}

      <section className="card">
        <h2>工作区</h2>
        <p className="muted">工作区用于会话的项目级记忆隔离（projectId）与路径展示，不复制任何文件。</p>
        <form className="inline-form" onSubmit={(event) => void addWorkspace(event)}>
          <input
            data-testid="workspace-path-input"
            aria-label="工作区路径"
            value={workspacePath}
            onChange={(event) => setWorkspacePath(event.target.value)}
            placeholder="本地目录绝对路径"
          />
          <input
            aria-label="工作区名称（可选）"
            value={workspaceName}
            onChange={(event) => setWorkspaceName(event.target.value)}
            placeholder="名称（可选）"
          />
          <button type="submit" className="btn" data-testid="workspace-add-btn">
            添加工作区
          </button>
        </form>
        {bootstrap.workspaces.length === 0 ? (
          <p className="muted">尚未登记工作区</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>名称</th>
                <th>路径</th>
                <th>创建时间</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {bootstrap.workspaces.map((workspace) => (
                <tr key={workspace.id}>
                  <td>{workspace.name}</td>
                  <td>
                    <code>{workspace.path}</code>
                  </td>
                  <td>{workspace.createdAt}</td>
                  <td>
                    <button
                      type="button"
                      className="btn btn-small btn-danger"
                      onClick={() => void removeWorkspace(workspace.id)}
                    >
                      移除
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
