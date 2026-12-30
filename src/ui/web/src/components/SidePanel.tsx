import { type ReactNode, useState } from 'react';

const TABS = [
  { id: 'media', label: 'Media' },
  { id: 'history', label: 'History' },
] as const;

/** The left column's tabs. Both stay mounted, so the render queue survives a look at History. */
export function SidePanel({ media, history }: { media: ReactNode; history: ReactNode }) {
  const [current, setCurrent] = useState<(typeof TABS)[number]['id']>('media');
  const content = { media, history };

  return (
    <>
      <div className="side-tabs" role="tablist" aria-label="Left column">
        {TABS.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={`side-tab-${id}`}
            aria-selected={id === current}
            aria-controls={`side-content-${id}`}
            className={`side-tab${id === current ? ' is-current' : ''}`}
            onClick={() => setCurrent(id)}
          >
            {label}
          </button>
        ))}
      </div>
      {TABS.map(({ id }) => (
        <div
          key={id}
          role="tabpanel"
          id={`side-content-${id}`}
          aria-labelledby={`side-tab-${id}`}
          className="side-content"
          hidden={id !== current}
        >
          {content[id]}
        </div>
      ))}
    </>
  );
}
