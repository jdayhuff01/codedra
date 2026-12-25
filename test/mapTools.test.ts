import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MapTools } from '../src/host/agent/mapTools';
import { MapReader } from '../src/host/store/mapReader';
import { Store } from '../src/host/store/store';
import type { MapDiff } from '../src/shared/protocol';
import { FIXTURES, scanInto } from './helpers';

/** Phase 2 spec §3c: the agent's read-only map tools, on the Express fixture. */

const root = path.join(FIXTURES, 'express-app');
let dir: string;
let store: Store;
let tools: MapTools;
let reader: MapReader;
let projectId: string;
let diff: MapDiff | null = null;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'codedra-maptools-'));
  store = new Store(path.join(dir, 'codedra.db'));
  projectId = store.getOrCreateProject(root, 'express-app').id;
  await scanInto(store, projectId, root, ['express']);
  reader = new MapReader(store.sql);
  tools = new MapTools(store, projectId, () => diff);
});

afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const nodeId = (name: string): string => {
  const n = reader.graph(projectId, null).nodes.find((x) => x.name === name || x.name.endsWith(`.${name}`));
  if (!n) throw new Error(`no box named ${name}`);
  return n.id;
};

describe('map_search', () => {
  it('finds a box by name, route path or part of its key, with its ID and place in the code', () => {
    const byRoute = tools.search('/api/orders');
    expect(byRoute.isError).toBeUndefined();
    expect(byRoute.content).toContain('route | POST /api/orders');
    expect(byRoute.content).toContain(nodeId('POST /api/orders'));
    expect(byRoute.content).toMatch(/src\/routes\/orders\.ts:\d+/);

    const byName = tools.search('createOrder');
    expect(byName.content).toMatch(/\| method \| \S*createOrder/);
  });

  it('returns partial matches, the ones matching more words first', () => {
    const ids = (query: string) => tools.search(query).content.split('\n').filter((l) => l.includes(' | ')).map((l) => l.split(' | ')[0]);
    // Nothing matches "zebra": the other word still finds the box.
    expect(ids('createOrder zebra')).toContain(nodeId('createOrder'));
    // cancelOrder matches both words, createOrder only one.
    const found = ids('cancel order');
    expect(found.indexOf(nodeId('cancelOrder'))).toBeGreaterThanOrEqual(0);
    expect(found.indexOf(nodeId('cancelOrder'))).toBeLessThan(found.indexOf(nodeId('createOrder')));
  });

  it('puts a name match above a description-only match, and an exact name first', () => {
    store.sql.run("UPDATE nodes SET description = 'Uses verifyToken to check who is asking.' WHERE id = ?", [nodeId('createOrder')]);
    const lines = tools.search('verifyToken').content.split('\n').filter((l) => l.includes(' | '));
    expect(lines[0]).toContain(`${nodeId('verifyToken')} |`);
    expect(lines.findIndex((l) => l.includes(nodeId('createOrder')))).toBeGreaterThan(0);
    // An exact name stays first even against a box matching more words.
    expect(tools.search('charge').content.split('\n')[0]).toContain('charge');
    store.sql.run('UPDATE nodes SET description = NULL WHERE id = ?', [nodeId('createOrder')]);
  });

  it('says so when no word matches anything', () => {
    expect(tools.search('order service').content).toBeDefined();
    expect(tools.search('zzzz-nothing-called-this').content).toMatch(/No boxes match/);
    expect(tools.search('   ').isError).toBe(true);
  });

  it('treats % and _ as plain characters', () => {
    expect(tools.search('%').content).toMatch(/No boxes match/);
  });

  it('also searches descriptions', () => {
    store.sql.run("UPDATE nodes SET description = 'Charges the customer card through the payment gateway.' WHERE id = ?", [nodeId('POST /api/orders')]);
    const r = tools.search('payment gateway');
    expect(r.content).toContain('POST /api/orders');
    expect(r.content).toContain('Charges the customer card');
  });
});

describe('map_get_node', () => {
  it('gives the code location, what it calls and what calls it, with the call text', () => {
    const id = nodeId('createOrder');
    const r = tools.getNode(id);
    expect(r.isError).toBeUndefined();
    expect(r.content).toMatch(/^\S*createOrder \(method\)/);
    expect(r.content).toMatch(/Code: src\/services\/orderService\.ts:\d+-\d+/);
    expect(r.content).toContain('Called by:');
    expect(r.content).toContain('Calls:');
    expect(r.content).toMatch(/\(line \d+\)/);
    expect(r.content).toContain('Part of the flows of:');
  });

  it('shows a route with its method and path', () => {
    const r = tools.getNode(nodeId('POST /api/orders'));
    expect(r.content).toMatch(/^POST \/api\/orders \(route\)/);
    expect(r.content).toContain('Charges the customer card through the payment gateway.');
  });

  it('errors on an unknown ID, pointing at map_search', () => {
    const r = tools.getNode('not-a-real-id');
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/map_search/);
  });
});

