// Read-only queries behind the map, the Inspector and the routes list (spec §3b map.*, node.*, search.*).
import type { Database } from 'node-sqlite3-wasm';
import type {
  DescriptionStatus,
  EdgeKind,
  FeatureGroup,
  FlowInfo,
  FrontendCallView,
  FrontendDetail,
  GroupsOverview,
  MapEdge,
  MapGraph,
  MapNode,
  NodeDetail,
  NodeKind,
  NodeLink,
  ScreenLink,
  SearchHit,
} from '../../shared/protocol';

type Row = Record<string, string | number | bigint | Uint8Array | null>;

const NODE_COLUMNS = `n.id, n.project_id, n.kind, n.layer, n.name, n.http_method, n.route_path, n.route_path_resolved, n.start_line,
  n.end_line, n.signature, n.params_json, n.returns_type, n.throws_json, n.is_async, n.is_exported, n.scc_id,
  n.description, n.description_status, n.source, n.feature_group_id, n.inputs_desc_json, n.outputs_desc_json, f.path AS file_path,
  n.frontend_app, n.screen_names_json, n.screen_source, n.frontend_reachable,
  (SELECT COUNT(*) FROM unresolved_calls u WHERE u.from_node_id = n.id AND u.status = 'open') AS unresolved_count`;

const EDGE_COLUMNS = `e.id, e.from_node_id, e.to_node_id, e.kind, e.seq, e.call_line, e.call_text,
  e.is_async_fire_and_forget, e.is_back_edge, e.source, e.trigger_json`;

/** Frontend boxes and arrows: the Screens view's, kept out of the backend views (spec §4e step 11). */
const FRONTEND_KINDS = new Set<NodeKind>(['screen', 'component', 'app', 'ui_helper']);
const FRONTEND_EDGES = new Set<EdgeKind>(['renders', 'navigates', 'http']);
const MISSING_ID = 'missing-route';

const CALL_COLUMNS = `c.id, c.from_node_id, c.route_node_id, c.external_node_id, c.trigger_kind, c.trigger_key, c.action_label,
  c.action_label_llm, c.method, c.path_pattern, c.path_as_written, c.match, c.via_json, c.evidence_file, c.evidence_line,
  fr.name AS from_name, fr.kind AS from_kind, rt.name AS route_name, ex.name AS external_name`;
const CALL_JOINS = `FROM frontend_calls c JOIN nodes fr ON fr.id = c.from_node_id
  LEFT JOIN nodes rt ON rt.id = c.route_node_id LEFT JOIN nodes ex ON ex.id = c.external_node_id`;

export interface FileLocation {
  filePath: string;
  startLine: number;
  endLine: number;
  contentHash: string | null;
}

export class MapReader {
  constructor(private readonly db: Database) {}

  /**
   * Every backend node and edge, one route's flow, one feature group (plus the boxes it calls elsewhere),
   * the Screens view, or one screen end to end.
   */
  graph(
    projectId: string,
    routeId: string | null,
    groupId: string | null = null,
    frontend: { view?: 'screens' | null; screenId?: string | null } = {},
  ): MapGraph {
    const groups = this.groups(projectId).groups;
    const base = { routeId: null, groupId: null, contextNodeIds: [] as string[], groups };
    if (frontend.screenId) return { ...base, ...this.screenGraph(projectId, frontend.screenId), screenView: frontend.screenId };
    if (frontend.view === 'screens') return { ...base, ...this.screensGraph(projectId), screenView: 'screens' };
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
      return { ...base, nodes: this.decorate(projectId, this.nodesById([...ids])), edges, routeId };
    }
    const nodes = this.decorate(
      projectId,
      (this.db.all(`SELECT ${NODE_COLUMNS} FROM nodes n LEFT JOIN files f ON f.id = n.file_id WHERE n.project_id = ?`, [projectId]) as Row[])
        .map(toNode)
        .filter((n) => !FRONTEND_KINDS.has(n.kind)),
    );
    const backend = new Set(nodes.map((n) => n.id));
    const edges = (this.db.all(`SELECT ${EDGE_COLUMNS} FROM edges e WHERE e.project_id = ?`, [projectId]) as Row[])
      .map(toEdge)
      .filter((e) => !FRONTEND_EDGES.has(e.kind) && backend.has(e.from) && backend.has(e.to));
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

  // ---- frontend (spec §4e step 11) ----

