// Godot games (GDScript): the parser, the resolver and the entry points, on a small game.
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { indexWorkspace } from '../src/host/indexer/fileIndexer';
import { detectFrameworks } from '../src/host/indexer/frameworks';
import { buildParserMap, type ParserMap } from '../src/host/scan/parserMap';
import { FIXTURES, loadParsers } from './helpers';

const root = path.join(FIXTURES, 'godot-game');
let map: ParserMap;
let frameworks: Awaited<ReturnType<typeof detectFrameworks>>;
let files: string[];

beforeAll(async () => {
  const index = await indexWorkspace({ root });
  frameworks = await detectFrameworks(root, index.manifests);
  files = index.files.map((f) => f.path).sort();
  map = await buildParserMap({
    root,
    files: index.files.filter((f) => f.status === 'pending').map((f) => f.path),
    parsers: await loadParsers(),
    frameworks: frameworks.supported,
  });
});

const names = () => [...map.graph.nodes.values()].map((n) => n.name);
/** "from → to" for every call arrow, using box names. */
const calls = () =>
  map.graph.edges
    .filter((e) => e.kind === 'call')
    .map((e) => `${map.graph.nodes.get(e.from)!.name} → ${map.graph.nodes.get(e.to)!.name}`);

describe('Godot detection', () => {
  it('recognises the engine from project.godot, and reads .gd files but not the editor cache', () => {
    expect(frameworks.supported).toContain('godot');
    expect(files).toContain('scripts/game.gd');
    expect(files.some((f) => f.startsWith('.godot/'))).toBe(false);
  });
});

describe('parsing GDScript', () => {
  it('reads every script without errors, with functions as methods of their script', () => {
    expect(map.parseErrors).toEqual([]);
    expect(names()).toEqual(expect.arrayContaining(['Game.setup', 'Game._spawn', 'Hex.center', 'WorldMap.mark', 'main._ready', 'view._process']));
    const setup = [...map.graph.nodes.values()].find((n) => n.name === 'Game.setup')!;
    expect(setup).toMatchObject({ kind: 'method', startLine: 9, signature: 'func setup(size: int) -> void' });
    expect(setup.params).toEqual([{ name: 'size', type: 'int' }]);
  });
});

describe('following calls', () => {
  it('follows a class_name from another script, static or not', () => {
    expect(calls()).toEqual(expect.arrayContaining(['Game._spawn → Hex.center', 'Game.request_move → Hex.distance', 'view._draw_units → Hex.center']));
  });

  it('follows a bare call to the script’s own method, and a call through a typed variable', () => {
    expect(calls()).toEqual(expect.arrayContaining(['Game.setup → Game._spawn', 'Game._process → Game._tick', 'Game.request_move → WorldMap.mark', 'main._ready → Game.setup']));
  });

  it('follows a script imported with preload, and a constructor call result', () => {
    // `game = Game.new()` gives an instance, so `game.setup(8)` reaches Game.setup.
    expect(calls()).toContain('main._ready → Game.setup');
    expect(calls()).toContain('main._begin → Game.setup');
  });

  it('follows .rpc_id() to the function being called over the network', () => {
    expect(calls()).toContain('main._on_peer_connected → Game.request_move');
  });

  it('draws a signal handler as called later, and a lambda as its own box', () => {
    const connected = map.graph.edges.find((e) => map.graph.nodes.get(e.to)?.name === 'main._on_peer_connected')!;
    expect(map.graph.nodes.get(connected.from)!.name).toBe('main._ready');
    expect(connected.fireAndForget).toBe(true);
    const lambda = [...map.graph.nodes.values()].find((n) => n.name === 'start.pressed.connect callback')!;
    expect(lambda).toBeDefined();
    expect(calls()).toContain('start.pressed.connect callback → main._begin');
  });

  it('leaves engine calls alone', () => {
    expect(calls().filter((c) => c.endsWith('→ Game.changed') || c.includes('add_child') || c.includes('print'))).toEqual([]);
    expect(map.graph.unresolved).toEqual([]);
  });
});

describe('entry points', () => {
  const routes = () => [...map.graph.nodes.values()].filter((n) => n.kind === 'route').map((n) => `${n.httpMethod} ${n.routePath}`).sort();

  it('adds the engine’s callbacks, network functions and signal handlers as routes', () => {
    expect(routes()).toEqual([
      'EVENT Game._process',
      'EVENT main._on_peer_connected',
      'EVENT main._ready',
      'EVENT view._process',
      'RPC Game.request_move',
    ]);
  });

  it('gives each a flow through the code it runs', () => {
    const process = [...map.graph.nodes.values()].find((n) => n.routePath === 'Game._process')!;
    const flow = (map.flows.get(process.symbolKey) ?? []).map((s) => map.graph.nodes.get(s.edge.to)!.name);
    expect(flow).toEqual(['Game._process', 'Game._tick']);
  });
});
