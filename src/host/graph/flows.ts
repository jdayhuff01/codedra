// FlowBuilder (spec §4): the ordered journey for each route. Walks edges from the route in call
// order (seq), stops at back edges, and expands each function's calls only the first time it appears
// in a flow, so shared helpers don't repeat their whole subtree.
import type { GraphEdge, ParserGraph } from './model';

export interface FlowStep {
  edge: GraphEdge;
  /** 0 = attached to the route (middleware, dependencies, handler); 1+ = calls nested below those. */
  depth: number;
}

const MAX_STEPS = 500;

export function buildFlows(graph: ParserGraph): Map<string, FlowStep[]> {
  const out = new Map<string, GraphEdge[]>();
  for (const e of graph.edges) {
    const list = out.get(e.from) ?? [];
    list.push(e);
    out.set(e.from, list);
  }
  for (const list of out.values()) list.sort((a, b) => a.seq - b.seq);

  const flows = new Map<string, FlowStep[]>();
  for (const [key, node] of graph.nodes) {
    if (node.kind !== 'route') continue;
    const steps: FlowStep[] = [];
    const expanded = new Set<string>([key]);
    const walk = (from: string, depth: number) => {
      for (const edge of out.get(from) ?? []) {
        if (steps.length >= MAX_STEPS) return;
        if (edge.isBackEdge) {
          steps.push({ edge, depth }); // shown as the return arrow, not followed
          continue;
        }
        steps.push({ edge, depth });
        if (expanded.has(edge.to)) continue;
        expanded.add(edge.to);
        walk(edge.to, depth + 1);
      }
    };
    walk(key, 0);
    flows.set(key, steps);
  }
  return flows;
}
