// The data behind the map, Inspector and routes list, and the map layout, on the Express fixture.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MapNode } from '../src/shared/protocol';
import { readSnippet } from '../src/host/source';
import { MapReader } from '../src/host/store/mapReader';
import { Store } from '../src/host/store/store';
import { connected, isLit, linkedTo, layout, layoutBoxes, partitions, visibleGraph } from '../webview/src/map/graph';
import { FIXTURES, scanInto } from './helpers';

const root = path.join(FIXTURES, 'express-app');
let dir: string;
let store: Store;
let reader: MapReader;
let projectId: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'flowmap-view-'));
  store = new Store(path.join(dir, 'flowmap.db'));
  projectId = store.getOrCreateProject(root, 'express-app').id;
  await scanInto(store, projectId, root, ['express']);
  reader = new MapReader(store.sql);
});

afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const byName = (nodes: MapNode[], name: string) => nodes.find((n) => n.name === name)!;
const routeId = (name: string) => byName(reader.graph(projectId, null).nodes, name).id;

describe('MapReader', () => {
  it('returns the whole map, or just one route’s flow', () => {
    const all = reader.graph(projectId, null);
    const flow = reader.graph(projectId, routeId('POST /api/orders'));
    expect(flow.nodes.length).toBeLessThan(all.nodes.length);
    expect(flow.nodes.map((n) => n.name).sort()).toEqual(
      [
        'POST /api/orders', 'requestLogger', 'requireAuth', 'verifyToken', 'validateOrder', 'POST / handler',
        'OrderService.createOrder', 'OrderService.calculateTotals', 'PaymentService.charge', 'stripe',
        'OrderRepository.save', 'prisma.order', 'bull',
      ].sort(),
    );
    const legacy = byName(all.nodes, 'GET /{?}/legacy/status');
    expect(legacy).toMatchObject({ routePathResolved: false, unresolvedCount: 1 });
  });

  it('returns a flow’s ordered steps', () => {
    const flow = reader.flow(routeId('GET /api/orders/:id'))!;
    expect(flow.steps.map((s) => `${s.depth}:${s.toName}`)).toEqual([
      '0:requestLogger',
      '0:requireAuth',
      '1:verifyToken',
      '0:getOrderHandler',
      '1:OrderService.getOrder',
      '2:OrderRepository.findById',
      '3:prisma.order',
    ]);
  });

  it('returns a node with its callers, callees, flows and cycle group', () => {
    const all = reader.graph(projectId, null);
    const detail = reader.node(byName(all.nodes, 'walkCategory').id)!;
    expect(detail.callers.map((c) => c.name).sort()).toEqual(['buildTree', 'visitChildren']);
    expect(detail.callees.map((c) => c.name)).toEqual(['visitChildren', 'countDescendants']);
    expect(detail.cycleMembers.map((m) => m.name)).toEqual(['visitChildren']);
    expect(detail.flows.map((f) => f.name)).toEqual(['GET /api/categories/tree']);
    const charge = reader.node(byName(all.nodes, 'PaymentService.charge').id)!;
    expect(charge.node.params).toEqual([
      { name: 'amountCents', type: 'number' },
      { name: 'paymentMethodId', type: 'string' },
    ]);
    expect(charge.callees[0]).toMatchObject({ name: 'stripe', kind: 'external' });
  });

  it('finds the node at an editor position, and searches by name and path', () => {
    const id = reader.nodeAt(projectId, 'src/services/orderService.ts', 25);
    expect(reader.node(id!)!.node.name).toBe('OrderService.createOrder');
    expect(reader.search(projectId, 'charge').map((h) => h.name)).toContain('PaymentService.charge');
    expect(reader.search(projectId, '/api/members').map((h) => h.name)).toEqual(['GET /api/members/me']);
    expect(reader.search(projectId, '%')).toEqual([]);
  });

  it('reads a node’s code fresh from disk', async () => {
    const all = reader.graph(projectId, null);
    const snippet = await readSnippet(root, reader.location(byName(all.nodes, 'verifyToken').id)!);
    expect(snippet).toMatchObject({ filePath: 'src/lib/tokens.ts', upToDate: true });
    expect(snippet!.code).toMatch(/^export function verifyToken/);
    expect(await readSnippet(root, { filePath: '../outside.ts', startLine: 1, endLine: 2, contentHash: null })).toBeNull();
  });
});

