import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ApprovalDto, BootstrapDto } from '@crw2/workflow/protocol';
import { api, errorMessage, startPolling, subscribeUnauthorized } from './api';
import { ApprovalModal } from './components/ApprovalModal';
import {
  getCurrentThemePreference,
  nextThemePreference,
  setThemePreference,
  subscribeTheme,
  themeLabel,
  type ThemePreference,
} from './theme';

// Route-level code splitting keeps the initial bundle small; each page is
// loaded on demand and wrapped in a Suspense fallback below.
const SessionsPage = lazy(() =>
  import('./pages/SessionsPage').then((module) => ({ default: module.SessionsPage })),
);
const RunsPage = lazy(() =>
  import('./pages/RunsPage').then((module) => ({ default: module.RunsPage })),
);
const WorkflowsPage = lazy(() =>
  import('./pages/WorkflowsPage').then((module) => ({ default: module.WorkflowsPage })),
);
const MemoryPage = lazy(() =>
  import('./pages/MemoryPage').then((module) => ({ default: module.MemoryPage })),
);
const SettingsPage = lazy(() =>
  import('./pages/SettingsPage').then((module) => ({ default: module.SettingsPage })),
);
const RunDetailPage = lazy(() =>
  import('./pages/run-detail/RunDetailPage').then((module) => ({ default: module.RunDetailPage })),
);

export interface AppContextValue {
  bootstrap: BootstrapDto;
  refreshBootstrap: () => Promise<void>;
  refreshApprovals: () => Promise<void>;
  navigate: (to: string) => void;
  pathname: string;
  theme: ThemePreference;
  changeTheme: (preference: ThemePreference) => void;
}

export const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (value === null) throw new Error('AppContext 尚未初始化');
  return value;
}

const NAV_ITEMS: Array<{ to: string; label: string; match: (pathname: string) => boolean }> = [
  { to: '/', label: '会话', match: (pathname) => pathname === '/' || pathname === '/sessions' },
  { to: '/runs', label: '运行记录', match: (pathname) => pathname === '/runs' },
  { to: '/workflows', label: '工作流与补丁', match: (pathname) => pathname === '/workflows' },
  { to: '/memory', label: '角色记忆', match: (pathname) => pathname === '/memory' },
  { to: '/settings', label: '设置', match: (pathname) => pathname === '/settings' },
];

function pageTitle(pathname: string): string {
  if (pathname === '/' || pathname === '/sessions') return '会话';
  if (pathname === '/runs') return '运行记录';
  if (pathname.startsWith('/runs/')) return '运行详情';
  if (pathname === '/workflows') return '工作流与补丁';
  if (pathname === '/memory') return '角色记忆';
  if (pathname === '/settings') return '设置';
  return '页面不存在';
}

function safeDecode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function routeView(pathname: string): React.JSX.Element {
  if (pathname === '/' || pathname === '/sessions') return <SessionsPage />;
  if (pathname === '/runs') return <RunsPage />;
  if (pathname.startsWith('/runs/')) {
    const runId = safeDecode(pathname.slice('/runs/'.length));
    if (runId === null || !/^r-\d{8}-[a-f0-9]{4}$/.test(runId)) {
      return (
        <div className="page" data-testid="not-found-page">
          <h1>页面不存在</h1>
          <p className="muted">无效的运行 id。</p>
        </div>
      );
    }
    return <RunDetailPage key={runId} runId={runId} />;
  }
  if (pathname === '/workflows') return <WorkflowsPage />;
  if (pathname === '/memory') return <MemoryPage />;
  if (pathname === '/settings') return <SettingsPage />;
  return (
    <div className="page">
      <h1>页面不存在</h1>
      <p className="muted">未知路径：{pathname}</p>
    </div>
  );
}

