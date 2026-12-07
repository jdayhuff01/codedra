// Map graph logic with no DOM: which nodes to show, ELK layout, and the highlight sets for a selection.
import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';
import type { GroupsOverview, MapEdge, MapGraph, MapNode } from '../../../src/shared/protocol';
import { isFrontendKind, nodeSize } from './kinds';

export interface Positioned {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VisibleGraph {
  nodes: MapNode[];
  edges: MapEdge[];
  /** Nodes left out because nothing on the map reaches them. */
  hidden: number;
}

/**
 * The "All routes" view shows what the routes reach (or, in an app with no routes, everything that
 * calls or is called by something). Functions nothing reaches, such as migrations or validators the
 * framework calls, are hidden unless `showAll` is on: otherwise they pile up in one long column.
 */
export function visibleGraph(graph: MapGraph, showAll: boolean, screenLinks = false): VisibleGraph {
  // A database's schema: every table, used or not.
  if (graph.schemaView) return { nodes: graph.nodes, edges: graph.edges, hidden: 0 };
  if (graph.screenView) {
    // Screens view: everything, with screen-to-screen links only when asked for.
    return { nodes: graph.nodes, edges: screenLinks ? graph.edges : graph.edges.filter((e) => e.kind !== 'navigates'), hidden: 0 };
  }
  if (showAll || graph.routeId || graph.groupId) return { nodes: graph.nodes, edges: graph.edges, hidden: 0 };
  const out = adjacency(graph.edges);
  const routes = graph.nodes.filter((n) => n.kind === 'route').map((n) => n.id);
  let keep: Set<string>;
  if (routes.length > 0) {
    keep = reach(routes, out);
  } else {
    keep = new Set<string>();
    for (const e of graph.edges) {
      keep.add(e.from);
      keep.add(e.to);
    }
  }
  const nodes = graph.nodes.filter((n) => keep.has(n.id));
  const edges = graph.edges.filter((e) => keep.has(e.from) && keep.has(e.to));
  return { nodes, edges, hidden: graph.nodes.length - nodes.length };
}

/**
 * Column for each node: its layer (routes, middleware, services, data), pushed right where needed so
 * no forward arrow points left. ELK's partitioning requires arrows to go from lower to higher
 * partitions; back edges (which close cycles) are left out of the layout and drawn as return arrows.
 */
export function partitions(nodes: readonly MapNode[], edges: readonly MapEdge[]): Map<string, number> {
  const part = new Map(nodes.map((n) => [n.id, n.layer]));
  const usable = edges.filter((e) => e.kind !== 'navigates' && !e.isBackEdge && e.from !== e.to);
  // With screens on the map: screens, then components (nested ones further right), then the backend.
  const front = nodes.filter((n) => isFrontendKind(n.kind) && n.kind !== 'missing');
  if (front.length) {
    const frontIds = new Set(front.map((n) => n.id));
    const renders = usable.filter((e) => frontIds.has(e.from) && frontIds.has(e.to));
    for (let pass = 0; pass < front.length; pass++) {
      let changed = false;
      for (const e of renders) {
        if (part.get(e.to)! <= part.get(e.from)!) {
          part.set(e.to, part.get(e.from)! + 1);
          changed = true;
        }
      }
      if (!changed) break;
    }
    const offset = Math.max(...front.map((n) => part.get(n.id)!)) + 1;
    for (const n of nodes) if (!frontIds.has(n.id)) part.set(n.id, n.kind === 'missing' ? offset : n.layer + offset);
  }
  const forward = usable.filter((e) => part.has(e.from) && part.has(e.to));
  for (let pass = 0; pass < nodes.length; pass++) {
    let changed = false;
    for (const e of forward) {
      const need = part.get(e.from)!;
      if (part.get(e.to)! < need) {
        part.set(e.to, need);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return part;
}

const elk = new ELK();

export async function layout(nodes: readonly MapNode[], edges: readonly MapEdge[]): Promise<Map<string, Positioned>> {
  const part = partitions(nodes, edges);
  // With screens, every column should line up across the whole map: screens, components, routes.
  // ELK otherwise lays out each unconnected cluster (e.g. Login and its auth routes) on its own.
  const together = nodes.some((n) => isFrontendKind(n.kind));
  return layoutBoxes(
    nodes.map((n) => ({ id: n.id, ...nodeSize(n), partition: part.get(n.id) ?? n.layer })),
    // Screen links can point any way: they're drawn over the layout, not part of it.
    [...edges].filter((e) => !e.isBackEdge && e.kind !== 'navigates').sort((a, b) => a.seq - b.seq),
    undefined,
    together,
    // A box joined only by a back edge or a screen link still counts as connected.
    edges,
  );
}

/** Gap between the main layout and the block of boxes with no arrows above it. */
const APART_GAP = 140;

/**
 * Left-to-right layered layout of boxes. With partitions, each box stays in its column.
 * Boxes with no arrows at all (a health check, migrations) aren't part of the layout: they're set
 * apart in rows above it, starting at its left edge, so they never sit among the connected boxes.
 * `links` decides what counts as connected (default: `edges`).
 */
export async function layoutBoxes(
  allBoxes: readonly { id: string; width: number; height: number; partition?: number }[],
  edges: readonly { id: string; from: string; to: string }[],
  spacing = { between: 80, within: 22 },
  oneGraph = false,
  links: readonly { from: string; to: string }[] = edges,
): Promise<Map<string, Positioned>> {
  const allIds = new Set(allBoxes.map((b) => b.id));
  const linked = new Set<string>();
  for (const l of links) {
    if (l.from === l.to || !allIds.has(l.from) || !allIds.has(l.to)) continue;
    linked.add(l.from);
    linked.add(l.to);
  }
  const boxes = allBoxes.filter((b) => linked.has(b.id));
  const apart = allBoxes.filter((b) => !linked.has(b.id));
  const positions = boxes.length ? await elkLayout(boxes, edges, spacing, oneGraph) : new Map<string, Positioned>();
  placeApart(apart, positions, spacing.within);
  return positions;
}

/** Rows of unconnected boxes above the main layout, from its left edge, wrapping at its width. */
function placeApart(apart: readonly { id: string; width: number; height: number; partition?: number }[], positions: Map<string, Positioned>, gap: number): void {
  if (!apart.length) return;
  const placed = [...positions.values()];
  const left = placed.length ? Math.min(...placed.map((p) => p.x)) : 0;
  const top = placed.length ? Math.min(...placed.map((p) => p.y)) : 0;
  const mainWidth = placed.length ? Math.max(...placed.map((p) => p.x + p.width)) - left : 0;
  const rowWidth = Math.max(mainWidth, 900);
  const space = Math.max(gap, 30);
  // Kept in column order, so screens come before groups and groups before databases.
  const ordered = [...apart].sort((a, b) => (a.partition ?? 0) - (b.partition ?? 0));
  const rows: { boxes: typeof ordered; height: number }[] = [];
  let x = 0;
  for (const b of ordered) {
    const row = rows[rows.length - 1];
    if (!row || (x > 0 && x + b.width > rowWidth)) {
      rows.push({ boxes: [b], height: b.height });
      x = b.width + space;
    } else {
      row.boxes.push(b);
      row.height = Math.max(row.height, b.height);
      x += b.width + space;
    }
  }
  const blockHeight = rows.reduce((h, r) => h + r.height, 0) + space * (rows.length - 1);
  let y = placed.length ? top - APART_GAP - blockHeight : 0;
  for (const row of rows) {
    let rx = left;
    for (const b of row.boxes) {
      positions.set(b.id, { x: rx, y, width: b.width, height: b.height });
      rx += b.width + space;
    }
    y += row.height + space;
  }
}

async function elkLayout(
  boxes: readonly { id: string; width: number; height: number; partition?: number }[],
  edges: readonly { id: string; from: string; to: string }[],
  spacing: { between: number; within: number },
  oneGraph: boolean,
): Promise<Map<string, Positioned>> {
  const ids = new Set(boxes.map((b) => b.id));
  const partitioned = boxes.some((b) => b.partition !== undefined);
  const graph: ElkNode = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.partitioning.activate': String(partitioned),
      'elk.layered.spacing.nodeNodeBetweenLayers': String(spacing.between),
      'elk.spacing.nodeNode': String(spacing.within),
      'elk.spacing.componentComponent': '48',
      'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
      ...(oneGraph ? { 'elk.separateConnectedComponents': 'false' } : {}),
    },
    children: boxes.map((b) => ({
      id: b.id,
      width: b.width,
      height: b.height,
      ...(b.partition !== undefined ? { layoutOptions: { 'elk.partitioning.partition': String(b.partition) } } : {}),
    })),
    edges: edges
      .filter((e) => e.from !== e.to && ids.has(e.from) && ids.has(e.to))
      .map((e) => ({ id: e.id, sources: [e.from], targets: [e.to] })),
  };
  const result = await elk.layout(graph);
  const positions = new Map<string, Positioned>();
  for (const child of result.children ?? []) {
    positions.set(child.id, { x: child.x ?? 0, y: child.y ?? 0, width: child.width ?? 0, height: child.height ?? 0 });
  }
  return positions;
}

/**
 * Groups view: everything linked to one box. Downstream, the groups it calls and the groups those call;
 * upstream, the screens and groups that call it, and so on. For a screen that's the groups it reaches
 * and the databases they use; for a database, the groups that use it and the screens behind them.
 * Returns the boxes and the arrow ids (`from>to`) on the way.
 */
export function linkedTo(
  id: string,
  g: Pick<GroupsOverview, 'links' | 'screenLinks'> & Partial<Pick<GroupsOverview, 'databaseLinks'>>,
): { nodes: Set<string>; edges: Set<string> } {
  const links = [...g.screenLinks, ...g.links, ...(g.databaseLinks ?? [])];
  const nodes = new Set([id]);
  const edges = new Set<string>();
  const walk = (forward: boolean) => {
    const seen = new Set([id]);
    const queue = [id];
    while (queue.length) {
      const at = queue.shift()!;
      for (const l of links) {
        const [from, to] = forward ? [l.from, l.to] : [l.to, l.from];
        if (from !== at) continue;
        edges.add(`${l.from}>${l.to}`);
        nodes.add(to);
        if (!seen.has(to)) {
          seen.add(to);
          queue.push(to);
        }
      }
    }
  };
  walk(true);
  walk(false);
  return { nodes, edges };
}

export interface Highlight {
  /** The selection plus everything upstream and downstream of it. */
  nodes: Set<string>;
  up: Set<string>;
  down: Set<string>;
}

/** Everything upstream (callers, up to the routes) and downstream (callees) of a node. */
export function connected(nodeId: string, edges: readonly MapEdge[]): Highlight {
  const forward = edges.filter((e) => !e.isBackEdge && e.kind !== 'navigates');
  const down = reach([nodeId], adjacency(forward));
  const up = reach([nodeId], adjacency(forward.map((e) => ({ ...e, from: e.to, to: e.from }))));
  return { nodes: new Set([...down, ...up]), up, down };
}

/**
 * An arrow is on a path through the selection if both ends are upstream of it or both are downstream.
 * (A route that uses the selection and also calls `get_db` directly: that second arrow isn't lit.)
 */
export function isLit(edge: MapEdge, h: Highlight): boolean {
  return (h.up.has(edge.from) && h.up.has(edge.to)) || (h.down.has(edge.from) && h.down.has(edge.to));
}

function adjacency(edges: readonly MapEdge[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const e of edges) out.set(e.from, [...(out.get(e.from) ?? []), e.to]);
  return out;
}

function reach(start: readonly string[], out: Map<string, string[]>): Set<string> {
  const seen = new Set(start);
  const queue = [...start];
  while (queue.length) {
    for (const next of out.get(queue.pop()!) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}
