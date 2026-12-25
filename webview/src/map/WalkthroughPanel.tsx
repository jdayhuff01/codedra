// A walkthrough (map_show) beside the map: the title, the steps with their notes, Back, Next and Close.
// Left and right arrows step through it, and Escape closes it.
import { useEffect, useRef } from 'react';
import type { Walkthrough } from '../../../src/shared/protocol';

export function WalkthroughPanel(props: {
  walkthrough: Walkthrough;
  /** The step being looked at, from 0, or null for the whole path. */
  current: number | null;
  onSelect: (step: number) => void;
  onClose: () => void;
}) {
  const { walkthrough, current } = props;
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  // Braces: an effect must return nothing, and newer Chromium returns a promise from scrollIntoView.
  useEffect(() => {
    panel.current?.focus();
  }, [walkthrough.id]);
  useEffect(() => {
    list.current?.children[current ?? 0]?.scrollIntoView({ block: 'nearest' });
  }, [current]);

  const count = walkthrough.steps.length;
  const go = (step: number) => {
    if (step >= 0 && step < count) props.onSelect(step);
  };
  const next = () => go(current === null ? 0 : current + 1);
  const back = () => go((current ?? 0) - 1);

  return (
    <div
      ref={panel}
      className="map-walkthrough"
      role="region"
      aria-label={`Walkthrough: ${walkthrough.title}`}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight') next();
        else if (e.key === 'ArrowLeft') back();
        else if (e.key === 'Escape') props.onClose();
        else return;
        e.preventDefault();
      }}
    >
      <h3>{walkthrough.title}</h3>
      <div className="map-walkthrough-controls">
        <button className="secondary" onClick={back} disabled={!current}>
          Back
        </button>
        <button onClick={next} disabled={current === count - 1}>
          Next
        </button>
        <span className="muted" aria-live="polite">
          {current === null ? `${count} ${count === 1 ? 'step' : 'steps'}` : `${current + 1} of ${count}`}
        </span>
        <span className="map-spacer" />
        <button className="secondary" onClick={props.onClose}>
          Close
        </button>
      </div>
      <ol ref={list}>
        {walkthrough.steps.map((s, i) => (
          <li key={i}>
            <button className={i === current ? 'current' : ''} aria-current={i === current ? 'step' : undefined} onClick={() => props.onSelect(i)}>
              <span className="fm-plan-badge">{i + 1}</span>
              <span className="map-walkthrough-text">
                <strong>{s.name}</strong>
                <span>{s.note}</span>
                {!s.onMap ? (
                  <em>No longer on the map</em>
                ) : s.link === 'unconfirmed' ? (
                  <em>Not confirmed by the parser</em>
                ) : s.link === 'inferred' ? (
                  <em>Link inferred by the AI</em>
                ) : s.via.length ? (
                  <em>Called through {s.via.join(' → ')}</em>
                ) : null}
              </span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}
