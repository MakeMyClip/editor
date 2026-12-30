import type { ReactNode } from 'react';

const TABS = [
  { id: 'media', label: 'Media' },
  { id: 'history', label: 'History' },
  { id: 'selected', label: 'Selected' },
] as const;

export type SideTab = (typeof TABS)[number]['id'];

/** The id a tab's content goes by, for the tab to name it. */
export const sideContentId = (id: SideTab): string => `side-content-${id}`;
export const sideTabId = (id: SideTab): string => `side-tab-${id}`;

/**
 * The left column's tabs. All stay mounted, so the render queue survives a look
 * at History. In a narrow window the selection is a tab too; its content is laid
 * over this column by the page, which keeps it mounted when the window widens.
 */
export function SidePanel({
  media,
  history,
  current,
  hasSelectedTab,
  isSelectionEmpty,
  onSelect,
}: {
  media: ReactNode;
  history: ReactNode;
  current: SideTab;
  hasSelectedTab: boolean;
  isSelectionEmpty: boolean;
  onSelect: (tab: SideTab) => void;
}) {
  const content = { media, history };

  return (
    <>
      <div className="side-tabs" role="tablist" aria-label="Left column">
        {TABS.filter(({ id }) => id !== 'selected' || hasSelectedTab).map(({ id, label }) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={sideTabId(id)}
            aria-selected={id === current}
            aria-controls={sideContentId(id)}
            className={`side-tab${id === current ? ' is-current' : ''}`}
            disabled={id === 'selected' && isSelectionEmpty}
            onClick={() => onSelect(id)}
          >
            {label}
          </button>
        ))}
      </div>
      {(['media', 'history'] as const).map((id) => (
        <div
          key={id}
          role="tabpanel"
          id={sideContentId(id)}
          aria-labelledby={sideTabId(id)}
          className="side-content"
          hidden={id !== current}
        >
          {content[id]}
        </div>
      ))}
    </>
  );
}
