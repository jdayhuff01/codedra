// The change's map diff (Phase 2 spec §6a): the worktree is parsed with the Phase 1 parser and matched
// to the map with the NodeMatcher. Nothing is written to the map's tables. No LLM.
//
// Only code in files the change touched is compared, so edits the user made elsewhere while the agent
// worked don't show up as the agent's.
import { randomUUID } from 'node:crypto';
import type { DiffArrow, DiffBox, MapDiff, MapNode } from '../../shared/protocol';
import { detectFrontendApps } from '../frontend/apps';
import { matchNodes, type ExistingNode } from '../graph/matcher';
import { LAYER, type GraphNode } from '../graph/model';
import { indexWorkspace } from '../indexer/fileIndexer';
import { detectFrameworks } from '../indexer/frameworks';
import { textNearLine } from '../llm/code';
import type { Parsers } from '../parser/treeSitter';
import { buildParserMap, type ParseCache, type ParserMap } from '../scan/parserMap';
import { AGENT_EDGE, type Store } from '../store/store';
import { groupForFile } from './plan';

type Row = Record<string, string | number | null>;

export interface ParseWorktreeOptions {
  /** The open folder, inside the worktree. */
  root: string;
  parsers: Parsers;
  cache?: ParseCache;
  exclude?: string[];
  maxFileSizeBytes?: number;
}

export async function parseWorktree(o: ParseWorktreeOptions): Promise<ParserMap> {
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
  root: string;
  map: ParserMap;
  /** The changed files: path relative to the open folder → path as the change lists it. */
  changed: ReadonlyMap<string, string>;
  /** The diff before this edit, whose descriptions and added links carry over while they still hold. */
  previous: MapDiff | null;
}

