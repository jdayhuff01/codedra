// GraphAnalyzer (spec §4c): strongly connected components with Tarjan's algorithm, and the back
// edges that close each cycle. No LLM. Iterative, so deep call chains can't overflow the stack.
import { createHash } from 'node:crypto';
import type { GraphEdge, ParserGraph } from './model';

export interface GraphAnalysis {
  /** symbol_key → scc id, only for nodes in a component with 2+ members or a self-call. */
  sccOf: Map<string, string>;
  /** Members of each component, sorted. */
  components: Map<string, string[]>;
}

export function analyzeGraph(graph: ParserGraph): GraphAnalysis {
  const out = adjacency(graph);
  const sccOf = new Map<string, string>();
  const components = new Map<string, string[]>();
  for (const members of tarjan([...graph.nodes.keys()], out)) {
    const selfCall = members.length === 1 && (out.get(members[0]) ?? []).some((e) => e.to === members[0]);
    if (members.length < 2 && !selfCall) continue;
    const sorted = [...members].sort();
    const id = `scc:${createHash('sha256').update(sorted.join('\n')).digest('hex').slice(0, 16)}`;
    components.set(id, sorted);
    for (const m of sorted) sccOf.set(m, id);
  }
  markBackEdges(graph, out);
  return { sccOf, components };
}

function adjacency(graph: ParserGraph): Map<string, GraphEdge[]> {
  const out = new Map<string, GraphEdge[]>();
  for (const e of graph.edges) {
    if (!graph.nodes.has(e.from) || !graph.nodes.has(e.to)) continue;
    // Moving between screens isn't calling: Feed → Album → Review → Album is not a cycle to describe together.
    if (e.kind === 'navigates') continue;
    const list = out.get(e.from) ?? [];
    list.push(e);
    out.set(e.from, list);
  }
  for (const list of out.values()) list.sort((a, b) => a.seq - b.seq);
  return out;
}

function tarjan(nodes: string[], out: Map<string, GraphEdge[]>): string[][] {
  let counter = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const result: string[][] = [];

  for (const start of nodes) {
    if (index.has(start)) continue;
    const work: { node: string; edge: number }[] = [{ node: start, edge: 0 }];
    index.set(start, counter);
    low.set(start, counter++);
    stack.push(start);
    onStack.add(start);
    while (work.length) {
      const frame = work[work.length - 1];
      const edges = out.get(frame.node) ?? [];
      if (frame.edge < edges.length) {
        const next = edges[frame.edge++].to;
        if (!index.has(next)) {
          index.set(next, counter);
          low.set(next, counter++);
          stack.push(next);
          onStack.add(next);
          work.push({ node: next, edge: 0 });
        } else if (onStack.has(next)) {
          low.set(frame.node, Math.min(low.get(frame.node)!, index.get(next)!));
        }
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1].node;
        low.set(parent, Math.min(low.get(parent)!, low.get(frame.node)!));
      }
      if (low.get(frame.node) === index.get(frame.node)) {
        const component: string[] = [];
        let member: string;
        do {
          member = stack.pop()!;
          onStack.delete(member);
          component.push(member);
        } while (member !== frame.node);
        result.push(component);
      }
    }
  }
  return result;
}

/**
 * DFS from the routes first (then everything else), following edges in call order. An edge to a
 * node that's still on the DFS path closes a cycle: it's a back edge, drawn as a return arrow.
 */
function markBackEdges(graph: ParserGraph, out: Map<string, GraphEdge[]>): void {
  for (const e of graph.edges) e.isBackEdge = false;
  const isRoute = (key: string) => (graph.nodes.get(key)?.kind === 'route' ? 1 : 0);
  // Routes first, then a stable order, so the same graph always gets the same back edges.
  const keys = [...graph.nodes.keys()].sort((a, b) => isRoute(b) - isRoute(a) || a.localeCompare(b));
  const state = new Map<string, 1 | 2>(); // 1 = on the path, 2 = finished
  for (const start of keys) {
    if (state.has(start)) continue;
    const work: { node: string; edge: number }[] = [{ node: start, edge: 0 }];
    state.set(start, 1);
    while (work.length) {
      const frame = work[work.length - 1];
      const edges = out.get(frame.node) ?? [];
      if (frame.edge < edges.length) {
        const e = edges[frame.edge++];
        const s = state.get(e.to);
        if (s === 1) e.isBackEdge = true;
        else if (s === undefined) {
          state.set(e.to, 1);
          work.push({ node: e.to, edge: 0 });
        }
        continue;
      }
      state.set(frame.node, 2);
      work.pop();
    }
  }
}
