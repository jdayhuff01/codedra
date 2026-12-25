// The line under the map's toolbar that says what Update is doing, and afterwards how it went.
import { useEffect, useState } from 'react';
import type { DescriptionsState } from '../../../src/shared/protocol';

export function UpdateStatus({ state }: { state: DescriptionsState | null }) {
  const running = state?.running ?? false;
  const [seconds, setSeconds] = useState(0);
  const [dismissed, setDismissed] = useState<DescriptionsState['outcome']>(null);
  // A clock, so a long step still visibly moves.
  useEffect(() => {
    if (!running) return;
    const started = Date.now();
    setSeconds(0);
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [running]);

  const outcome = state?.outcome && state.outcome !== dismissed ? state.outcome : null;
  if (!running && !outcome) return null;
  return (
    <div className={`map-update${!running && outcome?.failed ? ' failed' : ''}`} role="status">
      {running ? (
        <>
          <span className="map-update-spinner" aria-hidden="true" />
          <span>{state?.detail ?? 'Updating…'}</span>
          {/* Not announced each second. */}
          <span className="muted" aria-hidden="true">
            {seconds}s
          </span>
        </>
      ) : (
        <>
          <span>{outcome!.message}</span>
          <button className="secondary" onClick={() => setDismissed(outcome)}>
            Dismiss
          </button>
        </>
      )}
    </div>
  );
}