export async function buildMapDiff({ store, projectId, root, map, changed, previous }: MapDiffOptions): Promise<MapDiff> {
  const db = store.sql;
  const rows = db.all(
    `SELECT n.id, n.symbol_key, n.kind, n.name, n.body_hash, n.body_sig, n.feature_group_id, f.path AS file_path
     FROM nodes n LEFT JOIN files f ON f.id = n.file_id WHERE n.project_id = ? AND n.source = 'parser'`,
    [projectId],
  ) as Row[];
  const stored = new Map(rows.map((r) => [String(r.id), r]));
  const existing: ExistingNode[] = rows.map((r) => ({
    id: String(r.id),
    symbolKey: String(r.symbol_key),
    kind: String(r.kind),
    filePath: r.file_path as string | null,
    bodyHash: r.body_hash as string | null,
    bodySig: r.body_sig as string | null,
  }));
  const { matches, deletedIds } = matchNodes(existing, map.graph.nodes.values());
  /** A new box's ID comes from its key, so it stays the same from one edit to the next. */
  const idOf = (key: string) => {
    const m = matches.get(key)!;
    return m.isNew ? `change:${key}` : m.id;
  };
  const keyOf = new Map<string, string>();
  const nameOf = new Map<string, string>();
  for (const r of rows) {
    keyOf.set(String(r.id), String(r.symbol_key));
    nameOf.set(String(r.id), String(r.name));
  }
  for (const node of map.graph.nodes.values()) {
    keyOf.set(idOf(node.symbolKey), node.symbolKey);
    nameOf.set(idOf(node.symbolKey), node.name);
  }
  const inChange = (file: string | null) => file !== null && changed.has(file);
  /** Databases and services have no file: a new one is the change's if changed code uses it. */
  const usedByChange = new Set(
    map.graph.edges.filter((e) => inChange(map.graph.nodes.get(e.from)?.filePath ?? null)).map((e) => e.to),
  );

  const box = (id: string, node: GraphNode | null, row: Row | null): DiffBox => {
    const filePath = node ? node.filePath : (row!.file_path as string | null);
    return {
      id,
      key: node?.symbolKey ?? String(row!.symbol_key),
      name: node?.name ?? String(row!.name),
      kind: (node?.kind ?? String(row!.kind)) as DiffBox['kind'],
      filePath,
      groupId: row ? (row.feature_group_id as string | null) : filePath ? groupForFile(db, projectId, filePath) : null,
      diffPath: filePath ? changed.get(filePath) ?? null : null,
      bodyHash: node?.bodyHash ?? null,
      description: null,
    };
  };

  const added: DiffBox[] = [];
  const changedBoxes: DiffBox[] = [];
  for (const node of map.graph.nodes.values()) {
    const match = matches.get(node.symbolKey)!;
    const touched = node.filePath ? inChange(node.filePath) : usedByChange.has(node.symbolKey);
    if (!touched) continue;
    if (match.isNew) {
      const b = box(idOf(node.symbolKey), node, null);
      added.push({ ...b, node: toMapNode(b, node) });
    } else if (match.bodyChanged) {
      changedBoxes.push(box(match.id, node, stored.get(match.id) ?? null));
    }
  }
  const removed = deletedIds.filter((id) => inChange(stored.get(id)!.file_path as string | null)).map((id) => box(id, null, stored.get(id)!));

  // ---- arrows ----
  const addedIds = new Set(added.map((b) => b.id));
  const removedIds = new Set(removed.map((b) => b.id));
  const relevant = (from: string, to: string) =>
    addedIds.has(from) || addedIds.has(to) || removedIds.has(from) || removedIds.has(to) ||
    inChange((stored.get(from)?.file_path as string | null | undefined) ?? map.graph.nodes.get(keyOf.get(from) ?? '')?.filePath ?? null);
  const arrow = (a: Omit<DiffArrow, 'id' | 'fromKey' | 'toKey' | 'from' | 'to'>): DiffArrow => ({
    ...a,
    id: `change-edge:${a.fromId}>${a.toId}:${a.kind}`,
    fromKey: keyOf.get(a.fromId) ?? '',
    toKey: keyOf.get(a.toId) ?? '',
    from: nameOf.get(a.fromId) ?? a.fromId,
    to: nameOf.get(a.toId) ?? a.toId,
  });

  const fresh = new Map<string, DiffArrow>();
  for (const e of map.graph.edges) {
    const fromId = idOf(e.from);
    const toId = idOf(e.to);
    fresh.set(`${fromId}>${toId}`, arrow({ fromId, toId, kind: e.kind, callText: e.callText, callLine: e.callLine, access: e.access ?? null }));
  }
  for (const c of map.frontend.calls) {
    if (!c.route || !map.graph.nodes.has(c.from) || !map.graph.nodes.has(c.route)) continue;
    const fromId = idOf(c.from);
    const toId = idOf(c.route);
    fresh.set(`${fromId}>${toId}`, arrow({ fromId, toId, kind: 'http', callText: c.trigger.label, callLine: c.callLine }));
  }

  const edgeRows = db.all(
    'SELECT from_node_id, to_node_id, kind, call_text, call_line, access, resolved_by, source FROM edges WHERE project_id = ?',
    [projectId],
  ) as Row[];
  const callRows = db.all(
    `SELECT from_node_id, route_node_id AS to_node_id, 'http' AS kind, action_label AS call_text, call_line, match
     FROM frontend_calls WHERE project_id = ? AND route_node_id IS NOT NULL`,
    [projectId],
  ) as Row[];
  const known = new Set([...edgeRows, ...callRows].map((r) => `${r.from_node_id}>${r.to_node_id}`));
  const arrowsAdded = [...fresh].filter(([pair, a]) => !known.has(pair) && relevant(a.fromId, a.toId)).map(([, a]) => a);
  // Arrows the AI or VS Code's go-to-definition found aren't in a fresh parse, so their absence means nothing.
  const comparable = [
    ...edgeRows.filter((r) => r.source === 'parser' && r.resolved_by !== 'definition_provider'),
    ...callRows.filter((r) => r.match === 'exact'),
  ];
  const arrowsRemoved = new Map<string, DiffArrow>();
  for (const r of comparable) {
    const fromId = String(r.from_node_id);
    const toId = String(r.to_node_id);
    const pair = `${fromId}>${toId}`;
    if (fresh.has(pair) || !relevant(fromId, toId)) continue;
    arrowsRemoved.set(
      pair,
      arrow({ fromId, toId, kind: String(r.kind) as DiffArrow['kind'], callText: r.call_text as string | null, callLine: r.call_line as number | null }),
    );
  }

  // ---- what the agent added by hand, while it still holds ----
  const diff: MapDiff = { added, changed: changedBoxes, removed, arrowsAdded, arrowsRemoved: [...arrowsRemoved.values()], impact: [] };
  for (const old of [...(previous?.added ?? []), ...(previous?.changed ?? [])]) {
    if (!old.description) continue;
    const now = [...diff.added, ...diff.changed].find((b) => b.key === old.key);
    if (now && now.bodyHash === old.bodyHash) describeBox(now, old.description, old.inputs ?? null, old.outputs ?? null);
  }
  for (const link of previous?.arrowsAdded.filter((a) => a.inferred) ?? []) {
    const from = map.graph.nodes.get(link.fromKey);
    if (!from?.filePath || !map.graph.nodes.has(link.toKey) || !link.callText || !link.callLine) continue;
    if (!(await textNearLine(root, from.filePath, link.callLine, link.callText))) continue;
    diff.arrowsAdded.push({ ...link, fromId: idOf(link.fromKey), toId: idOf(link.toKey) });
  }

  diff.impact = upstream([...changedBoxes, ...removed].map((b) => b.id), [...edgeRows, ...callRows]);
  return diff;
}