/** Root application: token exchange, auth gate, navigation, approval modal. */
export function App(): React.JSX.Element {
  const [status, setStatus] = useState<'loading' | 'login' | 'ready'>('loading');
  const [bootstrap, setBootstrap] = useState<BootstrapDto | null>(null);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [tokenInput, setTokenInput] = useState('');
  const [pathname, setPathname] = useState(() => window.location.pathname);
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalDto[]>([]);
  const [dismissedSignature, setDismissedSignature] = useState<string | null>(null);
  const [theme, setTheme] = useState<ThemePreference>(() => getCurrentThemePreference());
  const initialized = useRef(false);

  useEffect(() => subscribeTheme(setTheme), []);

  const loadBootstrap = useCallback(async (): Promise<void> => {
    const data = await api<BootstrapDto>('/api/bootstrap');
    setBootstrap(data);
    setLoginError(null);
    setStatus('ready');
  }, []);

  const refreshBootstrap = useCallback(async (): Promise<void> => {
    try {
      await loadBootstrap();
    } catch {
      // Keep the previous bootstrap snapshot on transient refresh failures.
    }
  }, [loadBootstrap]);

  const refreshApprovals = useCallback(async (): Promise<void> => {
    try {
      const data = await api<{ approvals: ApprovalDto[] }>('/api/approvals?status=pending');
      setPendingApprovals(data.approvals);
    } catch {
      // Ignore transient polling failures; the next tick retries.
    }
  }, []);

  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
    const bootstrapAuth = async (): Promise<void> => {
      const params = new URLSearchParams(window.location.search);
      const token = params.get('token');
      try {
        if (token !== null && token.length > 0) {
          // Remove the secret from the address bar/history before any network
          // call so a failed exchange cannot leave it visible or in history.
          window.history.replaceState(null, '', window.location.pathname || '/');
          await api('/api/auth/session', { method: 'POST', body: { token } });
        }
        await loadBootstrap();
      } catch (error) {
        setLoginError(errorMessage(error));
        setStatus('login');
      }
    };
    void bootstrapAuth();
  }, [loadBootstrap]);

  useEffect(() => {
    const onPopState = (): void => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    document.title = `${pageTitle(pathname)} · crw2`;
  }, [pathname]);

  useEffect(
    () =>
      subscribeUnauthorized(() => {
        // Cookie expired or the server restarted with a new token: drop all
        // session-bound UI state and return to the login gate.
        setStatus('login');
        setBootstrap(null);
        setPendingApprovals([]);
        setDismissedSignature(null);
        setLoginError('登录状态已失效，请重新输入访问 token');
      }),
    [],
  );

  useEffect(() => {
    if (status !== 'ready') return;
    return startPolling(() => refreshApprovals(), 3000);
  }, [status, refreshApprovals]);

  const navigate = useCallback((to: string): void => {
    if (window.location.pathname !== to) {
      window.history.pushState(null, '', to);
    }
    setPathname(to.split('?')[0] ?? to);
  }, []);

  const pendingSignature = useMemo(
    () =>
      pendingApprovals
        .map((item) => item.id)
        .sort()
        .join(','),
    [pendingApprovals],
  );

  const submitLogin = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setLoginError(null);
    try {
      await api('/api/auth/session', { method: 'POST', body: { token: tokenInput.trim() } });
      await loadBootstrap();
      setTokenInput('');
    } catch (error) {
      setLoginError(errorMessage(error));
    }
  };

  const decideApproval = async (
    approvalId: string,
    decision: 'approve' | 'deny',
    reason?: string,
  ): Promise<void> => {
    await api(`/api/approvals/${encodeURIComponent(approvalId)}/decision`, {
      method: 'POST',
      body: { decision, ...(reason !== undefined ? { reason } : {}) },
    });
    await refreshApprovals();
    await refreshBootstrap();
  };

  const changeTheme = useCallback((next: ThemePreference): void => {
    setThemePreference(next);
    setTheme(next);
  }, []);

  const cycleTheme = (): void => {
    changeTheme(nextThemePreference(theme));
  };

  if (status === 'loading') {
    return (
      <div className="center-screen">
        <div className="card">
          <h1>code-review-workflow2</h1>
          <p className="muted">正在连接本地服务…</p>
        </div>
      </div>
    );
  }

  if (status === 'login') {
    return (
      <div className="center-screen">
        <form className="card login-card" onSubmit={(event) => void submitLogin(event)}>
          <h1>登录本地服务</h1>
          <p className="muted">
            请粘贴启动服务时打印的一次性 token（或使用带 <code>?token=</code> 的地址打开）。
          </p>
          <label className="field">
            <span>访问 token</span>
            <input
              data-testid="login-token"
              type="password"
              autoComplete="off"
              value={tokenInput}
              onChange={(event) => setTokenInput(event.target.value)}
              placeholder="一次性 token"
            />
          </label>
          {loginError !== null && (
            <div className="notice notice-error" role="alert">
              {loginError}
            </div>
          )}
          <button type="submit" className="btn btn-primary" data-testid="login-submit">
            登录
          </button>
        </form>
      </div>
    );
  }

  if (bootstrap === null) return <div className="center-screen">正在加载…</div>;

  const contextValue: AppContextValue = {
    bootstrap,
    refreshBootstrap,
    refreshApprovals,
    navigate,
    pathname,
    theme,
    changeTheme,
  };
  const modalVisible = pendingApprovals.length > 0 && dismissedSignature !== pendingSignature;

  return (
    <AppContext.Provider value={contextValue}>
      <div className="layout">
        <aside className="sidebar">
          <div className="brand">
            <strong>crw2</strong>
            <span className="muted">code-review-workflow2</span>
          </div>
          <nav className="nav" aria-label="主导航">
            {NAV_ITEMS.map((item) => (
              <a
                key={item.to}
                href={item.to}
                data-testid={`nav-${item.to === '/' ? 'sessions' : item.to.slice(1)}`}
                className={`nav-link ${item.match(pathname) ? 'nav-link-active' : ''}`}
                aria-current={item.match(pathname) ? 'page' : undefined}
                onClick={(event) => {
                  event.preventDefault();
                  navigate(item.to);
                }}
              >
                {item.label}
              </a>
            ))}
          </nav>
          <div className="sidebar-foot">
            <span className={`badge ${bootstrap.app.coreAvailable ? 'badge-ok' : 'badge-warn'}`}>
              {bootstrap.app.coreAvailable ? 'core 就绪' : 'core 不可用'}
            </span>
            <span className="muted small">数据目录：{bootstrap.app.dataDirLabel}</span>
          </div>
        </aside>
        <div className="main-col">
          <header className="topbar">
            <div className="topbar-title">{pageTitle(pathname)}</div>
            <div className="topbar-actions">
              <button
                type="button"
                className="btn btn-small"
                data-testid="theme-toggle"
                aria-label={`切换主题（当前：${themeLabel(theme)}）`}
                title="切换主题：跟随系统 → 浅色 → 深色"
                onClick={cycleTheme}
              >
                主题：{themeLabel(theme)}
              </button>
              <button
                type="button"
                className="btn btn-small"
                data-testid="open-approvals-btn"
                onClick={() => {
                  setDismissedSignature(null);
                  void refreshApprovals();
                }}
              >
                审批 {pendingApprovals.length > 0 ? `(${pendingApprovals.length})` : ''}
              </button>
              <button
                type="button"
                className="btn btn-small"
                onClick={() => void refreshBootstrap()}
              >
                刷新
              </button>
            </div>
          </header>
          <main className="content">
            <Suspense
              fallback={
                <div className="page" data-testid="page-loading">
                  <p className="muted" role="status">
                    正在加载页面…
                  </p>
                </div>
              }
            >
              {routeView(pathname)}
            </Suspense>
          </main>
        </div>
      </div>
      <ApprovalModal
        approvals={pendingApprovals}
        visible={modalVisible}
        onDecide={decideApproval}
        onDismiss={() => setDismissedSignature(pendingSignature)}
      />
    </AppContext.Provider>
  );
}
