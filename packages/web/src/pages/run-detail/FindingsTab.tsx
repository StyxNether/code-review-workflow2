import { StatusBadge } from '../../components/StatusBadge';
import { findingLocationPath, type FindingDto, type FixItemDto } from './types';

export interface FindingsTabProps {
  findings: FindingDto[];
  fixes: FixItemDto[];
  fixesDeleted: string[];
  severityFilter: string;
  onSeverityFilter: (value: string) => void;
  onLocateFinding: (finding: FindingDto) => void;
}

/** Findings + fixes with severity filter and jump-to-version action. */
export function FindingsTab({
  findings,
  fixes,
  fixesDeleted,
  severityFilter,
  onSeverityFilter,
  onLocateFinding,
}: FindingsTabProps): React.JSX.Element {
  const filteredFindings = findings.filter(
    (finding) => severityFilter === '' || finding.severity === severityFilter,
  );
  return (
    <div>
      <div className="card">
        <div className="list-toolbar">
          <h2>Findings（{filteredFindings.length}/{findings.length}）</h2>
          <select
            data-testid="findings-severity-filter"
            aria-label="按严重度筛选 findings"
            value={severityFilter}
            onChange={(event) => onSeverityFilter(event.target.value)}
          >
            <option value="">全部严重度</option>
            <option value="严重">严重</option>
            <option value="一般">一般</option>
            <option value="建议">建议</option>
          </select>
        </div>
        {filteredFindings.length === 0 ? (
          <p className="muted">当前筛选下无 findings</p>
        ) : (
          <table className="table" data-testid="findings-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>严重度</th>
                <th>位置</th>
                <th>问题</th>
                <th>建议</th>
                <th>来源视角</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {filteredFindings.map((finding, index) => {
                const locationPath = findingLocationPath(finding.location);
                return (
                  <tr key={finding.id ?? String(index)}>
                    <td>{finding.id ?? `#${String(index + 1)}`}</td>
                    <td>
                      <StatusBadge status={finding.severity} />
                    </td>
                    <td>
                      <code>{finding.location}</code>
                    </td>
                    <td>{finding.issue}</td>
                    <td>{finding.suggestion ?? '-'}</td>
                    <td>{finding.views?.join(', ') ?? '-'}</td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-small"
                        data-testid="finding-locate-btn"
                        title={locationPath !== null ? `在代码版本中查看 ${locationPath}` : undefined}
                        disabled={locationPath === null}
                        onClick={() => onLocateFinding(finding)}
                      >
                        查看版本
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      <div className="card">
        <h2>Fixes（{fixes.length}）</h2>
        {fixesDeleted.length > 0 && (
          <div className="muted small">批准删除：{fixesDeleted.join(', ')}</div>
        )}
        {fixes.length === 0 ? (
          <p className="muted">无修复项</p>
        ) : (
          <table className="table" data-testid="fixes-table">
            <thead>
              <tr>
                <th>finding_id</th>
                <th>状态</th>
                <th>说明</th>
              </tr>
            </thead>
            <tbody>
              {fixes.map((fix, index) => (
                <tr key={`${fix.finding_id}-${String(index)}`}>
                  <td>{fix.finding_id}</td>
                  <td>
                    <StatusBadge status={fix.status} />
                  </td>
                  <td>{fix.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
