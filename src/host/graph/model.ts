// The parser map before it gets database IDs: nodes keyed by symbol_key, edges between keys.
// NodeMatcher (spec §1a) maps these onto stable UUIDs when they are written to the store.

export type NodeKind = 'route' | 'middleware' | 'dependency' | 'function' | 'method' | 'db' | 'external' | 'job';
export type EdgeKind = 'call' | 'handler' | 'middleware' | 'dependency';
export type ResolvedBy = 'parser' | 'imports' | 'definition_provider' | 'llm';
export type UnresolvedReason = 'dynamic_target' | 'unknown_import' | 'unknown_receiver_type' | 'dynamic_route_prefix';

/** Layout columns (spec §1 nodes.layer). */
export const LAYER: Record<NodeKind, number> = {
  route: 0,
  middleware: 1,
  dependency: 1,
  function: 2,
  method: 2,
  job: 2,
  db: 3,
  external: 3,
};

export interface GraphNode {
  /** `path#key`, `route:METHOD /path`, `db:...` or `ext:...` */
  symbolKey: string;
  kind: NodeKind;
  name: string;
  filePath: string | null;
  httpMethod: string | null;
  routePath: string | null;
  routePathResolved: boolean | null;
  startLine: number | null;
  endLine: number | null;
  signature: string | null;
  params: { name: string; type: string | null }[] | null;
  returnsType: string | null;
  throws: string[] | null;
  isAsync: boolean;
  isExported: boolean;
  bodyHash: string | null;
  bodySig: string | null;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  /** Sort key within the caller: the call's offset in the file, or the position in a route's chain. */
  order: number;
  /** 1-based order among the caller's outgoing edges. Set by `assignSeq` once the graph is complete. */
  seq: number;
  callLine: number | null;
  callText: string | null;
  args: string[];
  fireAndForget: boolean;
  resolvedBy: ResolvedBy;
  /** Set by GraphAnalyzer. */
  isBackEdge?: boolean;
}

export interface GraphUnresolved {
  from: string;
  callLine: number;
  callText: string;
  reason: UnresolvedReason;
  /** Where the call is, for the definition-provider fallback. Not stored. */
  site?: { file: string; column: number; offset: number; fireAndForget: boolean; args: string[] };
}

export interface ParserGraph {
  nodes: Map<string, GraphNode>;
  edges: GraphEdge[];
  unresolved: GraphUnresolved[];
}

export function emptyGraph(): ParserGraph {
  return { nodes: new Map(), edges: [], unresolved: [] };
}

export function fileNodeKey(path: string, key: string): string {
  return `${path}#${key}`;
}

/** Numbers each caller's edges 1, 2, 3… by `order`. */
export function assignSeq(graph: ParserGraph): void {
  const byFrom = new Map<string, GraphEdge[]>();
  for (const e of graph.edges) {
    const list = byFrom.get(e.from) ?? [];
    list.push(e);
    byFrom.set(e.from, list);
  }
  for (const list of byFrom.values()) {
    list.sort((a, b) => a.order - b.order);
    list.forEach((e, i) => (e.seq = i + 1));
  }
}
