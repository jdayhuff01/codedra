// Build step 7 (spec §4e): frontend screens and components linked to backend routes.
// Each frontend fixture is copied next to a backend fixture, as in a real repo with both.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { detectFrontendApps } from '../src/host/frontend/apps';
import { matchRoute, normalisePath } from '../src/host/frontend/http';
import type { FrontendCall } from '../src/host/frontend/linker';
import { buildHandoff } from '../src/host/handoff';
import { indexWorkspace } from '../src/host/indexer/fileIndexer';
import { LlmClient, type Transport } from '../src/host/llm/client';
import { describeFrontend } from '../src/host/llm/frontendDescriber';
import { buildParserMap, type ParserMap } from '../src/host/scan/parserMap';
import { LlmStore } from '../src/host/store/llmStore';
import { MapReader } from '../src/host/store/mapReader';
import { MIGRATIONS } from '../src/host/store/migrations';
import { Store, type ProjectRow } from '../src/host/store/store';
import { FIXTURES, loadParsers, scanInto } from './helpers';

const dirs: string[] = [];
function workspace(backend: string, frontend: string, backendDir: string, frontendDir: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'codedra-frontend-'));
  dirs.push(dir);
  const root = path.join(dir, 'repo');
  cpSync(path.join(FIXTURES, backend), path.join(root, backendDir), { recursive: true });
  cpSync(path.join(FIXTURES, frontend), path.join(root, frontendDir), { recursive: true });
  return root;
}

async function mapOf(root: string, frameworks: string[]): Promise<ParserMap> {
  const index = await indexWorkspace({ root });
  return buildParserMap({
    root,
    files: index.files.filter((f) => f.status === 'pending').map((f) => f.path),
    parsers: await loadParsers(),
    frameworks,
    frontendApps: await detectFrontendApps(root, index.manifests),
  });
}

/** `Home: on open → GET /api/items via itemsApi.list → request` */
function describeCalls(map: ParserMap): string[] {
  const name = (key: string | null) => (key ? map.graph.nodes.get(key)?.name ?? key : '');
  const short = (key: string) => (key.startsWith('app:') ? 'App-wide' : key.slice(key.indexOf('#') + 1));
  return map.frontend.calls
    .map((c: FrontendCall) => {
      const target = c.route ? name(c.route) : c.external ? name(c.external) : c.match === 'none' ? `NONE ${c.method} ${c.pattern}` : `UNRESOLVED ${c.method}`;
      const trigger = c.trigger.kind === 'open' ? 'on open' : `"${c.trigger.label}"`;
      return `${name(c.from)}: ${trigger} → ${target}${c.via.length ? ` via ${c.via.map(short).join(' → ')}` : ''}`;
    })
    .sort();
}

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('React Native app with a FastAPI backend', () => {
  let map: ParserMap;
  let root: string;
  beforeAll(async () => {
    root = workspace('fastapi-app', 'react-native-app', 'backend', 'mobile');
    map = await mapOf(root, ['fastapi']);
  });

  it('finds the app and its navigation', () => {
    expect(map.frontend.apps).toEqual([{ folder: 'mobile', platform: 'react-native', navigation: 'react-navigation' }]);
  });

  it('makes one box per screen from the navigation; a tab bar is a navigator, not a screen', () => {
    const screens = [...map.graph.nodes.values()].filter((n) => n.kind === 'screen');
    expect(screens.map((s) => [s.name, s.screenNames]).sort()).toEqual([
      ['Home', ['Home']],
      ['Item detail', ['ItemDetail']],
      ['Login', ['Login']],
    ]);
    const app = map.graph.nodes.get('app:mobile')!;
    expect(app.kind).toBe('app');
    expect(app.signature).toBe('App, AuthProvider, RootNavigator, Tabs');
  });

  it('links every backend call to its route, with what triggers it and the helpers it goes through', () => {
    expect(describeCalls(map)).toEqual([
      'App-wide: on open → GET /users/me via usersApi.me → request',
      'Home: "New item" → GET /api/items via itemsApi.list → request',
      'Home: "New item" → POST /api/items via itemsApi.create → request',
      'Home: "Pull to refresh" → GET /api/items via itemsApi.list → request',
      'Home: on open → GET /api/items via itemsApi.list → request',
      'Item card: "Favourite" → NONE POST /api/items/{}/favourite via itemsApi.favourite → request',
      'Item detail: on open → GET /api/items/{item_id} via itemsApi.get → request',
      'Item detail: on open → UNRESOLVED GET via request',
      // Through the context: the screen's action, with App-wide in between.
      'Login: "Sign in" → GET /users/me via App-wide → usersApi.me → request',
    ]);
  });

  it('folds handlers into their screen, keeps components as boxes, and links screens', () => {
    const keys = [...map.graph.nodes.keys()];
    expect(keys.some((k) => k.endsWith('#HomeScreen.addItem') || k.endsWith('#HomeScreen.load'))).toBe(false);
    const edges = (kind: string) => map.graph.edges.filter((e) => e.kind === kind).map((e) => `${map.graph.nodes.get(e.from)?.name} > ${map.graph.nodes.get(e.to)?.name}`).sort();
    expect(edges('renders')).toEqual(['Home > Item card', 'Item detail > Item card']);
    expect(edges('navigates')).toEqual(['Home > Item detail']);
    expect(edges('http')).toContain('itemsApi.list > GET /api/items');
  });

  it('leaves URLs it cannot follow for gap fill, and marks unused code', () => {
    expect(map.graph.unresolved.map((u) => [u.reason, u.callText])).toEqual([['dynamic_url', "request(endpointFor('stats'))"]]);
    const unused = [...map.graph.nodes.values()].filter((n) => n.frontendReachable === false).map((n) => n.name).sort();
    expect(unused).toEqual(['Old banner', 'legacyList']);
  });

  it("skips config files and resolves the app's own path alias", () => {
    expect(map.parsed.some((f) => f.path.endsWith('babel.config.js'))).toBe(false);
    // HomeScreen imports '@/api/items'.
    expect(map.frontend.calls.some((c) => c.from.endsWith('#HomeScreen') && c.route)).toBe(true);
  });

  it('keeps navigation loops out of cycle detection', () => {
    expect([...map.analysis.sccOf.keys()].some((k) => k.includes('mobile/'))).toBe(false);
  });
});