  /** Screens, their components, and one arrow per backend call to the route that answers it. */
  private screensGraph(projectId: string): Pick<MapGraph, 'nodes' | 'edges'> {
    const boxes = (this.db.all(
      `SELECT ${NODE_COLUMNS} FROM nodes n LEFT JOIN files f ON f.id = n.file_id
       WHERE n.project_id = ? AND n.kind IN ('screen', 'component', 'app')`,
      [projectId],
    ) as Row[]).map(toNode);
    const ids = new Set(boxes.map((b) => b.id));
    const edges = (this.db.all(
      `SELECT ${EDGE_COLUMNS} FROM edges e WHERE e.project_id = ? AND e.kind IN ('renders', 'navigates')`,
      [projectId],
    ) as Row[]).map(toEdge).filter((e) => ids.has(e.from) && ids.has(e.to));
    const calls = this.callRows(`WHERE c.project_id = ?`, [projectId]);
    return this.withCallArrows(projectId, boxes, edges, calls);
  }

  /** One screen end to end: it, the components it shows, the routes they call, and each route's flow. */
  private screenGraph(projectId: string, screenId: string): Pick<MapGraph, 'nodes' | 'edges'> {
    const tree = this.componentTree(projectId, screenId);
    const boxes = this.nodesById([...tree]);
    const renders = (this.db.all(
      `SELECT ${EDGE_COLUMNS} FROM edges e WHERE e.project_id = ? AND e.kind = 'renders'`,
      [projectId],
    ) as Row[]).map(toEdge).filter((e) => tree.has(e.from) && tree.has(e.to));
    const calls = this.callRows(`WHERE c.project_id = ?`, [projectId]).filter((c) => tree.has(String(c.from_node_id)));
    const graph = this.withCallArrows(projectId, boxes, renders, calls);
    // The backend behind each route it calls.
    const routeIds = [...new Set(calls.map((c) => str(c.route_node_id)).filter((x): x is string => Boolean(x)))];
    const have = new Set(graph.nodes.map((n) => n.id));
    const more = new Set<string>();
    for (const routeId of routeIds) {
      const flowEdges = (this.db.all(
        `SELECT DISTINCT ${EDGE_COLUMNS} FROM flow_steps fs JOIN edges e ON e.id = fs.edge_id WHERE fs.flow_id = ?`,
        [routeId],
      ) as Row[]).map(toEdge);
      for (const e of flowEdges) {
        if (graph.edges.some((x) => x.id === e.id)) continue;
        graph.edges.push(e);
        for (const id of [e.from, e.to]) if (!have.has(id)) more.add(id);
      }
    }
    if (more.size) graph.nodes.push(...this.decorate(projectId, this.nodesById([...more])));
    return graph;
  }

