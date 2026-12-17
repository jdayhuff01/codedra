// The agent's map tools (Phase 2 spec §3c): map_search, map_get_node, map_get_flow, map_impact, map_changes.
// They answer from the code map in plain text, so the agent can learn how the app fits together before it reads
// files. No LLM call is involved. The open change's map diff is laid on top: new boxes can be found and
// looked up, and changed or removed ones say so. (`map_add_link` and `map_set_description`, which write to
// that diff, are run by the agent service.)
import type { DiffArrow, DiffBox, FlowInfo, MapDiff, NodeDetail, NodeLink } from '../../shared/protocol';
import { MapReader } from '../store/mapReader';
import { LlmStore } from '../store/llmStore';
import type { Store } from '../store/store';
import type { ToolOutput } from './fileTools';

const MAX_SEARCH_HITS = 25;
const MAX_LINKS = 25;
const MAX_IMPACT_LISTED = 40;
const MAX_SUMMARY_ROUTES = 150;

const err = (content: string): ToolOutput => ({ content: `Error: ${content}`, isError: true });
const ok = (content: string): ToolOutput => ({ content });
const where = (file: string | null, start: number | null, end?: number | null): string =>
  file ? `${file}${start ? `:${start}${end && end !== start ? `-${end}` : ''}` : ''}` : '';
const oneLine = (s: string | null, max = 160): string => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

export class MapTools {
  private readonly reader: MapReader;
  private readonly llm: LlmStore;

  constructor(
    private readonly store: Store,
    private readonly projectId: string,
    /** The open change's map diff, if the agent has edited anything. */
    private readonly changeDiff: () => MapDiff | null = () => null,
  ) {
    this.reader = new MapReader(store.sql);
    this.llm = new LlmStore(store.sql);
  }

  /** A short summary for the system prompt (§2c): feature groups with their routes, and the databases and services. */
  summary(): string {
    const { groups } = this.reader.groups(this.projectId);
    const { routes } = this.store.getOverview(this.projectId);
    const lines: string[] = [];
    let listed = 0;
    const addRoutes = (list: typeof routes) => {
      for (const r of list) {
        if (listed >= MAX_SUMMARY_ROUTES) return;
        lines.push(`  - ${r.method} ${r.path} (id ${r.id})`);
        listed++;
      }
    };
    for (const g of groups) {
      lines.push(`- ${g.name}${g.description ? `: ${oneLine(g.description, 120)}` : ''}`);
      addRoutes(routes.filter((r) => r.groupId === g.id));
    }
    const ungrouped = routes.filter((r) => !groups.some((g) => g.id === r.groupId));
    if (ungrouped.length) {
      lines.push(groups.length ? '- Other routes' : '- Routes');
      addRoutes(ungrouped);
    }
    if (routes.length > listed) lines.push(`(${routes.length - listed} more routes: use map_search)`);

    const stores = this.store.sql.all(
      `SELECT name FROM nodes WHERE project_id = ? AND kind IN ('db', 'external') ORDER BY kind, name LIMIT 60`,
      [this.projectId],
    ) as { name: string }[];
    if (stores.length) lines.push(`Databases, tables and outside services: ${stores.map((r) => r.name).join(', ')}`);
    return lines.length ? lines.join('\n') : '(There is no map for this workspace yet. Use glob, grep and read_file.)';
  }

  // ---- map_search ----

