import { createRoot } from 'react-dom/client';
import type { Screen } from '../../src/shared/protocol';
import { App } from './App';
import { Inspector } from './inspector/Inspector';
import './styles.css';

// One bundle for both webviews: the main panel and the Inspector sidebar view.
const root = document.getElementById('root')!;
const { view, screen, scanId, routeId } = root.dataset;

if (view === 'inspector') {
  document.body.classList.add('in-sidebar');
  createRoot(root).render(<Inspector />);
} else {
  createRoot(root).render(
    <App initialScreen={(screen as Screen | undefined) ?? 'welcome'} initialScanId={scanId ?? null} initialRouteId={routeId ?? null} />,
  );
}