describe('React web app with an Express backend', () => {
  let map: ParserMap;
  beforeAll(async () => {
    map = await mapOf(workspace('express-app', 'react-web', 'server', 'web'), ['express']);
  });

  it('reads React Router routes, joining nested paths; a component that is only routes is not a screen', () => {
    const screens = [...map.graph.nodes.values()].filter((n) => n.kind === 'screen').map((s) => [s.name, s.screenNames]).sort();
    expect(screens).toEqual([
      ['Account', ['/account']],
      ['Checkout', ['/checkout']],
      ['Order', ['/orders/:id']],
    ]);
  });

  it('follows an axios instance and matches Express path parameters', () => {
    expect(describeCalls(map)).toEqual([
      'Account: on open → GET /api/users/me via me',
      'Checkout: "Place order" → POST /api/orders via ordersApi.create',
      'Order: "Cancel order" → POST /api/orders/:id/cancel via ordersApi.cancel',
      'Order: on open → GET /api/orders/:id via ordersApi.get',
    ]);
  });

  it('links screens through <Link> and navigate()', () => {
    const nav = map.graph.edges.filter((e) => e.kind === 'navigates').map((e) => `${map.graph.nodes.get(e.from)?.name} > ${map.graph.nodes.get(e.to)?.name} "${e.trigger?.label}"`).sort();
    expect(nav).toEqual(['Checkout > Order "Place order"', 'Order > Checkout "Order again"']);
  });
});

describe('matching a call to a route', () => {
  const routes = [
    { key: 'a', method: 'GET', path: '/albums/{album_id}' },
    { key: 'b', method: 'GET', path: '/albums/new-releases' },
    { key: 'c', method: 'POST', path: '/orders/:id/cancel' },
  ];
  it('prefers the route with the most fixed text', () => {
    expect(matchRoute(routes, 'GET', '/albums/new-releases')?.key).toBe('b');
    expect(matchRoute(routes, 'GET', '/albums/{}')?.key).toBe('a');
  });
  it('lines up text glued to a dynamic piece, and allows a proxy prefix', () => {
    expect(matchRoute(routes, 'GET', '/albums/new-releases{}')?.key).toBe('b');
    expect(matchRoute(routes, 'POST', '/api/orders/{}/cancel')?.key).toBe('c');
    expect(matchRoute(routes, 'GET', '/orders/{}/cancel')).toBeNull();
  });
  it('normalises paths', () => {
    expect(normalisePath('api//orders/')).toBe('/api/orders');
  });
});