  search(query: string): ToolOutput {
    const words = query.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return err('query is required.');
    const like = (w: string) => `%${w.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    // Every word must appear in the name, key, route path or description.
    const conditions = words.map(
      () => `(n.name LIKE ? ESCAPE '\\' OR n.symbol_key LIKE ? ESCAPE '\\' OR n.route_path LIKE ? ESCAPE '\\' OR n.description LIKE ? ESCAPE '\\')`,
    );
    const params: (string | number)[] = [this.projectId];
    for (const w of words) params.push(like(w), like(w), like(w), like(w));
    const first = words[0].replace(/[%_\\]/g, (c) => `\\${c}`);
    params.push(`${first}%`, `%${first}%`, MAX_SEARCH_HITS);
    const rows = this.store.sql.all(
      `SELECT n.id, n.name, n.kind, n.start_line, n.end_line, n.description, f.path AS file_path
       FROM nodes n LEFT JOIN files f ON f.id = n.file_id
       WHERE n.project_id = ? AND n.kind != 'ui_helper' AND ${conditions.join(' AND ')}
       ORDER BY CASE WHEN n.name LIKE ? ESCAPE '\\' THEN 0 WHEN n.name LIKE ? ESCAPE '\\' THEN 1 ELSE 2 END, length(n.name), n.name
       LIMIT ?`,
      params,
    ) as Record<string, string | number | null>[];
    const fresh = (this.changeDiff()?.added ?? []).filter((b) =>
      words.every((w) => `${b.name} ${b.key} ${b.description ?? ''}`.toLowerCase().includes(w.toLowerCase())),
    );
    if (rows.length === 0 && fresh.length === 0) return ok('No boxes match. Try fewer or different words, or use grep to search the code.');
    const lines = rows.map((r) => {
      const loc = where(r.file_path as string | null, r.start_line as number | null, r.end_line as number | null);
      const desc = oneLine(r.description as string | null);
      return `${r.id} | ${r.kind} | ${r.name}${loc ? ` | ${loc}` : ''}${desc ? `\n    ${desc}` : ''}`;
    });
    const more = rows.length >= MAX_SEARCH_HITS ? `\n(first ${MAX_SEARCH_HITS} shown; use more words to narrow it)` : '';
    const added = fresh.slice(0, MAX_SEARCH_HITS).map((b) => `${b.id} | ${b.kind} | ${b.name}${b.filePath ? ` | ${b.filePath}` : ''} | new in this change`);
    return ok(`${[...added, ...lines].join('\n')}${more}`);
  }

  // ---- map_get_node ----

  getNode(id: string): ToolOutput {
    const diff = this.changeDiff();
    const added = diff?.added.find((b) => b.id === id);
    if (diff && added) return ok(describeAdded(added, diff));
    const d = this.reader.node(id);
    if (!d) return err(`there is no box with the ID ${id}. Use map_search to find boxes.`);
    const state = diff?.removed.some((b) => b.id === id)
      ? '\n\nYour change removes this.'
      : diff?.changed.some((b) => b.id === id)
        ? "\n\nYour change edits this. What's above is from before the edit."
        : '';
    return ok(this.describeNode(d) + state);
  }

  private describeNode(d: NodeDetail): string {
    const n = d.node;
    const out: string[] = [];
    const title = n.kind === 'route' ? `${n.httpMethod ?? ''} ${n.routePath ?? n.name}`.trim() : n.name;
    out.push(`${title} (${n.kind})`);
    const loc = where(n.filePath, n.startLine, n.endLine);
    if (loc) out.push(`Code: ${loc}`);
    if (d.group) out.push(`Feature group: ${d.group.name}`);
    if (n.signature) out.push(`Signature: ${oneLine(n.signature, 240)}`);
    if (n.description) {
      out.push(`Description${n.descriptionStatus === 'done' ? '' : ' (may be out of date)'}: ${n.description}`);
    } else out.push('Description: none yet');
    if (n.inputsDesc?.length) out.push(`Inputs: ${n.inputsDesc.map((i) => `${i.name} (${i.meaning})`).join('; ')}`);
    if (n.outputsDesc?.length) out.push(`Outputs: ${n.outputsDesc.map((i) => `${i.name} (${i.meaning})`).join('; ')}`);
    if (n.throws?.length) out.push(`Raises: ${n.throws.join(', ')}`);

    const links = (title: string, list: NodeLink[]) => {
      if (list.length === 0) return;
      out.push(`${title}:`);
      for (const l of list.slice(0, MAX_LINKS)) {
        const call = l.callText ? ` — \`${oneLine(l.callText, 100)}\`${l.callLine ? ` (line ${l.callLine})` : ''}` : '';
        const data = l.dataDesc ? ` passes ${oneLine(l.dataDesc, 100)}` : '';
        out.push(`  - ${l.name} (${l.kind}, id ${l.nodeId})${call}${data}${l.source === 'llm_inferred' ? ' [inferred]' : ''}`);
      }
      if (list.length > MAX_LINKS) out.push(`  … and ${list.length - MAX_LINKS} more`);
    };
    links('Called by', d.callers);
    links('Calls', d.callees);
    if (d.flows.length) out.push(`Part of the flows of: ${d.flows.slice(0, 12).map((f) => f.name).join('; ')}${d.flows.length > 12 ? ` … and ${d.flows.length - 12} more` : ''}`);
    if (d.usedBy.length) {
      out.push('Called by screens:');
      for (const u of d.usedBy.slice(0, 10)) out.push(`  - ${u.fromName}${u.componentName ? ` (via ${u.componentName})` : ''}: ${u.label}`);
    }
    if (d.unresolved.length) {
      out.push(`Calls the parser could not follow: ${d.unresolved.map((u) => `\`${oneLine(u.callText, 60)}\` (line ${u.callLine})`).join('; ')}`);
    }
    if (d.cycleMembers.length) out.push(`Part of a cycle with: ${d.cycleMembers.map((c) => c.name).join(', ')}`);
    if (d.table) {
      out.push(`Table ${d.table.tableName} (model ${d.table.model}, ${d.table.orm}):`);
      for (const c of d.table.columns.slice(0, 40)) {
        out.push(`  - ${c.name}${c.type ? ` ${c.type}` : ''}${c.primaryKey ? ' PK' : ''}${c.nullable ? '' : ' not null'}${c.unique ? ' unique' : ''}${c.foreignKey ? ` → ${c.foreignKey.table}${c.foreignKey.column ? `.${c.foreignKey.column}` : ''}` : ''}`);
      }
    }
    return out.join('\n');
  }

  // ---- map_get_flow ----

  getFlow(routeId: string): ToolOutput {
    const flow = this.reader.flow(routeId);
    if (!flow) return err(`there is no flow for ${routeId}. A flow belongs to a route; use map_search to find the route's ID.`);
    return ok(this.describeFlow(flow));
  }

  private describeFlow(flow: FlowInfo): string {
    const out = [flow.name];
    if (flow.summary) out.push(`Summary${flow.summaryStatus === 'done' ? '' : ' (may be out of date)'}: ${flow.summary}`);
    if (flow.steps.length === 0) out.push('(no steps: the route calls nothing the parser could follow)');
    for (const s of flow.steps) {
      const pad = '  '.repeat(Math.max(0, s.depth - 1));
      const data = s.dataDesc ? ` — passes ${oneLine(s.dataDesc, 120)}` : '';
      const loc = where(s.toFilePath, s.toStartLine);
      out.push(`${pad}${s.order}. → ${s.toName} (${s.toKind}${s.fireAndForget ? ', not awaited' : ''}${s.isBackEdge ? ', loops back' : ''}${loc ? `, ${loc}` : ''}, id ${s.toId})${data}`);
      if (s.toDescription) out.push(`${pad}     ${oneLine(s.toDescription)}`);
    }
    return out.join('\n');
  }

  // ---- map_impact ----

  /**
   * What a change to a box could affect: every caller up to the routes and screens, its direct callees, the
   * database tables it reads or writes, and the flows it is part of (the same impact set as the Phase 1 impact review).
   */
  impact(id: string): ToolOutput {
    const detail = this.reader.node(id);
    if (!detail) return err(`there is no box with the ID ${id}. Use map_search to find boxes.`);
    const summaries = this.llm.nodeSummaries(this.projectId);
    const edges = this.llm.edges(this.projectId).filter((e) => !e.isBackEdge);
    const callersOf = new Map<string, string[]>();
    for (const e of edges) callersOf.set(e.to, [...(callersOf.get(e.to) ?? []), e.from]);

    // Callers, breadth first so each is listed at its nearest distance.
    const callers: { id: string; distance: number }[] = [];
    const seen = new Set([id]);
    let frontier = [id];
    for (let distance = 1; frontier.length > 0; distance++) {
      const next: string[] = [];
      for (const cur of frontier) {
        for (const caller of callersOf.get(cur) ?? []) {
          if (seen.has(caller)) continue;
          seen.add(caller);
          callers.push({ id: caller, distance });
          if (summaries.get(caller)?.kind !== 'route') next.push(caller);
        }
      }
      frontier = next;
    }
    const routes = callers.filter((c) => summaries.get(c.id)?.kind === 'route');
    const others = callers.filter((c) => summaries.get(c.id)?.kind !== 'route');
    const label = (cid: string) => {
      const s = summaries.get(cid);
      return s ? `${s.name} (${s.kind}${s.filePath ? `, ${s.filePath}` : ''}, id ${cid})` : cid;
    };

    const out: string[] = [`Impact of changing ${detail.node.name} (${detail.node.kind}):`];
    const section = (title: string, lines: string[]) => {
      if (lines.length === 0) return;
      out.push(`${title}:`);
      out.push(...lines.slice(0, MAX_IMPACT_LISTED).map((l) => `  - ${l}`));
      if (lines.length > MAX_IMPACT_LISTED) out.push(`  … and ${lines.length - MAX_IMPACT_LISTED} more`);
    };
    section('Callers, nearest first', others.map((c) => `${label(c.id)}, ${c.distance === 1 ? 'calls it directly' : `${c.distance} calls away`}`));
    section('Routes that reach it', routes.map((r) => `${label(r.id)}, ${r.distance === 1 ? 'directly' : `${r.distance} calls away`}`));

    // Screens that call those routes.
    const screens = new Set<string>();
    for (const r of routes.slice(0, 20)) {
      for (const u of this.reader.node(r.id)?.usedBy ?? []) screens.add(`${u.fromName}${u.componentName ? ` (via ${u.componentName})` : ''}: ${u.label}`);
    }
    if (detail.node.kind === 'route') for (const u of detail.usedBy) screens.add(`${u.fromName}${u.componentName ? ` (via ${u.componentName})` : ''}: ${u.label}`);
    section('Screens that use those routes', [...screens]);

    section('What it calls directly', detail.callees.map((c) => `${c.name} (${c.kind}, id ${c.nodeId})`));

    const tables = this.store.sql.all(
      `SELECT n.name, e.access FROM edges e JOIN nodes n ON n.id = e.to_node_id
       WHERE e.from_node_id = ? AND n.kind = 'db' ORDER BY n.name`,
      [id],
    ) as { name: string; access: string | null }[];
    section('Database tables it touches', tables.map((t) => `${t.name}${t.access ? ` (${t.access}s)` : ''}`));

    section('Flows it is part of', detail.flows.map((f) => f.name));
    if (detail.cycleMembers.length) section('In a cycle with', detail.cycleMembers.map((c) => c.name));
    if (out.length === 1) out.push('Nothing else in the map depends on it, and it calls nothing the parser could follow.');
    return ok(out.join('\n'));
  }

  // ---- map_changes ----

  /** The change's map diff so far (§6a). */
  changes(): ToolOutput {
    const diff = this.changeDiff();
    if (!diff || (!diff.added.length && !diff.changed.length && !diff.removed.length && !diff.arrowsAdded.length && !diff.arrowsRemoved.length)) {
      return ok('No changes to the map yet.');
    }
    const out: string[] = [];
    const boxes = (title: string, list: DiffBox[]) => {
      if (list.length === 0) return;
      out.push(`${title}:`);
      for (const b of list) out.push(`  - ${b.name} (${b.kind}${b.filePath ? `, ${b.filePath}` : ''}, id ${b.id})${b.description ? ` — ${oneLine(b.description, 100)}` : ''}`);
    };
    boxes('Boxes added', diff.added);
    boxes('Boxes changed', diff.changed);
    boxes('Boxes removed', diff.removed);
    const arrows = (title: string, list: DiffArrow[]) => {
      if (list.length === 0) return;
      out.push(`${title}:`);
      for (const a of list) out.push(`  - ${a.from} → ${a.to}${a.callText ? ` — \`${oneLine(a.callText, 80)}\`` : ''}${a.inferred ? ' [added with map_add_link]' : ''}`);
    };
    arrows('Arrows added', diff.arrowsAdded);
    arrows('Arrows removed', diff.arrowsRemoved);
    return ok(out.join('\n'));
  }
}

/** A box that only exists in the change. */
function describeAdded(box: DiffBox, diff: MapDiff): string {
  const out = [`${box.name} (${box.kind}), new in your change`];
  if (box.filePath) out.push(`Code: ${where(box.filePath, box.node?.startLine ?? null, box.node?.endLine)}`);
  if (box.node?.signature) out.push(`Signature: ${oneLine(box.node.signature, 240)}`);
  out.push(`Description: ${box.description ?? 'none yet'}`);
  const arrows = (title: string, list: DiffArrow[], end: 'from' | 'to') => {
    if (list.length === 0) return;
    out.push(`${title}:`);
    for (const a of list.slice(0, MAX_LINKS)) out.push(`  - ${a[end]} (id ${end === 'from' ? a.fromId : a.toId})`);
  };
  arrows('Called by', diff.arrowsAdded.filter((a) => a.toId === box.id), 'from');
  arrows('Calls', diff.arrowsAdded.filter((a) => a.fromId === box.id), 'to');
  return out.join('\n');
}