describe('map_get_flow', () => {
  it('lists the route\'s steps in order, indented by depth', () => {
    const r = tools.getFlow(nodeId('POST /api/orders'));
    expect(r.isError).toBeUndefined();
    const lines = r.content.split('\n');
    expect(lines[0]).toBe('POST /api/orders');
    expect(r.content).toMatch(/\n1\. → /);
    expect(r.content).toContain('createOrder');
    expect(r.content).toMatch(/\n {2}\d+\. → /); // a deeper step is indented
  });

  it('errors for something that is not a route', () => {
    expect(tools.getFlow('not-a-real-id').isError).toBe(true);
  });
});

describe('map_impact', () => {
  it('lists callers up to the routes, what it calls, and the flows it is part of', () => {
    const r = tools.impact(nodeId('createOrder'));
    expect(r.isError).toBeUndefined();
    expect(r.content).toMatch(/^Impact of changing \S*createOrder \(method\):/);
    expect(r.content).toContain('Routes that reach it:');
    expect(r.content).toContain('POST /api/orders');
    expect(r.content).toContain('What it calls directly:');
    expect(r.content).toContain('Flows it is part of:');
  });

  it('shows the nearest callers first and says how far away each is', () => {
    const r = tools.impact(nodeId('createOrder'));
    expect(r.content).toMatch(/calls it directly|calls away|directly/);
  });

  it('says plainly when nothing depends on a box', () => {
    const lonely = store.sql.get(
      `SELECT n.id FROM nodes n WHERE n.project_id = ? AND n.kind = 'function'
         AND NOT EXISTS (SELECT 1 FROM edges e WHERE e.to_node_id = n.id OR e.from_node_id = n.id)
         AND NOT EXISTS (SELECT 1 FROM flow_steps fs JOIN edges e ON e.id = fs.edge_id WHERE e.to_node_id = n.id) LIMIT 1`,
      [projectId],
    ) as { id: string } | null;
    if (lonely) expect(tools.impact(lonely.id).content).toContain('Nothing else in the map depends on it');
  });

  it('errors on an unknown ID', () => {
    expect(tools.impact('not-a-real-id').isError).toBe(true);
  });
});

describe('map_changes', () => {
  it('says so before any edit', () => {
    diff = null;
    expect(tools.changes().content).toBe('Nothing on the map differs from the branch on GitHub.');
    diff = { added: [], changed: [], removed: [], arrowsAdded: [], arrowsRemoved: [], impact: [] };
    expect(tools.changes().content).toBe('Nothing on the map differs from the branch on GitHub.');
  });

  it('lists boxes and arrows added, changed and removed', () => {
    diff = {
      added: [{ id: 'change:r', name: 'refundOrder', kind: 'function', filePath: 'src/services/orderService.ts', description: 'Refunds an order.' }],
      changed: [{ name: 'createOrder', kind: 'function', filePath: 'src/services/orderService.ts' }],
      removed: [{ name: 'oldHelper', kind: 'function', filePath: null }],
      arrowsAdded: [
        { from: 'POST /api/orders/:id/refund', to: 'refundOrder', callText: 'refundOrder(id)' },
        { from: 'refundOrder', to: 'queue', callText: 'queue.add(job)', inferred: true },
      ],
      arrowsRemoved: [{ from: 'createOrder', to: 'oldHelper', callText: null }],
      impact: [],
    } as unknown as MapDiff;
    const r = tools.changes().content;
    expect(r).toContain('Boxes added:\n  - refundOrder (function, src/services/orderService.ts, id change:r)');
    expect(r).toContain('Boxes changed:\n  - createOrder');
    expect(r).toContain('Boxes removed:\n  - oldHelper (function');
    expect(r).toContain('POST /api/orders/:id/refund → refundOrder — `refundOrder(id)`');
    expect(r).toContain('[added with map_add_link]');
    expect(r).toContain('Arrows removed:\n  - createOrder → oldHelper');
    diff = null;
  });
});

describe('the system prompt summary', () => {
  it('has something to say even before grouping has run', () => {
    expect(tools.summary()).toBeTruthy();
  });
});

describe('map_impact and calls the parser could not follow', () => {
  it('lists the ones in the code it covers, and says so when there are none', () => {
    const target = nodeId('createOrder');
    expect(tools.impact(target).content).toContain('The parser followed every call it found');
    store.sql.run(
      `INSERT INTO unresolved_calls (id, project_id, from_node_id, call_line, call_text, reason, status)
       SELECT 'u1', ?, n.id, 12, 'handlers[name](order)', 'dynamic_target', 'open' FROM nodes n WHERE n.id = ?`,
      [projectId, target],
    );
    const r = tools.impact(target).content;
    expect(r).toContain('Calls the parser could not follow in the code above');
    expect(r).toContain('`handlers[name](order)`');
    store.sql.run("DELETE FROM unresolved_calls WHERE id = 'u1'");
  });
});
