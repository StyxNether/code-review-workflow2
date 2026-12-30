import { useEffect, useState } from 'react';

export interface MermaidBlockProps {
  mermaid: string;
  testId?: string;
}

/** Mermaid source viewer with copy-to-clipboard feedback (no external renderer). */
export function MermaidBlock({ mermaid, testId }: MermaidBlockProps): React.JSX.Element {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const suffix = testId !== undefined ? `-${testId}` : '';

  useEffect(() => {
    setStatus('idle');
  }, [mermaid]);

  const copy = async (): Promise<void> => {
    try {
      if (typeof navigator === 'undefined' || navigator.clipboard === undefined) {
        throw new Error('clipboard unavailable');
      }
      await navigator.clipboard.writeText(mermaid);
      setStatus('copied');
    } catch {
      setStatus('failed');
    }
  };

  return (
    <div className="mermaid-block">
      <div className="inline-form">
        <button
          type="button"
          className="btn btn-small"
          data-testid={`copy-mermaid-btn${suffix}`}
          onClick={() => void copy()}
        >
          复制 Mermaid
        </button>
        {status === 'copied' && (
          <span className="muted small" role="status" data-testid={`copy-mermaid-status${suffix}`}>
            已复制到剪贴板
          </span>
        )}
        {status === 'failed' && (
          <span className="muted small" role="status" data-testid={`copy-mermaid-status${suffix}`}>
            复制失败，请手动选择文本
          </span>
        )}
      </div>
      <pre className="code-block" data-testid={testId}>
        {mermaid}
      </pre>
    </div>
  );
}
