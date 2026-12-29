import { useState } from 'react';
import { summarizeJson } from '../api';

export interface JsonViewProps {
  value: unknown;
  label?: string;
  defaultOpen?: boolean;
  testId?: string;
}

/** Collapsible JSON/code viewer: shows a shape summary until expanded. */
export function JsonView({
  value,
  label,
  defaultOpen = false,
  testId,
}: JsonViewProps): React.JSX.Element {
  const [open, setOpen] = useState(defaultOpen);
  const pretty = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return (
    <div className="json-view" data-testid={testId}>
      <div className="json-view-head">
        {label !== undefined && <span className="json-label">{label}</span>}
        <code className="json-summary">{summarizeJson(value)}</code>
        <button type="button" className="btn btn-small" onClick={() => setOpen((prev) => !prev)}>
          {open ? '折叠' : '展开'}
        </button>
      </div>
      {open && <pre className="code-block">{pretty ?? 'null'}</pre>}
    </div>
  );
}
