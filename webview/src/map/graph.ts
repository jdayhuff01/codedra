// Map graph logic with no DOM: which nodes to show, ELK layout, and the highlight sets for a selection.
import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';
import type { MapEdge, MapGraph, MapNode } from '../../../src/shared/protocol';
import { nodeSize } from './kinds';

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
export function visibleGraph(graph: MapGraph, showAll: boolean): VisibleGraph {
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
  const forward = edges.filter((e) => !e.isBackEdge && e.from !== e.to && part.has(e.from) && part.has(e.to));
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
  return layoutBoxes(
    nodes.map((n) => ({ id: n.id, ...nodeSize(n), partition: part.get(n.id) ?? n.layer })),
    [...edges].filter((e) => !e.isBackEdge).sort((a, b) => a.seq - b.seq),
  );
}

/** Left-to-right layered layout of boxes. With partitions, each box stays in its column. */
export async function layoutBoxes(
  boxes: readonly { id: string; width: number; height: number; partition?: number }[],
  edges: readonly { id: string; from: string; to: string }[],
  spacing = { between: 80, within: 22 },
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

export interface Highlight {
  /** The selection plus everything upstream and downstream of it. */
  nodes: Set<string>;
  up: Set<string>;
  down: Set<string>;
}

/** Everything upstream (callers, up to the routes) and downstream (callees) of a node. */
export function connected(nodeId: string, edges: readonly MapEdge[]): Highlight {
  const forward = edges.filter((e) => !e.isBackEdge);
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