describe('stored, read back and described', () => {
  let dir: string;
  let root: string;
  let store: Store;
  let project: ProjectRow;
  let reader: MapReader;
  const id = (name: string, kind?: string) =>
    String((store.sql.get(`SELECT id FROM nodes WHERE name = ?${kind ? ' AND kind = ?' : ''}`, kind ? [name, kind] : [name]) as { id: string }).id);

  beforeAll(async () => {
    root = workspace('fastapi-app', 'react-native-app', 'backend', 'mobile');
    dir = path.dirname(root);
    store = new Store(path.join(dir, 'codedra.db'));
    project = store.getOrCreateProject(root, 'repo');
    await scanInto(store, project.id, root, ['fastapi']);
    reader = new MapReader(store.sql);
  });
  afterAll(() => store.close());

  it('keeps frontend boxes out of the backend views', () => {
    const all = reader.graph(project.id, null);
    expect(all.nodes.some((n) => ['screen', 'component', 'app', 'ui_helper'].includes(n.kind))).toBe(false);
    expect(all.edges.some((e) => e.kind === 'http' || e.kind === 'renders')).toBe(false);
  });

  it('draws the Screens view with one arrow per call, and a marker for calls no route matches', () => {
    const g = reader.graph(project.id, null, null, { view: 'screens' });
    expect(g.screenView).toBe('screens');
    expect(g.nodes.find((n) => n.kind === 'missing')?.name).toBe('No matching route');
    const labels = g.edges.filter((e) => e.kind === 'http').map((e) => `${g.nodes.find((n) => n.id === e.from)?.name} > ${g.nodes.find((n) => n.id === e.to)?.name} ${e.label ?? '(on open)'}`);
    expect(labels).toContain('Home > GET /api/items Pull to refresh');
    expect(labels).toContain('Item card > No matching route Favourite');
    const route = g.nodes.find((n) => n.name === 'GET /health');
    expect(route).toBeUndefined(); // only the routes the app calls
  });

  it("shows a screen end to end: its components' calls and the backend behind each route", () => {
    const g = reader.graph(project.id, null, null, { screenId: id('Home', 'screen') });
    const names = g.nodes.map((n) => n.name);
    expect(names).toEqual(expect.arrayContaining(['Home', 'Item card', 'GET /api/items', 'POST /api/items']));
    expect(g.nodes.some((n) => n.kind === 'function')).toBe(true); // the route handlers' flows
  });

  it('gives the Inspector a screen\'s calls by trigger, including its components\', and each route\'s users', () => {
    const home = reader.node(id('Home', 'screen'))!;
    const calls = home.frontend!.calls.map((c) => `${c.label}: ${c.routeName ?? `${c.method} ${c.path}`}${c.componentName ? ` (in ${c.componentName})` : ''}`);
    expect(calls).toContain('Favourite: POST /api/items/{}/favourite (in Item card)');
    expect(home.frontend!.shows.map((s) => s.name)).toEqual(['Item card']);
    expect(home.frontend!.opens.map((s) => s.name)).toEqual(['Item detail']);
    const route = reader.node(id('GET /api/items'))!;
    expect(route.usedBy.map((u) => `${u.fromName} ${u.label}`).sort()).toEqual(['Home New item', 'Home On open', 'Home Pull to refresh']);
    const card = reader.node(id('Item card', 'component'))!;
    expect(card.node.usedOnScreens).toBe(2);
    expect(reader.node(id('GET /health'))!.node.notCalledByApp).toBe(true);
  });

  it('puts the screens beside the backend groups, with how many calls each makes into each group', () => {
    const ts = new Date().toISOString();
    for (const [gid, name] of [['g-items', 'Items'], ['g-users', 'Users']]) {
      store.sql.run(`INSERT INTO feature_groups (id, project_id, name, kind, created_at, updated_at) VALUES (?, ?, ?, 'feature', ?, ?)`, [gid, project.id, name, ts, ts]);
    }
    store.sql.run("UPDATE nodes SET feature_group_id = 'g-items' WHERE kind = 'route' AND route_path LIKE '/api/items%'");
    store.sql.run("UPDATE nodes SET feature_group_id = 'g-users' WHERE kind = 'route' AND route_path = '/users/me'");
    const g = reader.groups(project.id);
    expect(g.screens.map((s) => `${s.kind} ${s.name} ${s.calls}`)).toEqual([
      'screen Home 5', // its 4 calls, and Item card's (which reaches no route)
      'screen Item detail 3', // its 2 (one URL not worked out) and Item card's
      'screen Login 1',
      'app App-wide 1',
    ]);
    const name = (id: string) => g.screens.find((s) => s.id === id)?.name ?? g.groups.find((x) => x.id === id)?.name;
    expect(g.screenLinks.map((l) => `${name(l.from)} > ${name(l.to)} ${l.calls}`).sort()).toEqual([
      'App-wide > Users 1',
      'Home > Items 4',
      'Item detail > Items 1',
      'Login > Users 1',
    ]);
    store.sql.run('UPDATE nodes SET feature_group_id = NULL');
    store.sql.run('DELETE FROM feature_groups');
  });

  it('lists screens and the three findings in the overview', () => {
    const o = store.getOverview(project.id);
    expect(o.screens.map((s) => s.name)).toEqual(['Home', 'Item detail', 'Login']);
    expect(o.findings).toMatchObject({ noMatchingRoute: 1, notCalledByApp: 2, unusedFiles: ['mobile/src/components/OldBanner.tsx', 'mobile/src/legacy/oldApi.ts'] });
  });

  it('never counts plumbing or unused components as out of date', () => {
    const outdated = reader.staleCount(project.id);
    // Schema tables and databases read from ORM models get descriptions too; plain database clients don't.
    const boxes = store.sql.get(
      "SELECT COUNT(*) AS n FROM nodes WHERE (kind NOT IN ('db', 'external', 'ui_helper') AND name != 'Old banner') OR id IN (SELECT node_id FROM db_tables) OR id IN (SELECT node_id FROM db_databases)",
    ) as { n: number };
    expect(outdated).toBe(Number(boxes.n));
  });

  it('describes components before the screens that show them, and names their actions', async () => {
    const llmStore = new LlmStore(store.sql);
    const order: string[] = [];
    const transport: Transport = async (params) => {
      const text = typeof params.messages[0].content === 'string' ? params.messages[0].content : '';
      const title = /^# (.+?) \(/.exec(text)?.[1] ?? '?';
      order.push(title);
      const keys = [...text.matchAll(/Action key "([^"]+)"/g)].map((m) => m[1]);
      return {
        id: 'msg',
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-5-5',
        content: [{ type: 'text', text: JSON.stringify({ description: `${title} shows things.`, props: [{ name: 'item', meaning: 'the item' }], actions: keys.map((key) => ({ key, label: `Do ${key}` })) }) }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      } as unknown as BetaMessage;
    };
    const result = await describeFrontend({
      llm: new LlmClient(transport, () => undefined),
      store: llmStore,
      projectId: project.id,
      root,
      model: 'claude-haiku-5-5',
      brief: 'A list of items.',
      scope: 'everything',
    });
    // Home, Item detail, Login, Item card and App-wide; not the unused Old banner, never a helper.
    expect(result).toEqual({ described: 5, failed: 0 });
    expect(order.indexOf('Item card')).toBeLessThan(order.indexOf('Home'));
    expect(order).not.toContain('Old banner');
    const labels = (store.sql.all("SELECT action_label_llm FROM frontend_calls WHERE trigger_key = 'handleFavourite'") as { action_label_llm: string }[]).map((r) => r.action_label_llm);
    expect(labels).toEqual(['Do handleFavourite']);
    expect(reader.node(id('Item card', 'component'))!.node.inputsDesc).toEqual([{ name: 'item', meaning: 'the item' }]);
  });

  it("keeps the LLM's action names across a rescan", async () => {
    await scanInto(store, project.id, root, ['fastapi']);
    const row = store.sql.get("SELECT action_label_llm FROM frontend_calls WHERE trigger_key = 'handleFavourite'") as { action_label_llm: string };
    expect(row.action_label_llm).toBe('Do handleFavourite');
    const card = reader.node(id('Item card', 'component'))!;
    expect(card.frontend!.calls[0].label).toBe('Do handleFavourite');
  });

  it('hands off a screen with its code, its components, its helpers and the backend behind it', async () => {
    const pkg = await buildHandoff(reader, root, id('Home', 'screen'), 'Show an empty state');
    const md = pkg.markdown;
    expect(md).toContain('The screen **Home** (registered as `Home`)');
    expect(md).toContain('## Backend calls it makes');
    expect(md).toMatch(/- \*\*On open\*\*\n {2}- GET \/api\/items via `itemsApi\.list` → `request`/);
    expect(md).toContain('### Item card (component it shows)');
    expect(md).toContain('### request (helper the calls go through)');
    expect(md).toContain('## The backend behind it');
    expect(md).toContain('### GET /api/items');
  });
});

describe('one package.json for server code and a React UI (a VS Code extension with a React panel)', () => {
  it('keeps the server side on the backend map, and only what the UI uses as frontend', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'codedra-mixed-'));
    dirs.push(dir);
    const put = (rel: string, text: string) => {
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      writeFileSync(path.join(dir, rel), text);
    };
    put('package.json', JSON.stringify({ name: 'ext', dependencies: { react: '18.0.0', 'react-dom': '18.0.0' } }));
    put('src/extension.ts', "import * as vscode from 'vscode';\nimport { scan } from './host/scan';\nexport function activate() { scan(); }\n");
    put('src/host/scan.ts', "import { promises as fs } from 'node:fs';\nimport { sortBy } from './sort';\nexport async function scan() { return sortBy(await fs.readdir('.')); }\n");
    put('src/host/sort.ts', 'export function sortBy(xs: string[]) { return [...xs].sort(); }\n'); // Pure, but only server code uses it.
    put('src/shared/format.ts', 'export function formatCount(n: number) { return String(n); }\n');
    put('src/host/report.ts', "import * as path from 'path';\nimport { formatCount } from '../shared/format';\nexport function report() { return path.join(formatCount(1)); }\n");
    put('webview/App.tsx', "import { formatCount } from '../src/shared/format';\nexport function App() { return <div>{formatCount(2)}</div>; }\n");
    put('webview/unused.ts', 'export function leftOver() { return 1; }\n'); // Nothing imports it: unused frontend code.
    const map = await mapOf(dir, []);
    const kindOf = (name: string) => [...map.graph.nodes.values()].find((n) => n.name === name)?.kind;
    expect(kindOf('activate')).toBe('function');
    expect(kindOf('scan')).toBe('function');
    expect(kindOf('sortBy')).toBe('function');
    expect(kindOf('report')).toBe('function');
    // Used by the UI as well as the server: the UI's.
    expect(kindOf('formatCount')).toBe('ui_helper');
    expect(kindOf('leftOver')).toBe('ui_helper');
  });
});

