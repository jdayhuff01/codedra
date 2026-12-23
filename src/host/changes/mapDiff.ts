// What the changed files do to the map (Phase 2 spec §6a): the user's files and the baseline commit are each
// parsed with the Phase 1 parser and matched with the NodeMatcher. Boxes get the IDs they have on the map,
// which has already caught up with the user's files. No LLM.
//
// Only code in changed files is compared.
import { randomUUID } from 'node:crypto';
import type { DiffArrow, DiffBox, MapDiff, MapNode } from '../../shared/protocol';
import { groupForFile } from '../agent/plan';
import { detectFrontendApps } from '../frontend/apps';
import { matchNodes, type ExistingNode } from '../graph/matcher';
import { LAYER, type GraphNode } from '../graph/model';
import { indexWorkspace } from '../indexer/fileIndexer';
import { detectFrameworks } from '../indexer/frameworks';
import { textNearLine } from '../llm/code';
import type { Parsers } from '../parser/treeSitter';
import { buildParserMap, type ParseCache, type ParserMap } from '../scan/parserMap';
import { AGENT_EDGE, type Store } from '../store/store';

type Row = Record<string, string | number | null>;

export interface ParseTreeOptions {
  /** The folder to parse. */
  root: string;
  parsers: Parsers;
  cache?: ParseCache;
  exclude?: string[];
  maxFileSizeBytes?: number;
}

export async function parseTree(o: ParseTreeOptions): Promise<ParserMap> {
  const index = await indexWorkspace({ root: o.root, exclude: o.exclude, maxFileSizeBytes: o.maxFileSizeBytes });
  const pending = index.files.filter((f) => f.status === 'pending');
  return buildParserMap({
    root: o.root,
    files: pending.map((f) => f.path),
    hashes: new Map(pending.map((f) => [f.path, f.contentHash])),
    cache: o.cache,
    parsers: o.parsers,
    frameworks: (await detectFrameworks(o.root, index.manifests)).supported,
    frontendApps: await detectFrontendApps(o.root, index.manifests),
  });
}

export interface MapDiffOptions {
  store: Store;
  projectId: string;
  /** The baseline commit's parse. */
  base: ParserMap;
  /** The parse of the user's files. */
  head: ParserMap;
  /** The changed files, relative to the open folder. */
  changed: ReadonlySet<string>;
}

