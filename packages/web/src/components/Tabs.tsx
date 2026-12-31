import { useRef } from 'react';
import { nextTabIndex } from '../tabs';

export interface TabItem<T extends string> {
  readonly id: T;
  readonly label: string;
}

export interface TabsProps<T extends string> {
  items: readonly TabItem<T>[];
  active: T;
  onChange: (id: T) => void;
  ariaLabel: string;
  tabIdPrefix: string;
  panelIdPrefix: string;
  testIdPrefix?: string;
  renderPanel: (id: T) => React.ReactNode;
}

/**
 * Accessible tabs: roving tabIndex, Arrow/Home/End navigation and one panel
 * element per tab (so every aria-controls points at an existing tabpanel).
 * Only the active panel's content is mounted.
 */
export function Tabs<T extends string>({
  items,
  active,
  onChange,
  ariaLabel,
  tabIdPrefix,
  panelIdPrefix,
  testIdPrefix,
  renderPanel,
}: TabsProps<T>): React.JSX.Element {
  const tabNodes = useRef(new Map<T, HTMLButtonElement>());
  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const next = nextTabIndex(index, event.key, items.length);
    if (next === null) return;
    const target = items[next];
    if (target === undefined) return;
    event.preventDefault();
    onChange(target.id);
    tabNodes.current.get(target.id)?.focus();
  };

  return (
    <>
      <div className="tabs" role="tablist" aria-label={ariaLabel}>
        {items.map((item, index) => (
          <button
            key={item.id}
            ref={(node) => {
              if (node === null) tabNodes.current.delete(item.id);
              else tabNodes.current.set(item.id, node);
            }}
            type="button"
            role="tab"
            id={`${tabIdPrefix}-${item.id}`}
            aria-selected={active === item.id}
            aria-controls={`${panelIdPrefix}-${item.id}`}
            tabIndex={active === item.id ? 0 : -1}
            data-testid={testIdPrefix !== undefined ? `${testIdPrefix}-${item.id}` : undefined}
            className={`tab ${active === item.id ? 'tab-active' : ''}`}
            onClick={() => onChange(item.id)}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {items.map((item) => (
        <div
          key={item.id}
          role="tabpanel"
          id={`${panelIdPrefix}-${item.id}`}
          aria-labelledby={`${tabIdPrefix}-${item.id}`}
          hidden={active !== item.id}
          tabIndex={0}
        >
          {active === item.id ? renderPanel(item.id) : null}
        </div>
      ))}
    </>
  );
}