describe('migrations v4 and v5', () => {
  it('keeps every node and edge when the tables are rebuilt, and un-stales descriptions a brief edit marked', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'codedra-migrate-'));
    dirs.push(dir);
    const file = path.join(dir, 'old.db');
    const old = new Store(file, MIGRATIONS.filter((m) => m.version <= 3));
    const p = old.getOrCreateProject('/x', 'x');
    const ts = new Date().toISOString();
    old.sql.run(`INSERT INTO nodes (id, symbol_key, project_id, kind, layer, name, source, created_at, updated_at) VALUES ('a', 'f#a', ?, 'function', 2, 'a', 'parser', ?, ?)`, [p.id, ts, ts]);
    old.sql.run(`INSERT INTO nodes (id, symbol_key, project_id, kind, layer, name, source, description, created_at, updated_at) VALUES ('b', 'f#b', ?, 'function', 2, 'b', 'parser', 'kept', ?, ?)`, [p.id, ts, ts]);
    old.sql.run(`INSERT INTO edges (id, edge_key, project_id, from_node_id, to_node_id, kind, source, created_at, updated_at) VALUES ('e', 'a→b#1', ?, 'a', 'b', 'call', 'parser', ?, ?)`, [p.id, ts, ts]);
    old.sql.run(
      `INSERT INTO nodes (id, symbol_key, project_id, kind, layer, name, source, description, description_status, stale_reason, created_at, updated_at) VALUES ('c', 'f#c', ?, 'function', 2, 'c', 'parser', 'old brief', 'stale', 'brief_changed', ?, ?)`,
      [p.id, ts, ts],
    );
    old.close();
    const migrated = new Store(file);
    expect(migrated.schemaVersion()).toBe(MIGRATIONS[MIGRATIONS.length - 1].version);
    expect(migrated.sql.get("SELECT description FROM nodes WHERE id = 'b'")).toEqual({ description: 'kept' });
    expect(migrated.sql.get("SELECT description_status, stale_reason FROM nodes WHERE id = 'c'")).toEqual({ description_status: 'done', stale_reason: null });
    expect(migrated.sql.get("SELECT from_node_id, to_node_id FROM edges WHERE id = 'e'")).toEqual({ from_node_id: 'a', to_node_id: 'b' });
    // The new kinds are allowed, and deleting a node still cascades to its edges.
    migrated.sql.run(`INSERT INTO nodes (id, symbol_key, project_id, kind, layer, name, source, created_at, updated_at) VALUES ('s', 'f#S', ?, 'screen', 0, 'S', 'parser', ?, ?)`, [p.id, ts, ts]);
    migrated.sql.run("DELETE FROM nodes WHERE id = 'a'");
    expect(migrated.sql.get("SELECT COUNT(*) AS n FROM edges WHERE id = 'e'")).toEqual({ n: 0 });
    migrated.close();
  });
});