  /** Adds the route, service and "No matching route" boxes, and one arrow per call. */
  private withCallArrows(projectId: string, boxes: MapNode[], edges: MapEdge[], calls: Row[]): Pick<MapGraph, 'nodes' | 'edges'> {
    const targetIds = new Set<string>();
    let missing = false;
    const arrows: MapEdge[] = calls.map((c, i) => {
      const to = str(c.route_node_id) ?? str(c.external_node_id) ?? MISSING_ID;
      if (to === MISSING_ID) missing = true;
      else targetIds.add(to);
      const match = String(c.match) as MapEdge['match'];
      return {
        id: String(c.id),
        from: String(c.from_node_id),
        to,
        kind: 'http',
        seq: i + 1,
        callLine: num(c.evidence_line),
        callText: [str(c.method), str(c.path_pattern) ?? str(c.path_as_written)].filter(Boolean).join(' ') || null,
        fireAndForget: false,
        isBackEdge: false,
        source: match === 'inferred' ? 'llm_inferred' : 'parser',
        label: String(c.trigger_kind) === 'open' ? null : str(c.action_label_llm) ?? String(c.action_label),
        match,
      };
    });
    const have = new Set(boxes.map((b) => b.id));
    const targets = this.decorate(projectId, this.nodesById([...targetIds].filter((id) => !have.has(id))));
    const nodes = [...this.decorate(projectId, boxes), ...targets];
    if (missing) nodes.push(missingNode());
    // Several calls between the same two boxes for the same action would draw as one thick bundle: keep one each.
    const seen = new Set<string>();
    const unique = arrows.filter((a) => {
      const k = `${a.from}|${a.to}|${a.label ?? ''}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    return { nodes, edges: [...edges, ...unique] };
  }

  /** A screen (or component) and every component under it. */
  private componentTree(projectId: string, rootId: string): Set<string> {
    const renders = this.rendersMap(projectId);
    const tree = new Set<string>([rootId]);
    const stack = [rootId];
    while (stack.length) {
      for (const c of renders.get(stack.pop()!) ?? []) {
        if (tree.has(c)) continue;
        tree.add(c);
        stack.push(c);
      }
    }
    return tree;
  }

  private rendersMap(projectId: string): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const r of this.db.all("SELECT from_node_id, to_node_id FROM edges WHERE project_id = ? AND kind = 'renders'", [projectId]) as Row[]) {
      const from = String(r.from_node_id);
      out.set(from, [...(out.get(from) ?? []), String(r.to_node_id)]);
    }
    return out;
  }

  /** For each component, the screens that show it, directly or inside other components. */
  private screensShowing(projectId: string): Map<string, { id: string; name: string }[]> {
    const renders = this.rendersMap(projectId);
    const screens = this.db.all("SELECT id, name FROM nodes WHERE project_id = ? AND kind = 'screen' ORDER BY name", [projectId]) as Row[];
    const out = new Map<string, { id: string; name: string }[]>();
    for (const s of screens) {
      const id = String(s.id);
      const seen = new Set<string>([id]);
      const stack = [id];
      while (stack.length) {
        for (const c of renders.get(stack.pop()!) ?? []) {
          if (seen.has(c)) continue;
          seen.add(c);
          stack.push(c);
          out.set(c, [...(out.get(c) ?? []), { id, name: String(s.name) }]);
        }
      }
    }
    return out;
  }

  /** Frontend facts on boxes: unused, suggested, how many screens show a component, routes no screen calls. */
  private decorate(projectId: string, nodes: MapNode[]): MapNode[] {
    if (!nodes.some((n) => FRONTEND_KINDS.has(n.kind) || n.kind === 'route')) return nodes;
    const hasFrontend = this.hasFrontend(projectId);
    if (!hasFrontend) return nodes;
    const called = new Set(
      (this.db.all('SELECT DISTINCT route_node_id FROM frontend_calls WHERE project_id = ? AND route_node_id IS NOT NULL', [projectId]) as Row[]).map((r) =>
        String(r.route_node_id),
      ),
    );
    const showing = nodes.some((n) => n.kind === 'component') ? this.screensShowing(projectId) : new Map();
    return nodes.map((n) => {
      // Commands are run by the user, never called by a screen.
      if (n.kind === 'route') return { ...n, notCalledByApp: n.httpMethod !== 'CMD' && !called.has(n.id) };
      if (n.kind === 'component') return { ...n, usedOnScreens: showing.get(n.id)?.length ?? 0 };
      return n;
    });
  }

  private hasFrontend(projectId: string): boolean {
    const row = this.db.get("SELECT COUNT(*) AS n FROM nodes WHERE project_id = ? AND kind IN ('screen', 'app')", [projectId]) as Row | null;
    return Number(row?.n ?? 0) > 0;
  }

  private callRows(where: string, params: (string | number)[]): Row[] {
    return this.db.all(`SELECT ${CALL_COLUMNS} ${CALL_JOINS} ${where} ORDER BY c.trigger_kind DESC, c.call_line, c.evidence_line`, params) as Row[];
  }

  private callView(r: Row, names: Map<string, string>, componentName: string | null = null, fromOverride?: { id: string; name: string }): FrontendCallView {
    const via = parseJson<string[]>(r.via_json) ?? [];
    return {
      id: String(r.id),
      fromId: fromOverride?.id ?? String(r.from_node_id),
      fromName: fromOverride?.name ?? String(r.from_name),
      componentName,
      triggerKind: String(r.trigger_kind) as 'open' | 'action',
      triggerKey: String(r.trigger_key),
      label: String(r.trigger_kind) === 'open' ? 'On open' : str(r.action_label_llm) ?? String(r.action_label),
      method: str(r.method),
      path: str(r.path_pattern) ?? str(r.path_as_written),
      routeId: str(r.route_node_id),
      routeName: str(r.route_name),
      externalName: str(r.external_name),
      match: String(r.match) as FrontendCallView['match'],
      via: via.map((id) => ({ id, name: names.get(id) ?? '?' })),
      evidenceFile: str(r.evidence_file),
      evidenceLine: num(r.evidence_line),
    };
  }

  private namesOf(rows: Row[]): Map<string, string> {
    const ids = new Set<string>();
    for (const r of rows) for (const id of parseJson<string[]>(r.via_json) ?? []) ids.add(id);
    const names = new Map<string, string>();
    for (const n of this.nodesById([...ids])) names.set(n.id, n.name);
    return names;
  }

  /** A screen's, component's or App-wide's calls and links (the Inspector). */
  private frontendDetail(projectId: string, node: MapNode): FrontendDetail {
    let rows: { row: Row; componentName: string | null }[];
    const tree = node.kind === 'screen' ? this.componentTree(projectId, node.id) : new Set([node.id]);
    const listens = [...tree].flatMap((id) =>
      (this.db.all(
        'SELECT l.name, l.file, l.line, n.name AS from_name FROM frontend_listens l JOIN nodes n ON n.id = l.from_node_id WHERE l.from_node_id = ? ORDER BY l.name',
        [id],
      ) as Row[]).map((r) => ({ name: String(r.name), file: str(r.file), line: num(r.line), componentName: id === node.id ? null : String(r.from_name) })),
    );
    if (node.kind === 'screen') {
      rows = this.callRows('WHERE c.project_id = ?', [projectId])
        .filter((r) => tree.has(String(r.from_node_id)))
        .map((r) => ({ row: r, componentName: String(r.from_node_id) === node.id ? null : String(r.from_name) }));
    } else rows = this.callRows('WHERE c.from_node_id = ?', [node.id]).map((r) => ({ row: r, componentName: null }));
    const names = this.namesOf(rows.map((r) => r.row));
    const links = (dir: 'in' | 'out', kind: 'renders' | 'navigates'): ScreenLink[] =>
      (this.db.all(
        `SELECT DISTINCT o.id, o.name, o.kind, e.trigger_json FROM edges e JOIN nodes o ON o.id = ${dir === 'in' ? 'e.from_node_id' : 'e.to_node_id'}
         WHERE ${dir === 'in' ? 'e.to_node_id' : 'e.from_node_id'} = ? AND e.kind = ? ORDER BY o.name`,
        [node.id, kind],
      ) as Row[]).map((r) => ({
        nodeId: String(r.id),
        name: String(r.name),
        kind: String(r.kind) as NodeKind,
        label: parseJson<{ label: string }>(r.trigger_json)?.label ?? null,
      }));
    return {
      calls: rows.map(({ row, componentName }) => this.callView(row, names, componentName)),
      shows: links('out', 'renders'),
      shownBy: links('in', 'renders'),
      opens: dedupeLinks(links('out', 'navigates')),
      openedBy: dedupeLinks(links('in', 'navigates')),
      listens,
    };
  }

  /** The screens that call a route, with the component the call is made in, if any. */
  private usedBy(projectId: string, routeId: string): FrontendCallView[] {
    const rows = this.callRows('WHERE c.route_node_id = ?', [routeId]);
    if (!rows.length) return [];
    const names = this.namesOf(rows);
    const showing = this.screensShowing(projectId);
    const out: FrontendCallView[] = [];
    for (const r of rows) {
      if (String(r.from_kind) === 'component') {
        const screens = showing.get(String(r.from_node_id)) ?? [];
        if (!screens.length) out.push(this.callView(r, names));
        for (const s of screens) out.push(this.callView(r, names, String(r.from_name), s));
      } else out.push(this.callView(r, names));
    }
    return out.sort((a, b) => a.fromName.localeCompare(b.fromName));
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
    return { groups, links, ...this.screenGroupLinks(projectId) };
  }

  /**
   * The Groups view's left side: each screen (and App-wide), and how many of its backend calls land
   * in each group. A call made inside a component counts for every screen that shows the component.
   */
  private screenGroupLinks(projectId: string): Pick<GroupsOverview, 'screens' | 'screenLinks'> {
    const boxes = this.db.all(
      "SELECT id, name, kind, description FROM nodes WHERE project_id = ? AND kind IN ('screen', 'app') ORDER BY kind DESC, name",
      [projectId],
    ) as Row[];
    if (!boxes.length) return { screens: [], screenLinks: [] };
    // Each call, by the box it's made from, and the group of the route it reaches.
    const callsFrom = new Map<string, { id: string; group: string | null }[]>();
    for (const r of this.db.all(
      // Every call counts on the box; only calls that reach a grouped route make an arrow.
      `SELECT c.id, c.from_node_id, rt.feature_group_id FROM frontend_calls c LEFT JOIN nodes rt ON rt.id = c.route_node_id
       WHERE c.project_id = ?`,
      [projectId],
    ) as Row[]) {
      const from = String(r.from_node_id);
      callsFrom.set(from, [...(callsFrom.get(from) ?? []), { id: String(r.id), group: str(r.feature_group_id) }]);
    }
    const screens: GroupsOverview['screens'] = [];
    const counts = new Map<string, number>();
    for (const b of boxes) {
      const id = String(b.id);
      const tree = String(b.kind) === 'screen' ? this.componentTree(projectId, id) : new Set([id]);
      const calls = [...tree].flatMap((t) => callsFrom.get(t) ?? []);
      screens.push({ id, name: String(b.name), kind: String(b.kind) as 'screen' | 'app', description: str(b.description), calls: calls.length });
      for (const c of calls) {
        if (!c.group) continue;
        const key = `${id}|${c.group}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    const screenLinks = [...counts].map(([key, calls]) => {
      const [from, to] = key.split('|');
      return { from, to, calls };
    });
    return { screens, screenLinks };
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
    const projectId = String(row.project_id ?? '');
    const node = this.decorate(projectId, [toNode(row)])[0];
    const isBox = node.kind === 'screen' || node.kind === 'component' || node.kind === 'app';
    // Frontend arrows have their own sections; callers and callees stay calls.
    const plain = (links: NodeLink[]) => links.filter((l) => l.edgeKind !== 'renders' && l.edgeKind !== 'navigates');
    return {
      node: {
        ...node,
        throws: parseJson(row.throws_json),
        isExported: Number(row.is_exported) === 1,
        inputsDesc: parseJson(row.inputs_desc_json),
        outputsDesc: parseJson(row.outputs_desc_json),
      },
      group: node.groupId ? this.groups(projectId).groups.find((g) => g.id === node.groupId) ?? null : null,
      callers: plain(link('in')).filter((l) => !(node.kind === 'route' && l.edgeKind === 'http')),
      callees: plain(link('out')),
      flows,
      unresolved,
      cycleMembers,
      frontend: isBox ? this.frontendDetail(projectId, node) : null,
      usedBy: node.kind === 'route' ? this.usedBy(projectId, node.id) : [],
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
       WHERE n.project_id = ? AND n.kind != 'ui_helper'
         AND (n.name LIKE ? ESCAPE '\\' OR n.symbol_key LIKE ? ESCAPE '\\' OR n.route_path LIKE ? ESCAPE '\\')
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
      "SELECT COUNT(*) AS n FROM nodes WHERE project_id = ? AND description_status != 'done' AND kind NOT IN ('db', 'external', 'ui_helper')",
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
    frontendApp: str(r.frontend_app),
    screenNames: parseJson(r.screen_names_json),
    suggested: r.screen_source === 'suggested',
    unused: r.frontend_reachable !== null && r.frontend_reachable !== undefined && Number(r.frontend_reachable) === 0,
  };
}

function toEdge(r: Row): MapEdge {
  const trigger = parseJson<{ kind: string; label: string }>(r.trigger_json);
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
    label: trigger ? (trigger.kind === 'open' ? null : trigger.label) : null,
  };
}

/** The "No matching route" marker the Screens view draws unmatched calls to. */
function missingNode(): MapNode {
  return {
    id: MISSING_ID,
    kind: 'missing',
    layer: 3,
    name: 'No matching route',
    filePath: null,
    startLine: null,
    endLine: null,
    httpMethod: null,
    routePath: null,
    routePathResolved: null,
    signature: null,
    params: null,
    returnsType: null,
    isAsync: false,
    sccId: null,
    description: 'The app calls these paths, but no backend route matches them: a typo, an old endpoint, or one still to be built.',
    descriptionStatus: 'done',
    source: 'parser',
    unresolvedCount: 0,
    groupId: null,
  };
}

/** A screen opened from several places: one link, with the first label. */
function dedupeLinks(links: ScreenLink[]): ScreenLink[] {
  const seen = new Set<string>();
  return links.filter((l) => (seen.has(l.nodeId) ? false : (seen.add(l.nodeId), true)));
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
