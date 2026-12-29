import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/** Top-level error boundary: prevents a render/runtime error from blanking the SPA. */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('界面渲染失败', error, info);
  }

  override render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <div className="center-screen" data-testid="error-boundary">
          <div className="card login-card">
            <h1>界面出现错误</h1>
            <p className="muted">{this.state.error.message}</p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                window.location.href = '/';
              }}
            >
              返回首页
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