export function buildMapDiff({ store, projectId, base, head, changed }: MapDiffOptions): MapDiff {
  const db = store.sql;
  const rows = db.all('SELECT id, symbol_key, feature_group_id FROM nodes WHERE project_id = ?', [projectId]) as Row[];
  const stored = new Map(rows.map((r) => [String(r.symbol_key), r]));

  const existing: ExistingNode[] = [...base.graph.nodes.values()].map((n) => ({
    id: n.symbolKey,
    symbolKey: n.symbolKey,
    kind: n.kind,
    filePath: n.filePath,
    bodyHash: n.bodyHash,
    bodySig: n.bodySig,
  }));
  const { matches, deletedIds } = matchNodes(existing, head.graph.nodes.values());

  /** A box in the user's files. "change:" marks one the map hasn't caught up with. */
  const headId = (key: string) => String(stored.get(key)?.id ?? `change:${key}`);
  /** A box in the baseline: the same ID as the box it became, if it's still there. */
  const became = new Map([...matches].filter(([, m]) => !m.isNew).map(([key, m]) => [m.id, key]));
  const baseId = (key: string) => {
    const now = became.get(key);
    return now === undefined ? String(stored.get(key)?.id ?? `removed:${key}`) : headId(now);
  };

  const nameOf = new Map<string, string>();
  const keyOf = new Map<string, string>();
  const fileOf = new Map<string, string | null>();
  const remember = (id: string, node: GraphNode) => {
    nameOf.set(id, node.name);
    keyOf.set(id, node.symbolKey);
    fileOf.set(id, node.filePath);
  };
  for (const node of base.graph.nodes.values()) remember(baseId(node.symbolKey), node);
  for (const node of head.graph.nodes.values()) remember(headId(node.symbolKey), node);

  const inChange = (file: string | null | undefined) => Boolean(file) && changed.has(file!);
  /** Databases and services have no file: a new one is the change's if changed code uses it. */
  const usedByChange = new Set(head.graph.edges.filter((e) => inChange(head.graph.nodes.get(e.from)?.filePath)).map((e) => e.to));

  const box = (id: string, node: GraphNode): DiffBox => ({
    id,
    key: node.symbolKey,
    name: node.name,
    kind: node.kind,
    filePath: node.filePath,
    groupId:
      (stored.get(node.symbolKey)?.feature_group_id as string | null | undefined) ??
      (node.filePath ? groupForFile(db, projectId, node.filePath) : null),
    diffPath: node.filePath && changed.has(node.filePath) ? node.filePath : null,
  });

  const added: DiffBox[] = [];
  const changedBoxes: DiffBox[] = [];
  for (const node of head.graph.nodes.values()) {
    const match = matches.get(node.symbolKey)!;
    const touched = node.filePath ? inChange(node.filePath) : usedByChange.has(node.symbolKey);
    if (!touched) continue;
    if (match.isNew) added.push(box(headId(node.symbolKey), node));
    else if (match.bodyChanged) changedBoxes.push(box(headId(node.symbolKey), node));
  }
  const removed: DiffBox[] = [];
  for (const key of deletedIds) {
    const node = base.graph.nodes.get(key)!;
    if (node.filePath && !inChange(node.filePath)) continue;
    const b = box(baseId(key), node);
    removed.push({ ...b, node: toMapNode(b, node) });
  }

  // ---- arrows ----
  const addedIds = new Set(added.map((b) => b.id));
  const removedIds = new Set(removed.map((b) => b.id));
  const relevant = (from: string, to: string) =>
    addedIds.has(from) || addedIds.has(to) || removedIds.has(from) || removedIds.has(to) || inChange(fileOf.get(from));
  const arrow = (a: Omit<DiffArrow, 'id' | 'fromKey' | 'toKey' | 'from' | 'to'>): DiffArrow => ({
    ...a,
    id: `change-edge:${a.fromId}>${a.toId}:${a.kind}`,
    fromKey: keyOf.get(a.fromId) ?? '',
    toKey: keyOf.get(a.toId) ?? '',
    from: nameOf.get(a.fromId) ?? a.fromId,
    to: nameOf.get(a.toId) ?? a.toId,
  });
  const arrowsOf = (map: ParserMap, idOf: (key: string) => string) => {
    const found = new Map<string, DiffArrow>();
    for (const e of map.graph.edges) {
      const fromId = idOf(e.from);
      const toId = idOf(e.to);
      found.set(`${fromId}>${toId}`, arrow({ fromId, toId, kind: e.kind, callText: e.callText, callLine: e.callLine, access: e.access ?? null }));
    }
    for (const c of map.frontend.calls) {
      if (!c.route || !map.graph.nodes.has(c.from) || !map.graph.nodes.has(c.route)) continue;
      const fromId = idOf(c.from);
      const toId = idOf(c.route);
      found.set(`${fromId}>${toId}`, arrow({ fromId, toId, kind: 'http', callText: c.trigger.label, callLine: c.callLine }));
    }
    return found;
  };
  const before = arrowsOf(base, baseId);
  const after = arrowsOf(head, headId);
  const arrowsAdded = [...after].filter(([pair, a]) => !before.has(pair) && relevant(a.fromId, a.toId)).map(([, a]) => a);
  const arrowsRemoved = [...before].filter(([pair, a]) => !after.has(pair) && relevant(a.fromId, a.toId)).map(([, a]) => a);

  // Arrows the agent added with map_add_link: the parser can't see them, so they're read from the map.
  const edited = new Set([...added, ...changedBoxes].map((b) => b.id));
  const links = db.all(
    'SELECT from_node_id, to_node_id, call_text, call_line FROM edges WHERE project_id = ? AND substr(edge_key, 1, ?) = ?',
    [projectId, AGENT_EDGE.length, AGENT_EDGE],
  ) as Row[];
  for (const r of links) {
    const fromId = String(r.from_node_id);
    const toId = String(r.to_node_id);
    if (!edited.has(fromId) || before.has(`${fromId}>${toId}`) || after.has(`${fromId}>${toId}`)) continue;
    arrowsAdded.push(arrow({ fromId, toId, kind: 'call', callText: r.call_text as string | null, callLine: r.call_line as number | null, inferred: true }));
  }

  const edges = [...after.values(), ...arrowsRemoved];
  const impact = upstream([...changedBoxes, ...removed].map((b) => b.id), edges);
  return { added, changed: changedBoxes, removed, arrowsAdded, arrowsRemoved, impact };
}

/** Every box that reaches one of these, up to the routes and screens. */
function upstream(ids: string[], edges: DiffArrow[]): string[] {
  const callers = new Map<string, string[]>();
  for (const e of edges) callers.set(e.toId, [...(callers.get(e.toId) ?? []), e.fromId]);
  const seen = new Set(ids);
  const queue = [...ids];
  for (let i = 0; i < queue.length; i++) {
    for (const caller of callers.get(queue[i]) ?? []) {
      if (seen.has(caller)) continue;
      seen.add(caller);
      queue.push(caller);
    }
  }
  return queue.slice(ids.length);
}

