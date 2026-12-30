import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { initTheme } from './theme';
import './styles.css';

// Apply the persisted theme before the first render to avoid a flash.
initTheme();

const container = document.getElementById('root');
if (container === null) throw new Error('缺少 #root 挂载点');
createRoot(container).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
