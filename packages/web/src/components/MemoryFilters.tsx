export interface MemoryFiltersProps {
  scopeFilter: '' | 'project' | 'session';
  scopeIdFilter: string;
  search: string;
  includeInactive: boolean;
  scopeFilterActive: boolean;
  onScopeFilterChange: (value: '' | 'project' | 'session') => void;
  onScopeIdFilterChange: (value: string) => void;
  onSearchChange: (value: string) => void;
  onIncludeInactiveChange: (value: boolean) => void;
  onApply: () => void;
}

/** Role-memory list filters with explicit accessible names for placeholder-only inputs. */
export function MemoryFilters({
  scopeFilter,
  scopeIdFilter,
  search,
  includeInactive,
  scopeFilterActive,
  onScopeFilterChange,
  onScopeIdFilterChange,
  onSearchChange,
  onIncludeInactiveChange,
  onApply,
}: MemoryFiltersProps): React.JSX.Element {
  return (
    <div className="inline-form">
      <select
        aria-label="按作用域筛选记忆"
        value={scopeFilter}
        onChange={(event) => onScopeFilterChange(event.target.value as '' | 'project' | 'session')}
      >
        <option value="">全部作用域</option>
        <option value="project">project</option>
        <option value="session">session</option>
      </select>
      <input
        aria-label={scopeFilter === 'session' ? 'sessionId 过滤' : 'projectId 过滤'}
        value={scopeIdFilter}
        onChange={(event) => onScopeIdFilterChange(event.target.value)}
        placeholder={scopeFilter === 'session' ? 'sessionId' : 'projectId'}
        disabled={scopeFilter === ''}
      />
      <input
        data-testid="memory-search"
        aria-label="搜索记忆条目"
        value={search}
        onChange={(event) => onSearchChange(event.target.value)}
        placeholder="搜索 key/内容/id"
      />
      <label className="checkbox-row">
        <input
          type="checkbox"
          checked={includeInactive}
          onChange={(event) => onIncludeInactiveChange(event.target.checked)}
        />
        <span>含失效条目</span>
      </label>
      {scopeFilter !== '' && !scopeFilterActive && (
        <span className="muted small" data-testid="scope-hint">
          请输入 {scopeFilter === 'session' ? 'sessionId' : 'projectId'} 以应用作用域筛选
        </span>
      )}
      <button type="button" className="btn btn-small" onClick={onApply}>
        筛选
      </button>
    </div>
  );
}
