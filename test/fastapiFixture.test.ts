// Checks the parser map of fixtures/fastapi-app: include_router prefixes, router-level and
// type-alias dependencies, Depends chains, BackgroundTasks, SQLAlchemy models and httpx.
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { indexWorkspace } from '../src/host/indexer/fileIndexer';
import { buildParserMap, type ParserMap } from '../src/host/scan/parserMap';
import { FIXTURES, loadParsers } from './helpers';

const root = path.join(FIXTURES, 'fastapi-app');
let map: ParserMap;

beforeAll(async () => {
  const index = await indexWorkspace({ root });
  map = await buildParserMap({
    root,
    files: index.files.filter((f) => f.status === 'pending').map((f) => f.path),
    parsers: await loadParsers(),
    frameworks: ['fastapi'],
  });
});

const short = (key: string) => (key.includes('#') ? key.slice(key.indexOf('#') + 1) : key);
const flow = (route: string) =>
  (map.flows.get(route) ?? []).map((s) => `${'  '.repeat(s.depth)}${short(s.edge.to)}${s.edge.fireAndForget ? ' (later)' : ''}`);

describe('fastapi fixture', () => {
  it('parses every file and resolves every call', () => {
    expect(map.parseErrors).toEqual([]);
    expect(map.graph.unresolved).toEqual([]);
  });

  it('builds full paths from include prefixes and router prefixes', () => {
    const routes = [...map.graph.nodes.values()].filter((n) => n.kind === 'route').map((n) => n.name).sort();
    expect(routes).toEqual([
      'GET /api/items',
      'GET /api/items/{item_id}',
      'GET /health',
      'GET /users/me',
      'HEAD /api/items/{item_id}',
      'POST /api/items',
    ]);
  });

  it('chains middleware, router dependencies, alias dependencies and dependencies of dependencies', () => {
    expect(flow('route:POST /api/items')).toEqual([
      'add_timing_header',
      'verify_client',
      'get_current_user',
      '  get_db',
      '  db:sqlalchemy.User',
      'get_db',
      'create_item',
      '  PricingService.price',
      '    RateTable.lookup',
      '  db:sqlalchemy.Item',
      '  notify_new_item (later)',
      '    ext:httpx',
    ]);
    expect(flow('route:GET /users/me')).toEqual([
      'add_timing_header',
      'get_current_user',
      '  get_db',
      '  db:sqlalchemy.User',
      'read_me',
    ]);
  });

  it('gives functions their role on the map', () => {
    const kind = (key: string) => map.graph.nodes.get(key)?.kind;
    expect(kind('app/main.py#add_timing_header')).toBe('middleware');
    expect(kind('app/deps.py#verify_client')).toBe('dependency');
    expect(kind('app/deps.py#get_current_user')).toBe('dependency');
    expect(kind('app/database.py#get_db')).toBe('dependency');
    expect(kind('app/routers/items.py#create_item')).toBe('function');
    expect(kind('app/services/pricing.py#PricingService.price')).toBe('method');
  });

  it('only maps database calls made on a session', () => {
    const dbTargets = [...new Set(map.graph.edges.filter((e) => e.to.startsWith('db:')).map((e) => e.to))].sort();
    expect(dbTargets).toEqual(['db:sqlalchemy.Item', 'db:sqlalchemy.User']);
  });
});
