// Checks the parser map of fixtures/express-app against fixtures/express-app/expected.json.
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { indexWorkspace } from '../src/host/indexer/fileIndexer';
import { buildParserMap, type ParserMap } from '../src/host/scan/parserMap';
import { FIXTURES, loadParsers } from './helpers';

const root = path.join(FIXTURES, 'express-app');
const expected = JSON.parse(readFileSync(path.join(root, 'expected.json'), 'utf8')) as {
  routes: { method: string; path: string; resolved: boolean; chain: string[] }[];
  calls: [string, string][];
  fireAndForget: [string, string][];
  sccs: string[][];
  unresolved: { file: string; reason: string; text: string }[];
};

let map: ParserMap;

beforeAll(async () => {
  const index = await indexWorkspace({ root });
  map = await buildParserMap({
    root,
    files: index.files.filter((f) => f.status === 'pending').map((f) => f.path),
    parsers: await loadParsers(),
    frameworks: ['express'],
  });
});

describe('express fixture', () => {
  it('parses every file', () => {
    expect(map.parseErrors).toEqual([]);
  });

  it('finds every route with its full path and middleware chain', () => {
    const routes = [...map.graph.nodes.values()]
      .filter((n) => n.kind === 'route')
      .map((n) => {
        const chain = map.graph.edges
          .filter((e) => e.from === n.symbolKey)
          .sort((a, b) => a.seq - b.seq)
          .map((e) => e.to);
        return { method: n.httpMethod, path: n.routePath, resolved: n.routePathResolved, chain };
      });
    expect(sortBy(routes, (r) => `${r.method} ${r.path}`)).toEqual(sortBy(expected.routes, (r) => `${r.method} ${r.path}`));
  });

  it('links every call to the right function, database or service', () => {
    const calls = unique(map.graph.edges.filter((e) => e.kind === 'call').map((e) => `${e.from} -> ${e.to}`));
    expect(calls).toEqual(unique(expected.calls.map(([a, b]) => `${a} -> ${b}`)));
  });

  it('marks fire-and-forget calls', () => {
    const floating = unique(map.graph.edges.filter((e) => e.fireAndForget).map((e) => `${e.from} -> ${e.to}`));
    expect(floating).toEqual(unique(expected.fireAndForget.map(([a, b]) => `${a} -> ${b}`)));
  });

  it('finds the strongly connected components', () => {
    const sccs = [...map.analysis.components.values()].map((m) => [...m].sort()).sort();
    expect(sccs).toEqual(expected.sccs.map((m) => [...m].sort()).sort());
  });

  it('marks exactly one back edge per cycle', () => {
    const back = map.graph.edges.filter((e) => e.isBackEdge).map((e) => `${e.from} -> ${e.to}`).sort();
    expect(back).toEqual([
      'src/lib/categoryTree.ts#countDescendants -> src/lib/categoryTree.ts#countDescendants',
      'src/lib/categoryTree.ts#visitChildren -> src/lib/categoryTree.ts#walkCategory',
    ]);
  });

  it('reports the dynamic route prefix and nothing else as unresolved', () => {
    const unresolved = map.graph.unresolved.map((u) => ({ reason: u.reason, text: u.callText }));
    expect(unique(unresolved.map((u) => JSON.stringify(u)))).toEqual(
      unique(expected.unresolved.map((u) => JSON.stringify({ reason: u.reason, text: u.text }))),
    );
  });

  it('builds a flow per route that ends at the database and services', () => {
    const create = map.flows.get('route:POST /api/orders')!;
    expect(create.map((s) => `${'  '.repeat(s.depth)}${short(s.edge.to)}`)).toEqual([
      'requestLogger',
      'requireAuth',
      '  verifyToken',
      'validateOrder',
      'route(POST /).handler[2]',
      '  OrderService.createOrder',
      '    OrderService.calculateTotals',
      '    PaymentService.charge',
      '      ext:stripe',
      '    OrderRepository.save',
      '      db:prisma.order',
      '    ext:bull',
    ]);
  });

  it('keeps no empty top-level or callback nodes', () => {
    const keys = [...map.graph.nodes.keys()];
    expect(keys).toContain('src/server.ts#<module>');
    expect(keys).not.toContain('src/app.ts#<module>');
    expect(keys.filter((k) => k.includes('app.listen'))).toEqual([]);
  });
});

function short(key: string): string {
  return key.includes('#') ? key.slice(key.indexOf('#') + 1) : key;
}

function unique(items: string[]): string[] {
  return [...new Set(items)].sort();
}

function sortBy<T>(items: T[], key: (t: T) => string): T[] {
  return [...items].sort((a, b) => key(a).localeCompare(key(b)));
}
