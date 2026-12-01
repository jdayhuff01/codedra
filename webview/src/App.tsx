import { useEffect, useState } from 'react';
import type { Screen } from '../../src/shared/protocol';
import { onEvent } from './rpc';
import { MapScreen } from './screens/MapScreen';
import { Preflight } from './screens/Preflight';
import { Progress } from './screens/Progress';
import { Setup } from './screens/Setup';
import { Welcome } from './screens/Welcome';

export interface Nav {
  go(screen: Screen, options?: { scanId?: string }): void;
}

export function App(props: { initialScreen: Screen; initialScanId: string | null; initialRouteId: string | null }) {
  const [screen, setScreen] = useState<Screen>(props.initialScreen);
  const [scanId, setScanId] = useState<string | null>(props.initialScanId);

  useEffect(
    () =>
      onEvent('navigate', ({ screen: next, scanId: id }) => {
        if (id) setScanId(id);
        setScreen(next);
      }),
    [],
  );

  const nav: Nav = {
    go: (next, options) => {
      if (options?.scanId) setScanId(options.scanId);
      setScreen(next);
    },
  };

  // The map fills the whole panel; the other screens are a narrow column.
  if (screen === 'map') return <MapScreen nav={nav} initialRouteId={props.initialRouteId} />;

  return (
    <main className="app">
      {screen === 'welcome' && <Welcome nav={nav} />}
      {screen === 'setup' && <Setup nav={nav} />}
      {screen === 'preflight' && <Preflight nav={nav} onStarted={(id) => nav.go('progress', { scanId: id })} />}
      {screen === 'progress' && <Progress nav={nav} scanId={scanId} />}
    </main>
  );
}
