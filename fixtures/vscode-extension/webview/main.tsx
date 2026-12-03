import { createRoot } from 'react-dom/client';
import { App } from './App';
import { SidePanel } from './SidePanel';

const root = document.getElementById('root')!;
// The main panel and the sidebar view load the same script.
if (root.dataset.view === 'side') createRoot(root).render(<SidePanel />);
else createRoot(root).render(<App />);
