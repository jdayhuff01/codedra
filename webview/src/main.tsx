import { createRoot } from 'react-dom/client';
import type { Screen } from '../../src/shared/protocol';
import { Agent } from './agent/Agent';
import { App } from './App';
import { Inspector } from './inspector/Inspector';
import './styles.css';

// One bundle for every webview: the main panel, and the Inspector and Agent sidebar views.
const root = document.getElementById('root')!;
const { view, screen, scanId, routeId } = root.dataset;

if (view === 'inspector' || view === 'agent') {
  document.body.classList.add('in-sidebar');
  createRoot(root).render(view === 'agent' ? <Agent /> : <Inspector />);
} else {
  createRoot(root).render(
    <App initialScreen={(screen as Screen | undefined) ?? 'welcome'} initialScanId={scanId ?? null} initialRouteId={routeId ?? null} />,
  );
}
