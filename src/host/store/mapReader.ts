// Read-only queries behind the map, the Inspector and the routes list (spec §3b map.*, node.*, search.*).
import type { Database } from 'node-sqlite3-wasm';
import type {
  DescriptionStatus,
  EdgeKind,
  FeatureGroup,
  FlowInfo,
  GroupsOverview,
  MapEdge,
  MapGraph,
  MapNode,
  NodeDetail,
  NodeKind,
  NodeLink,
  SearchHit,
} from '../../shared/protocol';

type Row = Record<string, string | number | bigint | Uint8Array | null>;

const NODE_COLUMNS = `n.id, n.project_id, n.kind, n.layer, n.name, n.http_method, n.route_path, n.route_path_resolved, n.start_line,
  n.end_line, n.signature, n.params_json, n.returns_type, n.throws_json, n.is_async, n.is_exported, n.scc_id,
  n.description, n.description_status, n.source, n.feature_group_id, n.inputs_desc_json, n.outputs_desc_json, f.path AS file_path,
  (SELECT COUNT(*) FROM unresolved_calls u WHERE u.from_node_id = n.id AND u.status = 'open') AS unresolved_count`;

const EDGE_COLUMNS = `e.id, e.from_node_id, e.to_node_id, e.kind, e.seq, e.call_line, e.call_text,
  e.is_async_fire_and_forget, e.is_back_edge, e.source`;

export interface FileLocation {
  filePath: string;
  startLine: number;
  endLine: number;
  contentHash: string | null;
}

export class MapReader {
  constructor(private readonly db: Database) {}

  /** Every node and edge, one route's flow, or one feature group (plus the boxes it calls elsewhere). */
  graph(projectId: string, routeId: string | null, groupId: string | null = null): MapGraph {
    const groups = this.groups(projectId).groups;
    const base = { routeId: null, groupId: null, contextNodeIds: [] as string[], groups };
    if (routeId) {
      const edges = (this.db.all(
        `SELECT DISTINCT ${EDGE_COLUMNS} FROM flow_steps fs JOIN edges e ON e.id = fs.edge_id WHERE fs.flow_id = ?`,
        [routeId],
      ) as Row[]).map(toEdge);
      const ids = new Set<string>([routeId]);
      for (const e of edges) {
        ids.add(e.from);
        ids.add(e.to);
      }
      return { ...base, nodes: this.nodesById([...ids]), edges, routeId };
    }
    const nodes = (this.db.all(`SELECT ${NODE_COLUMNS} FROM nodes n LEFT JOIN files f ON f.id = n.file_id WHERE n.project_id = ?`, [projectId]) as Row[]).map(toNode);
    const edges = (this.db.all(`SELECT ${EDGE_COLUMNS} FROM edges e WHERE e.project_id = ?`, [projectId]) as Row[]).map(toEdge);
    if (!groupId) return { ...base, nodes, edges };
    // A group: its members, plus what they call outside it (other groups, databases, services).
    const members = new Set(nodes.filter((n) => n.groupId === groupId).map((n) => n.id));
    const context = new Set<string>();
    for (const e of edges) if (members.has(e.from) && !members.has(e.to)) context.add(e.to);
    const keep = new Set([...members, ...context]);
    return {
      ...base,
      groupId,
      nodes: nodes.filter((n) => keep.has(n.id)),
      edges: edges.filter((e) => members.has(e.from) && keep.has(e.to)),
      contextNodeIds: [...context],
    };
  }

