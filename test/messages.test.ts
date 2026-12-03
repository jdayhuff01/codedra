// Message entry points (Message Entry Points plan): a VS Code extension's panel messages, their
// handlers and the extension's commands, plus the look-alikes that must not be picked up.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { detectFrontendApps } from '../src/host/frontend/apps';
import { indexWorkspace } from '../src/host/indexer/fileIndexer';
import { parseExtensionManifest } from '../src/host/messages/entryPoints';
import { buildParserMap, type ParserMap } from '../src/host/scan/parserMap';
import { MapReader } from '../src/host/store/mapReader';
import { Store } from '../src/host/store/store';
import { FIXTURES, loadParsers, scanInto } from './helpers';

const root = path.join(FIXTURES, 'vscode-extension');
let map: ParserMap;

beforeAll(async () => {
  const index = await indexWorkspace({ root });
  map = await buildParserMap({
    root,
    files: index.files.filter((f) => f.status === 'pending').map((f) => f.path),
    parsers: await loadParsers(),
    frameworks: [],
    frontendApps: await detectFrontendApps(root, index.manifests),
  });
});

const nodes = () => [...map.graph.nodes.values()];
const entry = (method: string) =>
  nodes()
    .filter((n) => n.kind === 'route' && n.httpMethod === method)
    .map((n) => n.routePath)
    .sort();

describe('message handlers', () => {
  it('finds each handler by the names the panel sends: a handler table and a switch', () => {
    // items.export and legacy.count are never sent, but sit in a table or switch that is.
    expect(entry('MSG')).toEqual(['items.export', 'items.list', 'items.save', 'legacy.count', 'legacy.ping']);
  });

  it('links each handler to the code that answers it, so it has a flow', () => {
    const steps = (name: string) => (map.flows.get(`route:MSG ${name}`) ?? []).map((s) => map.graph.nodes.get(s.edge.to)?.name);
    expect(steps('items.save')).toEqual(["handlers.'items.save'", 'saveItem', 'listItems']);
    // A switch case runs what it calls.
    expect(steps('legacy.ping')).toEqual(['ping']);
  });

  it('matches screens to handlers by name, and catches a name nothing handles', () => {
    const calls = map.frontend.calls.map((c) => `${map.graph.nodes.get(c.from)?.name}: ${c.trigger.kind === 'open' ? 'on open' : c.trigger.label} → ${c.method} ${c.pattern} (${c.match})`).sort();
    expect(calls).toEqual([
      'Items: Add item → MSG items.save (exact)',
      'Items: Broken → MSG items.typo (none)',
      'Items: on open → MSG items.list (exact)',
      'Side panel: Ping → MSG legacy.ping (exact)',
    ]);
    const save = map.frontend.calls.find((c) => c.pattern === 'items.save')!;
    expect(save.via).toEqual(['webview/rpc.ts#request']);
  });

  it('ignores look-alikes: a reducer, a translation key, the parent frame, events and VS Code’s own commands', () => {
    const names = nodes().filter((n) => n.kind === 'route').map((n) => n.routePath);
    expect(names).not.toContain('items.title');
    expect(names).not.toContain('items.loaded'); // the reducer's other case
    expect(names).not.toContain('change');
    expect(names).not.toContain('exit');
    expect(names).not.toContain('workbench.action.reloadWindow');
    // The reducer's `case 'items.save'` is panel state, not a second handler.
    expect(map.graph.nodes.get('route:MSG items.save')?.signature).not.toContain('handled in');
    // Only the four real sends, not window.parent.postMessage or the extension's own postMessage.
    expect(map.frontend.calls).toHaveLength(4);
  });

  it('lists what each screen listens for', () => {
    expect(map.frontend.listens.map((l) => `${map.graph.nodes.get(l.from)?.name}: ${l.name}`)).toEqual(['Items: items.changed']);
  });

  it('makes a separate panel’s root a screen, and keeps the main root App-wide', () => {
    expect(nodes().filter((n) => n.kind === 'screen').map((n) => n.name).sort()).toEqual(['Items', 'Side panel']);
    expect(nodes().some((n) => n.kind === 'app')).toBe(true);
  });
});

describe('commands', () => {
  it('turns registered commands into entry points with their palette titles', () => {
    expect(entry('CMD')).toEqual(['demo.refresh', 'demo.reveal']);
    const refresh = map.graph.nodes.get('route:CMD demo.refresh')!;
    expect(refresh.name).toBe('Demo: Refresh Items');
    expect(map.graph.nodes.get('route:CMD demo.reveal')!.signature).toContain('hidden from the command palette');
    expect((map.flows.get('route:CMD demo.refresh') ?? []).map((s) => map.graph.nodes.get(s.edge.to)?.name)).toContain('refresh');
  });

  it('reads titles from package.json only for VS Code extensions', () => {
    expect(parseExtensionManifest(JSON.stringify({ name: 'web', dependencies: { react: '18' } }))).toBeNull();
    expect(
      parseExtensionManifest(JSON.stringify({ engines: { vscode: '^1.90.0' }, contributes: { commands: [{ command: 'a.b', title: 'Go' }] } })),
    ).toEqual({ commands: [{ id: 'a.b', title: 'Go', palette: true }] });
  });
});

describe('stored and read back', () => {
  let dir: string;
  let store: Store;
  let reader: MapReader;
  let projectId: string;
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'flowmap-messages-'));
    store = new Store(path.join(dir, 'db.sqlite'));
    projectId = store.getOrCreateProject(root, 'demo').id;
    await scanInto(store, projectId, root, []);
    reader = new MapReader(store.sql);
  });
  afterAll(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const idOf = (name: string) => reader.graph(projectId, null).nodes.find((n) => n.name === name)!.id;

  it('shows which screens send a message, and tags handlers nothing sends but not commands', () => {
    const save = reader.node(idOf('MSG items.save'))!;
    expect(save.usedBy.map((u) => u.fromName)).toEqual(['Items']);
    const all = reader.graph(projectId, null).nodes;
    expect(all.find((n) => n.name === 'MSG items.export')?.notCalledByApp).toBe(true);
    expect(all.find((n) => n.name === 'Demo: Refresh Items')?.notCalledByApp).toBe(false);
    expect(store.getOverview(projectId).findings?.notCalledByApp).toBe(2); // items.export, legacy.count
  });

  it('gives a screen its "Listens for" list', () => {
    const screen = reader.graph(projectId, null, null, { view: 'screens' }).nodes.find((n) => n.name === 'Items')!;
    expect(reader.node(screen.id)!.frontend!.listens.map((l) => l.name)).toEqual(['items.changed']);
  });
});
