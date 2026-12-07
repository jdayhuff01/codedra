// The parser map before it gets database IDs: nodes keyed by symbol_key, edges between keys.
// NodeMatcher (spec §1a) maps these onto stable UUIDs when they are written to the store.

export type NodeKind =
  | 'route' | 'middleware' | 'dependency' | 'function' | 'method' | 'db' | 'external' | 'job'
  // Frontends (spec §4e)
  | 'screen' | 'component' | 'app' | 'ui_helper';
export type EdgeKind = 'call' | 'handler' | 'middleware' | 'dependency' | 'renders' | 'http' | 'navigates';
export type ResolvedBy = 'parser' | 'imports' | 'definition_provider' | 'llm';
export type UnresolvedReason = 'dynamic_target' | 'unknown_import' | 'unknown_receiver_type' | 'dynamic_route_prefix' | 'dynamic_url';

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
  app: 0,
  screen: 0,
  component: 1,
  ui_helper: 2,
};

export const FRONTEND_KINDS: ReadonlySet<NodeKind> = new Set(['screen', 'component', 'app', 'ui_helper']);

/** What starts a frontend call or navigation (spec §4e step 6). */
export interface Trigger {
  kind: 'open' | 'action';
  /** Stable within its box: the handler's name, or element and prop. `open` for on-open calls. */
  key: string;
  /** Default label, made without an LLM. */
  label: string;
}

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
  /** Frontend nodes: the app folder ('' for the root). */
  frontendApp?: string | null;
  /** Screens: names or paths it's registered under. */
  screenNames?: string[] | null;
  screenSource?: 'navigation' | 'suggested' | null;
  /** Frontend nodes: reached from a screen or App-wide. */
  frontendReachable?: boolean | null;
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
  /** `navigates` edges: what starts the navigation. */
  trigger?: Trigger | null;
  /** Calls into a database: whether they read or write it (Database Schema plan). */
  access?: 'read' | 'write' | null;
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
