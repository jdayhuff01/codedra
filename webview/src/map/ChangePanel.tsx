// How changes are called out on the map: a coloured tab on each changed box, and a panel that lists them.
import { useState } from 'react';
import type { DiffBox, MapDiff } from '../../../src/shared/protocol';
import type { ChangeMark } from './change';

const TAB: Record<ChangeMark, { text: string; title: string }> = {
  added: { text: '+ New', title: 'Not on GitHub yet. Click to see the code.' },
  changed: { text: '● Edited', title: 'Differs from GitHub. Click to see what changed.' },
  removed: { text: '− Removed', title: 'Removed: still on GitHub.' },
  impact: { text: 'Affected', title: 'Not edited, but it leads to something that changed.' },
};

/** Sits on the box's top-right corner, outside it, so it reads even when zoomed out. */
export function ChangeTab({ mark }: { mark?: ChangeMark }) {
  if (!mark) return null;
  return (
    <div className={`fm-change-tab change-${mark}`} title={TAB[mark].title}>
      {TAB[mark].text}
    </div>
  );
}

/** Every new, edited and removed box. A name shows it on the map; "diff" opens its file's changes. */
export function ChangePanel(props: {
  diff: MapDiff;
  /** `diff` holds only the open group's boxes. */
  inGroup: boolean;
  current: string | null;
  spotlight: boolean;
  onSpotlight: (on: boolean) => void;
  onShow: (id: string) => void;
  onDiff: (path: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const { diff, current } = props;
  const sections: [ChangeMark, string, DiffBox[]][] = [
    ['changed', 'Edited', diff.changed],
    ['added', 'New', diff.added],
    ['removed', 'Removed', diff.removed],
  ];
  const all = sections.flatMap(([, , boxes]) => boxes);
  if (all.length === 0) {
    // Said rather than hidden, so it doesn't look like the changes are gone.
    return props.inGroup ? <div className="map-changes map-changes-head muted">No changes in this group</div> : null;
  }

  const at = all.findIndex((b) => b.id === current);
  const step = (by: number) => {
    const next = at < 0 ? (by > 0 ? 0 : all.length - 1) : (at + by + all.length) % all.length;
    props.onShow(all[next].id);
  };

  return (
    <div className="map-changes">
      <div className="map-changes-head">
        <button className="map-changes-toggle" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? '▾' : '▸'} {props.inGroup ? 'Changes in this group' : 'Changes'}
        </button>
        {sections.map(([mark, label, boxes]) =>
          boxes.length ? (
            <span key={mark} className={`map-changes-count change-${mark}`} title={label}>
              {boxes.length} {label.toLowerCase()}
            </span>
          ) : null,
        )}
      </div>
      {open && (
        <>
          <div className="map-changes-controls">
            <button className="secondary" onClick={() => step(-1)} title="Previous change">
              ‹
            </button>
            <button className="secondary" onClick={() => step(1)} title="Next change">
              ›
            </button>
            <span className="muted">{at < 0 ? `${all.length} total` : `${at + 1} of ${all.length}`}</span>
            <label className="map-check" title="Fade everything that didn't change">
              <input type="checkbox" checked={props.spotlight} onChange={(e) => props.onSpotlight(e.target.checked)} />
              Fade the rest
            </label>
          </div>
          <div className="map-changes-list">
            {sections.map(([mark, label, boxes]) =>
              boxes.length ? (
                <section key={mark}>
                  <h4 className={`change-${mark}`}>{label}</h4>
                  <ul>
                    {boxes.map((b) => (
                      <li key={b.id} className={b.id === current ? 'current' : ''}>
                        <button className="map-changes-name" onClick={() => props.onShow(b.id)} title="Show on the map">
                          <span>{b.name}</span>
                          <span className="muted">{b.filePath}</span>
                        </button>
                        {b.diffPath && (
                          <button className="secondary" onClick={() => props.onDiff(b.diffPath!)} title="See what changed">
                            diff
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null,
            )}
          </div>
        </>
      )}
    </div>
  );
}
