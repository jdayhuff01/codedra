// A walkthrough (map_show) beside the map, played like slides: the step being looked at with what happens
// there and example data, then the list of steps. Play moves through them; so do Back, Next and the left
// and right arrows. Escape closes it.
import { useEffect, useRef, useState } from 'react';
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
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    panel.current?.focus();
    setPlaying(false);
  }, [walkthrough.id]);
  useEffect(() => {
    list.current?.children[current ?? 0]?.scrollIntoView({ block: 'nearest' });
  }, [current]);

  const count = walkthrough.steps.length;
  const slide = current === null ? undefined : walkthrough.steps[current];
  // Longer notes and examples stay up longer. Any move by hand pauses.
  useEffect(() => {
    if (!playing || current === null) return;
    if (current >= count - 1) {
      setPlaying(false);
      return;
    }
    const length = (slide?.note.length ?? 0) + (slide?.example?.length ?? 0);
    const timer = setTimeout(() => props.onSelect(current + 1), Math.min(4000 + length * 30, 12000));
    return () => clearTimeout(timer);
  }, [playing, current, walkthrough.id]);

  const go = (step: number) => {
    setPlaying(false);
    if (step >= 0 && step < count) props.onSelect(step);
  };
  const play = () => {
    if (playing) return setPlaying(false);
    if (current === null || current === count - 1) props.onSelect(0);
    setPlaying(true);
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
        <button onClick={play} disabled={count < 2}>
          {playing ? 'Pause' : 'Play'}
        </button>
        <button className="secondary" onClick={back} disabled={!current}>
          Back
        </button>
        <button className="secondary" onClick={next} disabled={current === count - 1}>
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
      {slide && current !== null && (
        <section key={current} className="map-slide" aria-live="polite">
          <strong>{slide.name}</strong>
          <p>{slide.note}</p>
          {slide.example && (
            <>
              <span className="muted">Example data (made up)</span>
              <pre>{slide.example}</pre>
            </>
          )}
        </section>
      )}
      <ol ref={list}>
        {walkthrough.steps.map((s, i) => (
          <li key={i}>
            <button className={i === current ? 'current' : ''} aria-current={i === current ? 'step' : undefined} onClick={() => go(i)}>
              <span className="fm-plan-badge">{i + 1}</span>
              <span className="map-walkthrough-text">
                <strong>{s.name}</strong>
                {/* While stepping, the slide above has the note. */}
                {current === null && <span>{s.note}</span>}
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
