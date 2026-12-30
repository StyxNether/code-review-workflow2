import type { RunDiffResponseDto } from '@crw2/workflow/protocol';
import type { Detail } from './types';

type VersionDto = Detail['versions'][number];
type FileViewer = { versionName: string; path: string; content: string };

export interface VersionsTabProps {
  versions: VersionDto[];
  diffFrom: string;
  diffTo: string;
  diff: RunDiffResponseDto | null;
  fileViewer: FileViewer | null;
  locateHint: string | null;
  onDiffFromChange: (value: string) => void;
  onDiffToChange: (value: string) => void;
  onLoadDiff: () => void;
  onLoadFile: (versionName: string, path: string) => void;
}

/** Code versions, file preview and version-to-version diff. */
export function VersionsTab({
  versions,
  diffFrom,
  diffTo,
  diff,
  fileViewer,
  locateHint,
  onDiffFromChange,
  onDiffToChange,
  onLoadDiff,
  onLoadFile,
}: VersionsTabProps): React.JSX.Element {
  return (
    <div>
      {locateHint !== null && (
        <div className="notice notice-ok" role="status" data-testid="version-locate-hint">
          {locateHint}
        </div>
      )}
      <div className="card" data-testid="versions-list">
        <h2>版本（{versions.length}）</h2>
        {versions.length === 0 ? (
          <p className="muted">无代码版本</p>
        ) : (
          versions.map((version) => (
            <div key={version.versionName} className="version-card">
              <div className="worklog-head">
                <strong>{version.versionName}</strong>
                <span className="muted small">
                  versionNo {version.versionNo ?? '-'} · {version.manifest.files.length} 文件 ·{' '}
                  {version.manifest.totalBytes} 字节 · {version.createdAt}
                </span>
              </div>
              <div className="muted small">
                fingerprint <code>{version.fingerprint}</code>
              </div>
              <ul className="compact-list">
                {version.manifest.files.map((file) => (
                  <li key={file.path}>
                    <code>{file.path}</code>（{file.bytes} 字节，{file.lines} 行）
                    <button
                      type="button"
                      className="btn btn-small"
                      data-testid="version-file-btn"
                      onClick={() => onLoadFile(version.versionName, file.path)}
                    >
                      查看
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))
        )}
        {fileViewer !== null && (
          <div className="file-viewer" data-testid="file-content">
            <h3>
              {fileViewer.versionName} / {fileViewer.path}
            </h3>
            <pre className="code-block">{fileViewer.content}</pre>
          </div>
        )}
      </div>
      <div className="card">
        <h2>版本 Diff</h2>
        <div className="inline-form">
          <select
            data-testid="diff-from"
            aria-label="Diff 起始版本"
            value={diffFrom}
            onChange={(event) => onDiffFromChange(event.target.value)}
          >
            {versions.map((version) => (
              <option key={version.versionName} value={version.versionName}>
                {version.versionName}
              </option>
            ))}
          </select>
          <span>→</span>
          <select
            data-testid="diff-to"
            aria-label="Diff 目标版本"
            value={diffTo}
            onChange={(event) => onDiffToChange(event.target.value)}
          >
            {versions.map((version) => (
              <option key={version.versionName} value={version.versionName}>
                {version.versionName}
              </option>
            ))}
          </select>
          <button type="button" className="btn" data-testid="diff-btn" onClick={onLoadDiff}>
            查看 Diff
          </button>
        </div>
        {diff !== null && (
          <div data-testid="diff-result">
            {diff.files.length === 0 ? (
              <p className="muted">无差异</p>
            ) : (
              diff.files.map((file) => (
                <div key={file.path} className="diff-file">
                  <div>
                    <code>{file.path}</code>{' '}
                    <span className={`badge badge-status-${file.status}`}>{file.status}</span>
                  </div>
                  <pre className="code-block diff-lines">
                    {file.lines.map((line, index) => (
                      <span
                        key={index}
                        className={
                          line.startsWith('+')
                            ? 'diff-add'
                            : line.startsWith('-')
                              ? 'diff-remove'
                              : 'diff-context'
                        }
                      >
                        {line}
                        {'\n'}
                      </span>
                    ))}
                  </pre>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