export function describeBox(box: DiffBox, description: string, inputs: DiffBox['inputs'], outputs: DiffBox['outputs']): void {
  box.description = description;
  box.inputs = inputs;
  box.outputs = outputs;
  if (box.node) box.node = { ...box.node, description, descriptionStatus: 'done' };
}

/** Every box that reaches one of these, up to the routes and screens. */
function upstream(ids: string[], edges: Row[]): string[] {
  const callers = new Map<string, string[]>();
  for (const e of edges) {
    const to = String(e.to_node_id);
    callers.set(to, [...(callers.get(to) ?? []), String(e.from_node_id)]);
  }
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

/**
 * After Apply, once the map has been updated from the applied files: saves the agent's descriptions on
 * the boxes whose code is still what it described, and its added links.
 */
export function saveToMap(store: Store, projectId: string, diff: MapDiff, at: string): void {
  const db = store.sql;
  for (const box of [...diff.added, ...diff.changed]) {
    if (!box.description) continue;
    db.run(
      `UPDATE nodes SET description = ?, inputs_desc_json = ?, outputs_desc_json = ?, description_body_hash = body_hash,
         description_status = 'done', stale_reason = NULL, description_by = 'agent', updated_at = ?
       WHERE project_id = ? AND symbol_key = ? AND body_hash IS ?`,
      [box.description, box.inputs ? JSON.stringify(box.inputs) : null, box.outputs ? JSON.stringify(box.outputs) : null, at, projectId, box.key, box.bodyHash],
    );
  }
  let linked = false;
  for (const link of diff.arrowsAdded.filter((a) => a.inferred)) {
    const node = (key: string) => db.get('SELECT id, body_hash FROM nodes WHERE project_id = ? AND symbol_key = ?', [projectId, key]) as Row | null;
    const from = node(link.fromKey);
    const to = node(link.toKey);
    if (!from || !to || !link.callText) continue;
    // The key remembers the caller's code: the map keeps the arrow until that code changes.
    db.run(
      `INSERT OR IGNORE INTO edges (id, edge_key, project_id, from_node_id, to_node_id, kind, seq, call_line, call_text, args_json,
         resolved_by, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'call', 0, ?, ?, '[]', 'llm', 'llm_inferred', ?, ?)`,
      [randomUUID(), `${AGENT_EDGE}${from.id}→${to.id}@${from.body_hash}`, projectId, String(from.id), String(to.id), link.callLine, link.callText, at, at],
    );
    // If it's a call the parser listed as unresolved, gap fill needn't ask about it.
    db.run("UPDATE unresolved_calls SET status = 'resolved' WHERE from_node_id = ? AND call_text = ?", [String(from.id), link.callText]);
    linked = true;
  }
  if (linked) store.refreshAnalysis(projectId);
}