describe('map layout', () => {
  it('hides functions no route reaches, unless asked', () => {
    const graph = reader.graph(projectId, null);
    const visible = visibleGraph(graph, false);
    // Only the email worker (started from server.ts, not from a route) is hidden.
    expect(visible.hidden).toBe(4);
    expect(visible.nodes.some((n) => n.name === 'sendEmail')).toBe(false);
    expect(visibleGraph(graph, true).hidden).toBe(0);
  });

  it('keeps every forward arrow pointing right, and places routes first', async () => {
    const graph = reader.graph(projectId, null);
    const part = partitions(graph.nodes, graph.edges);
    for (const e of graph.edges) if (!e.isBackEdge) expect(part.get(e.to)!).toBeGreaterThanOrEqual(part.get(e.from)!);
    const positions = await layout(graph.nodes, graph.edges);
    expect(positions.size).toBe(graph.nodes.length);
    const route = positions.get(byName(graph.nodes, 'POST /api/orders').id)!;
    const service = positions.get(byName(graph.nodes, 'OrderService.createOrder').id)!;
    const db = positions.get(byName(graph.nodes, 'prisma.order').id)!;
    expect(route.x).toBeLessThan(service.x);
    expect(service.x).toBeLessThan(db.x);
  });

  it('highlights everything upstream and downstream of a selection', () => {
    const graph = reader.graph(projectId, null);
    const h = connected(byName(graph.nodes, 'PaymentService.charge').id, graph.edges);
    const names = graph.nodes.filter((n) => h.nodes.has(n.id)).map((n) => n.name);
    expect(names).toEqual(expect.arrayContaining(['stripe', 'OrderService.createOrder', 'POST / handler', 'POST /api/orders']));
    expect(names).not.toContain('OrderRepository.save');
    // Only arrows on a path through the selection light up: requireAuth isn't on one.
    const name = (id: string) => graph.nodes.find((n) => n.id === id)!.name;
    const litEdges = graph.edges.filter((e) => isLit(e, h)).map((e) => `${name(e.from)} -> ${name(e.to)}`);
    expect(litEdges).toContain('POST / handler -> OrderService.createOrder');
    expect(litEdges).toContain('PaymentService.charge -> stripe');
    expect(litEdges).not.toContain('POST /api/orders -> requireAuth');
  });
});

describe('boxes with no arrows', () => {
  it('are set apart above the map, from its left edge, overlapping nothing', async () => {
    const box = (id: string, partition: number) => ({ id, width: 260, height: 96, partition });
    const boxes = [box('feed', 0), box('reviews', 1), box('shared', 1), box('health', 1), box('migrations', 1), box('db', 2)];
    const links = [
      { id: 'a', from: 'feed', to: 'reviews' },
      { id: 'b', from: 'reviews', to: 'shared' },
      { id: 'c', from: 'shared', to: 'db' },
    ];
    const at = await layoutBoxes(boxes, links, { between: 120, within: 40 }, true);
    const main = ['feed', 'reviews', 'shared', 'db'].map((id) => at.get(id)!);
    const top = Math.min(...main.map((p) => p.y));
    const left = Math.min(...main.map((p) => p.x));
    for (const id of ['health', 'migrations']) {
      const p = at.get(id)!;
      expect(p.y + p.height).toBeLessThan(top);
      expect(p.x).toBeGreaterThanOrEqual(left);
    }
    expect(at.get('health')!.x).toBe(left);
    // Side by side, not on top of each other.
    const [h, m] = [at.get('health')!, at.get('migrations')!];
    expect(h.x + h.width <= m.x || m.x + m.width <= h.x || h.y + h.height <= m.y || m.y + m.height <= h.y).toBe(true);
  });
});

describe('Groups view: one box clicked', () => {
  const overview = {
    screenLinks: [
      { from: 'feed', to: 'reviews', calls: 4 },
      { from: 'login', to: 'auth', calls: 3 },
    ],
    links: [
      { from: 'reviews', to: 'shared', calls: 2 },
      { from: 'shared', to: 'reviews', calls: 1 },
      { from: 'auth', to: 'shared', calls: 1 },
      { from: 'billing', to: 'payments', calls: 1 },
    ],
  };
  it('a screen lights the groups it calls, then the groups those call, and nothing else', () => {
    const flow = linkedTo('feed', overview);
    expect([...flow.nodes].sort()).toEqual(['feed', 'reviews', 'shared']);
    expect([...flow.edges].sort()).toEqual(['feed>reviews', 'reviews>shared', 'shared>reviews']);
  });
  it('a group lights what calls it, all the way back to the screens, and what it calls', () => {
    const flow = linkedTo('auth', overview);
    expect([...flow.nodes].sort()).toEqual(['auth', 'login', 'reviews', 'shared']);
    expect([...flow.edges].sort()).toEqual(['auth>shared', 'login>auth', 'reviews>shared', 'shared>reviews']);
  });
  it('a database lights the groups that read or write it and the screens behind them', () => {
    const withDb = { ...overview, databaseLinks: [{ from: 'auth', to: 'db', reads: 2, writes: 1, calls: 3 }, { from: 'billing', to: 'db', reads: 1, writes: 0, calls: 1 }] };
    const flow = linkedTo('db', withDb);
    expect([...flow.nodes].sort()).toEqual(['auth', 'billing', 'db', 'login']);
    expect([...flow.edges].sort()).toEqual(['auth>db', 'billing>db', 'login>auth']);
    // A screen reaches the database through the groups it calls.
    expect(linkedTo('login', withDb).nodes.has('db')).toBe(true);
    expect(linkedTo('feed', withDb).nodes.has('db')).toBe(false);
  });
});
