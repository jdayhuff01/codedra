// What differs from the branch on GitHub, drawn on the map (Phase 2 spec §6b): removed boxes and arrows are added
// to the view before layout, and boxes and arrows are marked as added, changed, removed or reached by a change.
import type { DiffBox, MapDiff, MapEdge, MapGraph, MapNode } from '../../../src/shared/protocol';

export type ChangeMark = 'added' | 'changed' | 'removed' | 'impact';

/**
 * The view's boxes and arrows with the changes' ones. Everything shows all of it; a group's view and the
 * Screens view show their own new and removed boxes; any view shows what a changed arrow connects to
 * something on it.
 */
export function withChange(
  graph: MapGraph,
  visible: { nodes: MapNode[]; edges: MapEdge[] },
  diff: MapDiff,
  view: { kind: string; id?: string },
): { nodes: MapNode[]; edges: MapEdge[] } {
  const nodes = new Map(visible.nodes.map((n) => [n.id, n]));
  const arrows = [...diff.arrowsAdded, ...diff.arrowsRemoved];
  // Everything also shows boxes the changes touch that are hidden because no route reaches them, and a
  // group's view shows its own changed ones, so every change in its list is on it.
  if (view.kind === 'all') {
    const touched = new Set([...diff.changed.map((b) => b.id), ...arrows.flatMap((a) => [a.fromId, a.toId])]);
    for (const n of graph.nodes) if (touched.has(n.id)) nodes.set(n.id, n);
  } else if (view.kind === 'group') {
    const own = new Set(diff.changed.filter((b) => b.groupId === view.id).map((b) => b.id));
    for (const n of graph.nodes) if (own.has(n.id)) nodes.set(n.id, n);
  }
  // New boxes are on the map already; removed ones usually aren't.
  const real = new Map(graph.nodes.map((n) => [n.id, n]));
  const fresh = new Map<string, MapNode>();
  for (const b of [...diff.added, ...diff.removed]) {
    const node = real.get(b.id) ?? b.node;
    if (node) fresh.set(b.id, node);
  }
  for (const [id, node] of fresh) {
    const own =
      view.kind === 'all' ||
      (view.kind === 'group' && node.groupId === view.id) ||
      (view.kind === 'screens' && (node.kind === 'screen' || node.kind === 'component'));
    if (own) nodes.set(id, node);
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const a of arrows) {
      for (const [end, other] of [
        [a.fromId, a.toId],
        [a.toId, a.fromId],
      ]) {
        const node = fresh.get(end);
        if (node && !nodes.has(end) && nodes.has(other)) {
          nodes.set(end, node);
          grew = true;
        }
      }
    }
  }
  const drawn = new Set(visible.edges.map((e) => `${e.from}>${e.to}`));
  const edges: MapEdge[] = [...visible.edges];
  // Arrows hidden along with a box that is now shown.
  for (const e of graph.edges) {
    const pair = `${e.from}>${e.to}`;
    if ((view.kind === 'all' || view.kind === 'group') && !drawn.has(pair) && nodes.has(e.from) && nodes.has(e.to)) {
      drawn.add(pair);
      edges.push(e);
    }
  }
  for (const a of arrows) {
    if (!nodes.has(a.fromId) || !nodes.has(a.toId) || drawn.has(`${a.fromId}>${a.toId}`)) continue;
    drawn.add(`${a.fromId}>${a.toId}`);
    edges.push({
      id: a.id,
      from: a.fromId,
      to: a.toId,
      kind: a.kind,
      seq: 0,
      callLine: a.callLine,
      callText: a.callText,
      fireAndForget: false,
      // The layout needs arrows that close a loop marked, as the host does for the map's own.
      isBackEdge: reaches(edges, a.toId, a.fromId),
      source: a.inferred ? 'llm_inferred' : 'parser',
      access: a.access ?? null,
    });
  }
  return { nodes: [...nodes.values()], edges };
}

function reaches(edges: readonly MapEdge[], from: string, to: string): boolean {
  const seen = new Set([from]);
  const queue = [from];
  for (let i = 0; i < queue.length; i++) {
    if (queue[i] === to) return true;
    for (const e of edges) {
      if (e.from === queue[i] && !e.isBackEdge && !seen.has(e.to)) {
        seen.add(e.to);
        queue.push(e.to);
      }
    }
  }
  return false;
}

/** The boxes of one group only, for the list of changes in its view. */
export function changesInGroup(diff: MapDiff, groupId: string): MapDiff {
  const own = (boxes: DiffBox[]) => boxes.filter((b) => b.groupId === groupId);
  return { ...diff, added: own(diff.added), changed: own(diff.changed), removed: own(diff.removed) };
}

/** Changes when boxes or arrows come or go, so the map needs laying out again. */
export function changeShape(diff: MapDiff): string {
  return [...[...diff.added, ...diff.removed].map((b) => b.id), ...[...diff.arrowsAdded, ...diff.arrowsRemoved].map((a) => `${a.fromId}>${a.toId}`)].sort().join('|');
}

/** How each box on the map is touched by the change. */
export function changeMarks(diff: MapDiff): Map<string, ChangeMark> {
  const marks = new Map<string, ChangeMark>();
  for (const id of diff.impact) marks.set(id, 'impact');
  for (const b of diff.added) marks.set(b.id, 'added');
  for (const b of diff.changed) marks.set(b.id, 'changed');
  for (const b of diff.removed) marks.set(b.id, 'removed');
  return marks;
}

/** The class an arrow gets: new in the change, or gone with it. */
export function arrowMarks(diff: MapDiff): Map<string, 'added' | 'removed'> {
  return new Map([
    ...diff.arrowsRemoved.map((a) => [`${a.fromId}>${a.toId}`, 'removed'] as const),
    ...diff.arrowsAdded.map((a) => [`${a.fromId}>${a.toId}`, 'added'] as const),
  ]);
}

/** For each group in the Groups view: "2 changed, 1 new". */
export function groupCounts(diff: MapDiff): Map<string, string> {
  const counts = new Map<string, number[]>();
  const add = (boxes: DiffBox[], i: number) => {
    for (const b of boxes) {
      if (!b.groupId) continue;
      const c = counts.get(b.groupId) ?? [0, 0, 0];
      c[i]++;
      counts.set(b.groupId, c);
    }
  };
  add(diff.changed, 0);
  add(diff.added, 1);
  add(diff.removed, 2);
  const words = ['changed', 'new', 'removed'];
  return new Map([...counts].map(([id, c]) => [id, c.flatMap((n, i) => (n ? [`${n} ${words[i]}`] : [])).join(', ')]));
}

/** The changed file a box is in, for opening its diff. */
export function diffPathOf(diff: MapDiff, nodeId: string): string | null {
  return [...diff.added, ...diff.changed, ...diff.removed].find((b) => b.id === nodeId)?.diffPath ?? null;
}
