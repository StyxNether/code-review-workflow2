import { memo, useId, useMemo, useState } from 'react';
import { summarizeJson } from '../api';
import {
  JSON_VIEW_PREVIEW_LIMIT,
  formatJsonValue,
  truncateJsonPreview,
} from '../json-preview';

export interface JsonViewProps {
  value: unknown;
  label?: string;
  defaultOpen?: boolean;
  testId?: string;
}

/** Collapsible JSON/code viewer: shows a shape summary until expanded. */
export const JsonView = memo(function JsonView({
  value,
  label,
  defaultOpen = false,
  testId,
}: JsonViewProps): React.JSX.Element {
  const [open, setOpen] = useState(defaultOpen);
  const [showAll, setShowAll] = useState(false);
  const rawId = useId();
  const contentId = `json-view-${rawId.replace(/:/g, '')}`;
  // Formatting is lazy: collapsed views (timeline/log lists can mount hundreds)
  // never stringify their payload until the user expands them.
  const pretty = useMemo(() => (open ? formatJsonValue(value) : ''), [open, value]);
  const preview = useMemo(
    () =>
      open
        ? truncateJsonPreview(pretty, showAll ? Number.POSITIVE_INFINITY : JSON_VIEW_PREVIEW_LIMIT)
        : null,
    [open, pretty, showAll],
  );
  const toggleLabel = `${open ? '折叠' : '展开'} ${label ?? 'JSON 内容'}`;

  return (
    <div className="json-view" data-testid={testId}>
      <div className="json-view-head">
        {label !== undefined && <span className="json-label">{label}</span>}
        <code className="json-summary">{summarizeJson(value)}</code>
        <button
          type="button"
          className="btn btn-small"
          aria-expanded={open}
          aria-controls={contentId}
          aria-label={toggleLabel}
          onClick={() => {
            setOpen((prev) => !prev);
            setShowAll(false);
          }}
        >
          {open ? '折叠' : '展开'}
        </button>
      </div>
      {open && preview !== null && preview.truncated && (
        <div className="notice notice-warn json-truncated" role="status" data-testid="json-view-truncated">
          <span>
            内容过大（共 {preview.totalChars} 字符），仅显示前 {preview.shownChars} 字符。
          </span>
          <button
            type="button"
            className="btn btn-small"
            data-testid="json-view-show-all"
            onClick={() => setShowAll(true)}
          >
            显示全部
          </button>
        </div>
      )}
      {open && preview !== null && showAll && preview.totalChars > JSON_VIEW_PREVIEW_LIMIT && (
        <button
          type="button"
          className="btn btn-small"
          data-testid="json-view-show-page"
          onClick={() => setShowAll(false)}
        >
          仅显示前 {JSON_VIEW_PREVIEW_LIMIT} 字符
        </button>
      )}
      <pre className="code-block" id={contentId} hidden={!open}>
        {open && preview !== null ? preview.text : ''}
      </pre>
    </div>
  );
});