function toMapNode(box: DiffBox, n: GraphNode): MapNode {
  return {
    id: box.id,
    kind: n.kind,
    layer: LAYER[n.kind],
    name: n.name,
    filePath: n.filePath,
    startLine: n.startLine,
    endLine: n.endLine,
    httpMethod: n.httpMethod,
    routePath: n.routePath,
    routePathResolved: n.routePathResolved,
    signature: n.signature,
    params: n.params,
    returnsType: n.returnsType,
    isAsync: n.isAsync,
    sccId: null,
    description: null,
    descriptionStatus: 'pending',
    source: 'parser',
    unresolvedCount: 0,
    groupId: box.groupId,
    frontendApp: n.frontendApp ?? null,
    screenNames: n.screenNames ?? null,
  };
}

/** The diff in words, for the chat: "2 functions changed, 1 new route, writes to comments". */
export function summarizeDiff(diff: MapDiff): string | null {
  const noun = (b: DiffBox) => (b.kind === 'method' || b.kind === 'job' ? 'function' : b.kind === 'db' ? 'table' : b.kind === 'external' ? 'service' : b.kind);
  const count = (boxes: DiffBox[], phrase: (n: number, noun: string) => string) => {
    const by = new Map<string, number>();
    for (const b of boxes) by.set(noun(b), (by.get(noun(b)) ?? 0) + 1);
    return [...by].map(([kind, n]) => phrase(n, `${kind === 'dependency' && n > 1 ? 'dependencie' : kind}${n > 1 ? 's' : ''}`));
  };
  const tables = (access: 'read' | 'write') => [...new Set(diff.arrowsAdded.filter((a) => a.access === access).map((a) => a.to))];
  const parts = [
    ...count(diff.changed, (n, what) => `${n} ${what} changed`),
    ...count(diff.added, (n, what) => `${n} new ${what}`),
    ...count(diff.removed, (n, what) => `${n} ${what} removed`),
    ...(tables('write').length ? [`now writes to ${tables('write').join(', ')}`] : []),
    ...(tables('read').length ? [`now reads ${tables('read').join(', ')}`] : []),
  ];
  return parts.length ? parts.join(', ') : null;
}

/**
 * `map_add_link`: an arrow the parser can't see, such as a callback or a dynamic call. As in Phase 1,
 * nothing is taken on trust: the quoted call must really be there, inside the box said to make it.
 */
export async function checkLink(
  root: string,
  map: ParserMap,
  from: DiffEnd,
  to: DiffEnd,
  file: string,
  line: number,
  callText: string,
): Promise<DiffArrow | string> {
  const source = map.graph.nodes.get(from.key);
  if (!source) return `${from.name} isn't in the code any more.`;
  if (!map.graph.nodes.has(to.key)) return `${to.name} isn't in the code any more.`;
  if (source.filePath !== file) return `${from.name} is in ${source.filePath}, not ${file}.`;
  if (source.startLine && source.endLine && (line < source.startLine || line > source.endLine)) {
    return `Line ${line} isn't inside ${from.name} (lines ${source.startLine}-${source.endLine}).`;
  }
  if (!callText.includes('(') && !callText.includes('<')) return 'Quote the whole call, brackets included.';
  if (!(await textNearLine(root, file, line, callText))) return `That text isn't at line ${line} of ${file}. Copy it exactly.`;
  return {
    id: `change-edge:${randomUUID()}`,
    fromId: from.id,
    toId: to.id,
    fromKey: from.key,
    toKey: to.key,
    from: from.name,
    to: to.name,
    kind: 'call',
    callText,
    callLine: line,
    inferred: true,
  };
}

export interface DiffEnd {
  id: string;
  key: string;
  name: string;
}

/** `map_add_link`, once checked: the arrow goes on the map and stays while the caller's code does. */
export function saveLink(store: Store, projectId: string, link: DiffArrow, at: string): void {
  const db = store.sql;
  const from = db.get('SELECT body_hash FROM nodes WHERE project_id = ? AND id = ?', [projectId, link.fromId]) as Row;
  db.run(
    `INSERT OR IGNORE INTO edges (id, edge_key, project_id, from_node_id, to_node_id, kind, seq, call_line, call_text, args_json,
       resolved_by, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'call', 0, ?, ?, '[]', 'llm', 'llm_inferred', ?, ?)`,
    [randomUUID(), `${AGENT_EDGE}${link.fromId}→${link.toId}@${from.body_hash}`, projectId, link.fromId, link.toId, link.callLine, link.callText, at, at],
  );
  // If it's a call the parser listed as unresolved, gap fill needn't ask about it.
  db.run("UPDATE unresolved_calls SET status = 'resolved' WHERE from_node_id = ? AND call_text = ?", [link.fromId, link.callText]);
  store.refreshAnalysis(projectId);
}