  /** The feature groups, with sizes and the calls between them (the map's Groups view). */
  groups(projectId: string): GroupsOverview {
    const rows = this.db.all(
      `SELECT g.id, g.name, g.description, g.kind,
              (SELECT COUNT(*) FROM nodes n WHERE n.feature_group_id = g.id AND n.kind = 'route') AS routes,
              (SELECT COUNT(*) FROM nodes n WHERE n.feature_group_id = g.id AND n.kind != 'route') AS others
       FROM feature_groups g WHERE g.project_id = ? ORDER BY g.sort_order, g.name`,
      [projectId],
    ) as Row[];
    // Colour by creation order, so a group keeps its colour when others are added or renamed.
    const colours = new Map(
      (this.db.all('SELECT id FROM feature_groups WHERE project_id = ? ORDER BY created_at, id', [projectId]) as Row[]).map((r, i) => [String(r.id), i]),
    );
    const groups: FeatureGroup[] = rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: str(r.description),
      kind: String(r.kind) as FeatureGroup['kind'],
      color: colours.get(String(r.id)) ?? 0,
      routeCount: Number(r.routes),
      nodeCount: Number(r.others),
    }));
    const links = (this.db.all(
      `SELECT a.feature_group_id AS from_g, b.feature_group_id AS to_g, COUNT(*) AS calls
       FROM edges e JOIN nodes a ON a.id = e.from_node_id JOIN nodes b ON b.id = e.to_node_id
       WHERE e.project_id = ? AND a.feature_group_id IS NOT NULL AND b.feature_group_id IS NOT NULL
         AND a.feature_group_id != b.feature_group_id
       GROUP BY a.feature_group_id, b.feature_group_id`,
      [projectId],
    ) as Row[]).map((r) => ({ from: String(r.from_g), to: String(r.to_g), calls: Number(r.calls) }));
    return { groups, links };
  }

  flow(routeId: string): FlowInfo | null {
    const flow = this.db.get(
      `SELECT f.id, f.summary, f.summary_status, n.name FROM flows f JOIN nodes n ON n.id = f.route_node_id WHERE f.id = ?`,
      [routeId],
    ) as Row | null;
    if (!flow) return null;
    const steps = (this.db.all(
      `SELECT fs.step_order, fs.depth, e.id AS edge_id, e.from_node_id, e.to_node_id, e.kind, e.call_text, e.call_line,
              e.is_async_fire_and_forget, e.is_back_edge, e.data_desc, t.name AS to_name, t.kind AS to_kind,
              t.description AS to_description, t.start_line AS to_start_line, tf.path AS to_file_path
       FROM flow_steps fs JOIN edges e ON e.id = fs.edge_id JOIN nodes t ON t.id = e.to_node_id
       LEFT JOIN files tf ON tf.id = t.file_id
       WHERE fs.flow_id = ? ORDER BY fs.step_order`,
      [routeId],
    ) as Row[]).map((r) => ({
      order: Number(r.step_order),
      depth: Number(r.depth),
      edgeId: String(r.edge_id),
      fromId: String(r.from_node_id),
      toId: String(r.to_node_id),
      toName: String(r.to_name),
      toKind: String(r.to_kind) as NodeKind,
      toDescription: str(r.to_description),
      toFilePath: str(r.to_file_path),
      toStartLine: num(r.to_start_line),
      dataDesc: str(r.data_desc),
      edgeKind: String(r.kind) as EdgeKind,
      callText: str(r.call_text),
      callLine: num(r.call_line),
      fireAndForget: Number(r.is_async_fire_and_forget) === 1,
      isBackEdge: Number(r.is_back_edge) === 1,
    }));
    return {
      routeId,
      name: String(flow.name),
      summary: str(flow.summary),
      summaryStatus: String(flow.summary_status) as FlowInfo['summaryStatus'],
      steps,
    };
  }

  node(nodeId: string): NodeDetail | null {
    const row = this.db.get(`SELECT ${NODE_COLUMNS} FROM nodes n LEFT JOIN files f ON f.id = n.file_id WHERE n.id = ?`, [nodeId]) as Row | null;
    if (!row) return null;
    const link = (dir: 'in' | 'out') =>
      (this.db.all(
        `SELECT e.id AS edge_id, e.kind AS edge_kind, e.call_text, e.call_line, e.is_async_fire_and_forget, e.data_desc,
                e.source, o.id AS node_id, o.name, o.kind
         FROM edges e JOIN nodes o ON o.id = ${dir === 'in' ? 'e.from_node_id' : 'e.to_node_id'}
         WHERE ${dir === 'in' ? 'e.to_node_id' : 'e.from_node_id'} = ?
         ORDER BY ${dir === 'in' ? 'o.name' : 'e.seq'}`,
        [nodeId],
      ) as Row[]).map(
        (r): NodeLink => ({
          edgeId: String(r.edge_id),
          nodeId: String(r.node_id),
          name: String(r.name),
          kind: String(r.kind) as NodeKind,
          edgeKind: String(r.edge_kind) as EdgeKind,
          callText: str(r.call_text),
          callLine: num(r.call_line),
          fireAndForget: Number(r.is_async_fire_and_forget) === 1,
          dataDesc: str(r.data_desc),
          source: String(r.source) as NodeLink['source'],
        }),
      );
    const flows = (this.db.all(
      `SELECT DISTINCT r.id, r.name FROM flow_steps fs
       JOIN edges e ON e.id = fs.edge_id JOIN flows fl ON fl.id = fs.flow_id JOIN nodes r ON r.id = fl.route_node_id
       WHERE e.to_node_id = ? OR fl.route_node_id = ?
       ORDER BY r.route_path, r.http_method`,
      [nodeId, nodeId],
    ) as Row[]).map((r) => ({ routeId: String(r.id), name: String(r.name) }));
    const unresolved = (this.db.all(
      "SELECT call_line, call_text, reason FROM unresolved_calls WHERE from_node_id = ? AND status = 'open' ORDER BY call_line",
      [nodeId],
    ) as Row[]).map((r) => ({ callLine: Number(r.call_line), callText: String(r.call_text), reason: String(r.reason) }));
    const sccId = str(row.scc_id);
    const cycleMembers = sccId
      ? (this.db.all('SELECT id, name FROM nodes WHERE scc_id = ? AND id != ? ORDER BY name', [sccId, nodeId]) as Row[]).map((r) => ({
          id: String(r.id),
          name: String(r.name),
        }))
      : [];
    const node = toNode(row);
    return {
      node: {
        ...node,
        throws: parseJson(row.throws_json),
        isExported: Number(row.is_exported) === 1,
        inputsDesc: parseJson(row.inputs_desc_json),
        outputsDesc: parseJson(row.outputs_desc_json),
      },
      group: node.groupId ? this.groups(String(row.project_id ?? '')).groups.find((g) => g.id === node.groupId) ?? null : null,
      callers: link('in'),
      callees: link('out'),
      flows,
      unresolved,
      cycleMembers,
    };
  }

  /** Where a node's code is, and the file hash at the last scan (to tell if the lines may have moved). */
  location(nodeId: string): FileLocation | null {
    const row = this.db.get(
      `SELECT f.path, f.content_hash, n.start_line, n.end_line FROM nodes n JOIN files f ON f.id = n.file_id WHERE n.id = ?`,
      [nodeId],
    ) as Row | null;
    if (!row || row.start_line === null) return null;
    return {
      filePath: String(row.path),
      startLine: Number(row.start_line),
      endLine: Number(row.end_line ?? row.start_line),
      contentHash: str(row.content_hash),
    };
  }

  /** The innermost function (or route) at a line of a file: for "Reveal on map" from the editor. */
  nodeAt(projectId: string, filePath: string, line: number): string | null {
    const row = this.db.get(
      `SELECT n.id FROM nodes n JOIN files f ON f.id = n.file_id
       WHERE n.project_id = ? AND f.path = ? AND n.start_line <= ? AND n.end_line >= ? AND n.kind != 'route'
       ORDER BY (n.end_line - n.start_line) ASC LIMIT 1`,
      [projectId, filePath, line, line],
    ) as Row | null;
    return row ? String(row.id) : null;
  }

  search(projectId: string, q: string, limit = 30): SearchHit[] {
    const term = q.trim();
    if (!term) return [];
    const like = `%${term.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    return (this.db.all(
      `SELECT n.id, n.name, n.kind, n.start_line, f.path AS file_path FROM nodes n LEFT JOIN files f ON f.id = n.file_id
       WHERE n.project_id = ? AND (n.name LIKE ? ESCAPE '\\' OR n.symbol_key LIKE ? ESCAPE '\\' OR n.route_path LIKE ? ESCAPE '\\')
       ORDER BY CASE WHEN n.name LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END, length(n.name), n.name
       LIMIT ?`,
      [projectId, like, like, like, `${term.replace(/[%_\\]/g, (c) => `\\${c}`)}%`, limit],
    ) as Row[]).map((r) => ({
      id: String(r.id),
      name: String(r.name),
      kind: String(r.kind) as NodeKind,
      filePath: str(r.file_path),
      startLine: num(r.start_line),
    }));
  }

  /**
   * Boxes the Update button would work on: never described, failed, or stale (code changed, a
   * neighbour changed, or the brief was edited). Databases and services are described without an LLM.
   */
  staleCount(projectId: string): number {
    const row = this.db.get(
      "SELECT COUNT(*) AS n FROM nodes WHERE project_id = ? AND description_status != 'done' AND kind NOT IN ('db', 'external')",
      [projectId],
    ) as Row | null;
    return Number(row?.n ?? 0);
  }

  private nodesById(ids: string[]): MapNode[] {
    const out: MapNode[] = [];
    // SQLite limits bound parameters per statement, so query in chunks.
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = this.db.all(
        `SELECT ${NODE_COLUMNS} FROM nodes n LEFT JOIN files f ON f.id = n.file_id WHERE n.id IN (${chunk.map(() => '?').join(',')})`,
        chunk,
      ) as Row[];
      out.push(...rows.map(toNode));
    }
    return out;
  }
}

function toNode(r: Row): MapNode {
  return {
    id: String(r.id),
    kind: String(r.kind) as NodeKind,
    layer: Number(r.layer),
    name: String(r.name),
    filePath: str(r.file_path),
    startLine: num(r.start_line),
    endLine: num(r.end_line),
    httpMethod: str(r.http_method),
    routePath: str(r.route_path),
    routePathResolved: r.route_path_resolved === null ? null : Number(r.route_path_resolved) === 1,
    signature: str(r.signature),
    params: parseJson(r.params_json),
    returnsType: str(r.returns_type),
    isAsync: Number(r.is_async) === 1,
    sccId: str(r.scc_id),
    description: str(r.description),
    descriptionStatus: String(r.description_status) as DescriptionStatus,
    source: String(r.source) as MapNode['source'],
    unresolvedCount: Number(r.unresolved_count ?? 0),
    groupId: str(r.feature_group_id),
  };
}

function toEdge(r: Row): MapEdge {
  return {
    id: String(r.id),
    from: String(r.from_node_id),
    to: String(r.to_node_id),
    kind: String(r.kind) as EdgeKind,
    seq: Number(r.seq),
    callLine: num(r.call_line),
    callText: str(r.call_text),
    fireAndForget: Number(r.is_async_fire_and_forget) === 1,
    isBackEdge: Number(r.is_back_edge) === 1,
    source: String(r.source) as MapEdge['source'],
  };
}

function str(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

function num(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v);
}

function parseJson<T>(v: unknown): T | null {
  if (v === null || v === undefined) return null;
  try {
    return JSON.parse(String(v)) as T;
  } catch {
    return null;
  }
}
