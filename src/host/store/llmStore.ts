// Database reads and writes for the LLM passes (build step 4): call log, scan totals, the work lists
// for descriptions, gap fill and grouping, and their results.
import { randomUUID } from 'node:crypto';
import type { Database } from 'node-sqlite3-wasm';
import type { LlmCallRecord } from '../llm/client';
import { now } from './store';

type Row = Record<string, string | number | bigint | Uint8Array | null>;

/** Frontend kinds: described by their own pass (spec §4e step 9), never by the function describer or grouping. */
const FRONTEND_KINDS_SQL = "'screen', 'component', 'app', 'ui_helper'";

export interface DescribeTarget {
  id: string;
  kind: string;
  name: string;
  filePath: string | null;
  startLine: number | null;
  endLine: number | null;
  signature: string | null;
  params: { name: string; type: string | null }[];
  returnsType: string | null;
  throws: string[];
  isAsync: boolean;
  sccId: string | null;
  bodyHash: string | null;
  status: string;
  /** Why it's stale: `code_changed`, `neighbor_changed` or `brief_changed`. */
  staleReason: string | null;
  description: string | null;
  inputsDesc: { name: string; meaning: string }[];
  outputsDesc: { name: string; meaning: string }[];
}

export interface FrontendBox {
  id: string;
  kind: 'screen' | 'component' | 'app';
  name: string;
  filePath: string | null;
  startLine: number | null;
  endLine: number | null;
  /** For App-wide: the components it stands for. */
  signature: string | null;
  params: { name: string; type: string | null }[];
  bodyHash: string | null;
  status: string;
  staleReason: string | null;
  description: string | null;
  screenNames: string[];
  reachable: boolean;
}

export interface FrontendCallInfo {
  triggerKind: 'open' | 'action';
  triggerKey: string;
  label: string;
  /** `POST /reviews`, or a service or unmatched path. */
  target: string;
  targetDescription: string | null;
}

/** A table read from the models, for its description (Database Schema plan). */
export interface SchemaTableTarget {
  id: string;
  model: string;
  tableName: string;
  orm: string;
  databaseName: string | null;
  filePath: string | null;
  startLine: number | null;
  endLine: number | null;
  columns: { name: string; type: string | null; primaryKey: boolean; nullable: boolean; unique: boolean; foreignKey: { table: string; column: string | null } | null }[];
  relations: { name: string; target: string; cardinality: string | null; custom: boolean; through: string | null }[];
  constraints: string[];
  /** The functions and routes that read and write it, by name. */
  usedBy: { reads: string[]; writes: string[]; other: string[] };
  bodyHash: string | null;
  status: string;
  description: string | null;
}

export interface EdgeInfo {
  id: string;
  from: string;
  to: string;
  kind: string;
  seq: number;
  callLine: number | null;
  callText: string | null;
  isBackEdge: boolean;
  fireAndForget: boolean;
}

export interface UnresolvedRow {
  id: string;
  fromNodeId: string;
  fromName: string;
  fromKind: string;
  filePath: string | null;
  startLine: number | null;
  endLine: number | null;
  callLine: number;
  callText: string;
  reason: string;
}

export interface FeatureGroupRow {
  id: string;
  name: string;
  description: string | null;
  kind: 'feature' | 'shared' | 'other';
  sortOrder: number;
  source: 'llm' | 'user';
}

export class LlmStore {
  constructor(private readonly db: Database) {}

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---- call log and scan totals ----

  logCall(projectId: string, scanId: string | null, r: LlmCallRecord): void {
    this.db.run(
      `INSERT INTO llm_calls (id, project_id, scan_id, purpose, target_id, provider, model, input_tokens, output_tokens,
         cache_read_tokens, cache_write_tokens, cost_usd, latency_ms, status, error, created_at, session_id)
       VALUES (?, ?, ?, ?, ?, 'anthropic', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [randomUUID(), projectId, scanId, r.purpose, r.targetId, r.model, r.usage.inputTokens, r.usage.outputTokens,
        r.usage.cacheReadTokens, r.usage.cacheWriteTokens, r.costUsd, r.latencyMs, r.status, r.error, now(), r.sessionId ?? null],
    );
    if (r.sessionId) {
      this.db.run(
        `UPDATE agent_sessions SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?,
           cache_read_tokens = cache_read_tokens + ?, cache_write_tokens = cache_write_tokens + ?, cost_usd = cost_usd + ?
         WHERE id = ?`,
        [r.usage.inputTokens, r.usage.outputTokens, r.usage.cacheReadTokens, r.usage.cacheWriteTokens, r.costUsd, r.sessionId],
      );
    }
    if (scanId) {
      this.db.run(
        `UPDATE scans SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?,
           cache_read_tokens = cache_read_tokens + ?, cache_write_tokens = cache_write_tokens + ?, cost_usd = cost_usd + ?
         WHERE id = ?`,
        [r.usage.inputTokens, r.usage.outputTokens, r.usage.cacheReadTokens, r.usage.cacheWriteTokens, r.costUsd, scanId],
      );
    }
  }

  scanUsage(scanId: string): { tokens: number; costUsd: number } {
    const row = this.db.get(
      'SELECT input_tokens + output_tokens + cache_read_tokens + cache_write_tokens AS t, cost_usd FROM scans WHERE id = ?',
      [scanId],
    ) as Row | null;
    return { tokens: Number(row?.t ?? 0), costUsd: Number(row?.cost_usd ?? 0) };
  }

  setScanCounts(scanId: string, counts: { nodesDescribed?: number; edgesInferred?: number; edgesRejected?: number; callsUnresolved?: number }): void {
    const cols: [string, number | undefined][] = [
      ['nodes_described', counts.nodesDescribed],
      ['edges_inferred', counts.edgesInferred],
      ['edges_rejected', counts.edgesRejected],
      ['calls_unresolved', counts.callsUnresolved],
    ];
    const set = cols.filter(([, v]) => v !== undefined);
    if (!set.length) return;
    this.db.run(`UPDATE scans SET ${set.map(([c]) => `${c} = ?`).join(', ')} WHERE id = ?`, [...set.map(([, v]) => v!), scanId]);
  }

  // ---- app brief ----

  /** Every indexed file (parsed or not), for the brief agent's glob and grep tools. */
  files(projectId: string): { path: string; language: string; status: string; sizeBytes: number }[] {
    return (this.db.all('SELECT path, language, parse_status, size_bytes FROM files WHERE project_id = ? ORDER BY path', [projectId]) as Row[]).map((r) => ({
      path: String(r.path),
      language: String(r.language),
      status: String(r.parse_status),
      sizeBytes: Number(r.size_bytes),
    }));
  }

  briefHash(projectId: string): string | null {
    const row = this.db.get('SELECT app_brief_hash FROM projects WHERE id = ?', [projectId]) as Row | null;
    return row?.app_brief_hash === null || row?.app_brief_hash === undefined ? null : String(row.app_brief_hash);
  }

  setBriefHash(projectId: string, hash: string): void {
    this.db.run('UPDATE projects SET app_brief_hash = ?, updated_at = ? WHERE id = ?', [hash, now(), projectId]);
  }

  // ---- descriptions ----

  /** Every function-like node, with what's needed to describe it. */
  codeNodes(projectId: string): DescribeTarget[] {
    return (this.db.all(
      `SELECT n.id, n.kind, n.name, f.path AS file_path, n.start_line, n.end_line, n.signature, n.params_json, n.returns_type,
              n.throws_json, n.is_async, n.scc_id, n.body_hash, n.description_status, n.stale_reason, n.description,
              n.description_body_hash, n.inputs_desc_json, n.outputs_desc_json
       FROM nodes n LEFT JOIN files f ON f.id = n.file_id
       WHERE n.project_id = ? AND n.kind NOT IN ('route', 'db', 'external', ${FRONTEND_KINDS_SQL})`,
      [projectId],
    ) as Row[]).map((r) => {
      // A description written for older code counts as stale even if nothing marked it.
      const outdated = r.description_status === 'done' && r.description_body_hash !== r.body_hash;
      return {
      id: String(r.id),
      kind: String(r.kind),
      name: String(r.name),
      filePath: str(r.file_path),
      startLine: num(r.start_line),
      endLine: num(r.end_line),
      signature: str(r.signature),
      params: json(r.params_json) ?? [],
      returnsType: str(r.returns_type),
      throws: json(r.throws_json) ?? [],
      isAsync: Number(r.is_async) === 1,
      sccId: str(r.scc_id),
      bodyHash: str(r.body_hash),
      status: outdated ? 'stale' : String(r.description_status),
      staleReason: outdated ? 'code_changed' : str(r.stale_reason),
      description: str(r.description),
      inputsDesc: json(r.inputs_desc_json) ?? [],
      outputsDesc: json(r.outputs_desc_json) ?? [],
      };
    });
  }

  /** The impact review kept a description: it now counts as written for the current code. */
  confirmDescription(nodeId: string, bodyHash: string | null): void {
    this.db.run(
      "UPDATE nodes SET description_body_hash = ?, description_status = 'done', stale_reason = NULL, updated_at = ? WHERE id = ?",
      [bodyHash, now(), nodeId],
    );
  }

  markStale(nodeId: string, reason: 'code_changed' | 'neighbor_changed' | 'brief_changed'): void {
    this.db.run("UPDATE nodes SET description_status = 'stale', stale_reason = ?, updated_at = ? WHERE id = ?", [reason, now(), nodeId]);
  }

  markFlowStale(routeId: string, reason: 'neighbor_changed' | 'brief_changed' = 'neighbor_changed'): void {
    this.db.run("UPDATE flows SET summary_status = 'stale' WHERE id = ? AND summary_status = 'done'", [routeId]);
    this.markStale(routeId, reason);
  }

  edges(projectId: string): EdgeInfo[] {
    return (this.db.all(
      `SELECT id, from_node_id, to_node_id, kind, seq, call_line, call_text, is_back_edge, is_async_fire_and_forget
       FROM edges WHERE project_id = ?`,
      [projectId],
    ) as Row[]).map((r) => ({
      id: String(r.id),
      from: String(r.from_node_id),
      to: String(r.to_node_id),
      kind: String(r.kind),
      seq: Number(r.seq),
      callLine: num(r.call_line),
      callText: str(r.call_text),
      isBackEdge: Number(r.is_back_edge) === 1,
      fireAndForget: Number(r.is_async_fire_and_forget) === 1,
    }));
  }

  /** Names, kinds and descriptions of every node, for context in prompts. */
  nodeSummaries(projectId: string): Map<string, { name: string; kind: string; description: string | null; filePath: string | null }> {
    const out = new Map<string, { name: string; kind: string; description: string | null; filePath: string | null }>();
    for (const r of this.db.all(
      'SELECT n.id, n.name, n.kind, n.description, f.path AS file_path FROM nodes n LEFT JOIN files f ON f.id = n.file_id WHERE n.project_id = ?',
      [projectId],
    ) as Row[]) {
      out.set(String(r.id), { name: String(r.name), kind: String(r.kind), description: str(r.description), filePath: str(r.file_path) });
    }
    return out;
  }

  writeDescription(nodeId: string, d: { description: string; inputs: unknown[]; outputs: unknown[]; bodyHash: string | null }): void {
    this.db.run(
      `UPDATE nodes SET description = ?, inputs_desc_json = ?, outputs_desc_json = ?, description_body_hash = ?, description_by = NULL,
         description_status = 'done', stale_reason = NULL, updated_at = ? WHERE id = ?`,
      [d.description, JSON.stringify(d.inputs), JSON.stringify(d.outputs), d.bodyHash, now(), nodeId],
    );
  }

  markDescriptionFailed(nodeId: string): void {
    this.db.run("UPDATE nodes SET description_status = 'failed', updated_at = ? WHERE id = ?", [now(), nodeId]);
  }

  writeEdgeData(edgeId: string, dataDesc: string): void {
    this.db.run('UPDATE edges SET data_desc = ? WHERE id = ?', [dataDesc, edgeId]);
  }

  /**
   * Databases and services get a plain description without an LLM call. Tables and databases read from
   * the models are described by the AI instead (describeSchema).
   */
  describeDataNodes(projectId: string): void {
    for (const r of this.db.all(
      `SELECT id, kind, name, symbol_key FROM nodes WHERE project_id = ? AND kind IN ('db', 'external') AND description_status != 'done'
         AND id NOT IN (SELECT node_id FROM db_tables) AND id NOT IN (SELECT node_id FROM db_databases)`,
      [projectId],
    ) as Row[]) {
      const key = String(r.symbol_key);
      const name = String(r.name);
      const [, client, model] = /^db:([^.]+)\.?(.*)$/.exec(key) ?? [];
      const text =
        r.kind === 'external'
          ? `The ${name} service, outside the app. Every arrow into this box is a call the app makes to it.`
          : model
            ? `The ${model} data, reached through ${client === 'sqlalchemy' ? 'SQLAlchemy' : client === 'prisma' ? 'Prisma' : client}.`
            : `The database, reached through ${client}.`;
      this.db.run("UPDATE nodes SET description = ?, description_status = 'done', updated_at = ? WHERE id = ?", [text, now(), String(r.id)]);
    }
  }

  /** Tables read from the models, with what the AI needs to describe them (Database Schema plan). */
  schemaTables(projectId: string): SchemaTableTarget[] {
    const rows = this.db.all(
      `SELECT n.id, n.name, n.body_hash, n.description, n.description_status, n.description_body_hash, n.stale_reason,
              n.start_line, n.end_line, f.path AS file_path, t.orm, t.model, t.table_name, t.columns_json, t.relations_json,
              t.constraints_json, d.name AS database_name
       FROM db_tables t JOIN nodes n ON n.id = t.node_id LEFT JOIN files f ON f.id = n.file_id
       LEFT JOIN nodes d ON d.id = t.database_node_id
       WHERE t.project_id = ? ORDER BY t.table_name`,
      [projectId],
    ) as Row[];
    const names = new Map((this.db.all('SELECT node_id, model FROM db_tables WHERE project_id = ?', [projectId]) as Row[]).map((r) => [String(r.node_id), String(r.model)]));
    const access = new Map<string, { reads: string[]; writes: string[]; other: string[] }>();
    for (const r of this.db.all(
      `SELECT e.to_node_id, e.access, n.name FROM edges e JOIN nodes n ON n.id = e.from_node_id
       WHERE e.project_id = ? AND e.to_node_id IN (SELECT node_id FROM db_tables)`,
      [projectId],
    ) as Row[]) {
      const entry = access.get(String(r.to_node_id)) ?? { reads: [], writes: [], other: [] };
      const list = r.access === 'read' ? entry.reads : r.access === 'write' ? entry.writes : entry.other;
      if (!list.includes(String(r.name))) list.push(String(r.name));
      access.set(String(r.to_node_id), entry);
    }
    return rows.map((r) => {
      const outdated = r.description_status === 'done' && r.description_body_hash !== r.body_hash;
      const relations = (json<{ name: string; target: string; targetId: string | null; cardinality: string | null; custom: boolean; through: string | null }[]>(r.relations_json) ?? []).map((rel) => ({
        ...rel,
        target: rel.targetId ? names.get(rel.targetId) ?? rel.target : rel.target,
      }));
      return {
        id: String(r.id),
        model: String(r.model),
        tableName: String(r.table_name),
        orm: String(r.orm),
        databaseName: str(r.database_name),
        filePath: str(r.file_path),
        startLine: num(r.start_line),
        endLine: num(r.end_line),
        columns: json(r.columns_json) ?? [],
        relations,
        constraints: json(r.constraints_json) ?? [],
        usedBy: access.get(String(r.id)) ?? { reads: [], writes: [], other: [] },
        bodyHash: str(r.body_hash),
        status: outdated ? 'stale' : String(r.description_status),
        description: str(r.description),
      };
    });
  }

  /** Databases read from the models, with their tables' descriptions. */
  schemaDatabases(projectId: string): { id: string; name: string; orm: string; bodyHash: string | null; status: string; tables: { name: string; tableName: string; description: string | null }[] }[] {
    return (this.db.all(
      `SELECT n.id, n.name, n.body_hash, n.description_status, n.description_body_hash, d.orm FROM db_databases d JOIN nodes n ON n.id = d.node_id
       WHERE d.project_id = ?`,
      [projectId],
    ) as Row[]).map((r) => ({
      id: String(r.id),
      name: String(r.name),
      orm: String(r.orm),
      bodyHash: str(r.body_hash),
      status: r.description_status === 'done' && r.description_body_hash !== r.body_hash ? 'stale' : String(r.description_status),
      tables: (this.db.all(
        'SELECT t.model, t.table_name, n.description FROM db_tables t JOIN nodes n ON n.id = t.node_id WHERE t.database_node_id = ? ORDER BY t.table_name',
        [String(r.id)],
      ) as Row[]).map((t) => ({ name: String(t.model), tableName: String(t.table_name), description: str(t.description) })),
    }));
  }

  flowsToSummarize(projectId: string): { routeId: string; name: string; staleReason: string | null }[] {
    return (this.db.all(
      `SELECT f.id, n.name, n.stale_reason FROM flows f JOIN nodes n ON n.id = f.route_node_id
       WHERE f.project_id = ? AND (f.summary_status != 'done' OR n.description_status != 'done')`,
      [projectId],
    ) as Row[]).map((r) => ({ routeId: String(r.id), name: String(r.name), staleReason: str(r.stale_reason) }));
  }

  /** A flow's current summary, for the impact review. */
  flowSummary(routeId: string): string | null {
    const row = this.db.get('SELECT summary FROM flows WHERE id = ?', [routeId]) as Row | null;
    return row ? str(row.summary) : null;
  }

  flowSteps(routeId: string): { edgeId: string; depth: number }[] {
    return (this.db.all('SELECT edge_id, depth FROM flow_steps WHERE flow_id = ? ORDER BY step_order', [routeId]) as Row[]).map((r) => ({
      edgeId: String(r.edge_id),
      depth: Number(r.depth),
    }));
  }

  writeFlowSummary(routeId: string, summary: string): void {
    this.transaction(() => {
      this.db.run("UPDATE flows SET summary = ?, summary_status = 'done', updated_at = ? WHERE id = ?", [summary, now(), routeId]);
      // The route's own description is its flow summary.
      this.db.run(
        "UPDATE nodes SET description = ?, description_status = 'done', stale_reason = NULL, updated_at = ? WHERE id = ?",
        [summary, now(), routeId],
      );
    });
  }

  markFlowFailed(routeId: string): void {
    this.db.run("UPDATE nodes SET description_status = 'failed', updated_at = ? WHERE id = ?", [now(), routeId]);
  }

  countDescribed(projectId: string): number {
    const row = this.db.get("SELECT COUNT(*) AS n FROM nodes WHERE project_id = ? AND description_status = 'done'", [projectId]) as Row | null;
    return Number(row?.n ?? 0);
  }

  // ---- gap fill ----

  openUnresolved(projectId: string): UnresolvedRow[] {
    return (this.db.all(
      `SELECT u.id, u.from_node_id, u.call_line, u.call_text, u.reason, n.name, n.kind, n.start_line, n.end_line, f.path AS file_path
       FROM unresolved_calls u JOIN nodes n ON n.id = u.from_node_id LEFT JOIN files f ON f.id = n.file_id
       WHERE u.project_id = ? AND u.status = 'open' ORDER BY f.path, u.call_line`,
      [projectId],
    ) as Row[]).map((r) => ({
      id: String(r.id),
      fromNodeId: String(r.from_node_id),
      fromName: String(r.name),
      fromKind: String(r.kind),
      filePath: str(r.file_path),
      startLine: num(r.start_line),
      endLine: num(r.end_line),
      callLine: Number(r.call_line),
      callText: String(r.call_text),
      reason: String(r.reason),
    }));
  }

  /** Calls still without a target: open, or gap fill couldn't find one with evidence. */
  unresolvedCount(projectId: string): number {
    const row = this.db.get("SELECT COUNT(*) AS n FROM unresolved_calls WHERE project_id = ? AND status != 'resolved'", [projectId]) as Row | null;
    return Number(row?.n ?? 0);
  }

  setUnresolvedStatus(id: string, status: 'resolved' | 'gave_up'): void {
    this.db.run('UPDATE unresolved_calls SET status = ? WHERE id = ?', [status, id]);
  }

  insertInferredEdge(projectId: string, e: { from: string; to: string; callLine: number; callText: string; kind?: 'call' | 'http' }): void {
    const ts = now();
    // A separate key space from parser edges (`from→to#n`), so a later parser match can never collide.
    const key = `llm:${e.from}→${e.to}@${e.callLine}`;
    this.db.run(
      `INSERT OR IGNORE INTO edges (id, edge_key, project_id, from_node_id, to_node_id, kind, seq, call_line, call_text, args_json,
         resolved_by, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, '[]', 'llm', 'llm_inferred', ?, ?)`,
      [randomUUID(), key, projectId, e.from, e.to, e.kind ?? 'call', e.callLine, e.callText, ts, ts],
    );
  }

  /** Gap fill found what a `{?}` route prefix is: show it, but keep the key (the parser still sees `{?}`). */
  fillRoutePrefix(routeId: string, path: string, evidenceLine: number): void {
    this.db.run(
      `UPDATE nodes SET route_path = ?, name = http_method || ' ' || ?, evidence_line = ?, updated_at = ? WHERE id = ?`,
      [path, path, evidenceLine, now(), routeId],
    );
  }

  /** Puts each caller's arrows back in call order after inferred edges were added. */
  renumberCallEdges(projectId: string): void {
    const rows = this.db.all(
      "SELECT id, from_node_id, call_line, seq, source FROM edges WHERE project_id = ? AND kind = 'call' ORDER BY from_node_id",
      [projectId],
    ) as Row[];
    const byFrom = new Map<string, Row[]>();
    for (const r of rows) byFrom.set(String(r.from_node_id), [...(byFrom.get(String(r.from_node_id)) ?? []), r]);
    this.transaction(() => {
      for (const list of byFrom.values()) {
        if (!list.some((r) => r.source === 'llm_inferred')) continue;
        list.sort((a, b) => Number(a.call_line ?? 0) - Number(b.call_line ?? 0) || Number(a.seq) - Number(b.seq));
        list.forEach((r, i) => this.db.run('UPDATE edges SET seq = ? WHERE id = ?', [i + 1, String(r.id)]));
      }
    });
  }

  // ---- frontend boxes (spec §4e step 9) ----

  /** Screens, components and App-wide, with what's needed to describe them. */
  frontendBoxes(projectId: string): FrontendBox[] {
    return (this.db.all(
      `SELECT n.id, n.kind, n.name, f.path AS file_path, n.start_line, n.end_line, n.signature, n.params_json, n.body_hash,
              n.description_status, n.stale_reason, n.description, n.description_body_hash, n.screen_names_json, n.frontend_reachable
       FROM nodes n LEFT JOIN files f ON f.id = n.file_id
       WHERE n.project_id = ? AND n.kind IN ('screen', 'component', 'app')
       ORDER BY n.kind, n.name`,
      [projectId],
    ) as Row[]).map((r) => {
      const outdated = r.description_status === 'done' && r.description_body_hash !== r.body_hash;
      return {
        id: String(r.id),
        kind: String(r.kind) as FrontendBox['kind'],
        name: String(r.name),
        filePath: str(r.file_path),
        startLine: num(r.start_line),
        endLine: num(r.end_line),
        signature: str(r.signature),
        params: json(r.params_json) ?? [],
        bodyHash: str(r.body_hash),
        status: outdated ? 'stale' : String(r.description_status),
        staleReason: outdated ? 'code_changed' : str(r.stale_reason),
        description: str(r.description),
        screenNames: json(r.screen_names_json) ?? [],
        reachable: r.frontend_reachable === null ? true : Number(r.frontend_reachable) === 1,
      };
    });
  }

  /** Each box's backend calls, with the route's summary, for describing it. */
  frontendCallsFor(projectId: string): Map<string, FrontendCallInfo[]> {
    const out = new Map<string, FrontendCallInfo[]>();
    for (const r of this.db.all(
      `SELECT c.from_node_id, c.trigger_kind, c.trigger_key, c.action_label, c.method, c.path_pattern, c.path_as_written, c.match,
              rt.name AS route_name, rt.description AS route_description, ex.name AS external_name
       FROM frontend_calls c
       LEFT JOIN nodes rt ON rt.id = c.route_node_id
       LEFT JOIN nodes ex ON ex.id = c.external_node_id
       WHERE c.project_id = ?
       ORDER BY c.trigger_kind DESC, c.call_line`,
      [projectId],
    ) as Row[]) {
      const from = String(r.from_node_id);
      const list = out.get(from) ?? [];
      list.push({
        triggerKind: String(r.trigger_kind) as 'open' | 'action',
        triggerKey: String(r.trigger_key),
        label: String(r.action_label),
        target: str(r.route_name) ?? (r.external_name ? `${String(r.external_name)} (external service)` : `${str(r.method) ?? ''} ${str(r.path_pattern) ?? str(r.path_as_written) ?? '?'} (no matching route)`),
        targetDescription: str(r.route_description),
      });
      out.set(from, list);
    }
    return out;
  }

  /** `renders` edges: box → component. */
  rendersEdges(projectId: string): { from: string; to: string }[] {
    return (this.db.all("SELECT from_node_id, to_node_id FROM edges WHERE project_id = ? AND kind = 'renders'", [projectId]) as Row[]).map((r) => ({
      from: String(r.from_node_id),
      to: String(r.to_node_id),
    }));
  }

  /** A screen's or component's description, its props' meanings, and plain-English names for its actions. */
  writeFrontendDescription(
    nodeId: string,
    bodyHash: string | null,
    d: { description: string; props: { name: string; meaning: string }[]; actions: { key: string; label: string }[] },
  ): void {
    this.transaction(() => {
      this.db.run(
        `UPDATE nodes SET description = ?, inputs_desc_json = ?, description_body_hash = ?, description_status = 'done',
           stale_reason = NULL, updated_at = ? WHERE id = ?`,
        [d.description, JSON.stringify(d.props), bodyHash, now(), nodeId],
      );
      for (const a of d.actions) {
        const label = a.label.trim().slice(0, 60);
        if (label) this.db.run('UPDATE frontend_calls SET action_label_llm = ? WHERE from_node_id = ? AND trigger_key = ?', [label, nodeId, a.key]);
      }
    });
  }

  // ---- feature groups ----

  /** What grouping needs: routes with their summaries and handlers, functions, and each route's reach. */
  groupingInput(projectId: string): {
    routes: { id: string; name: string; description: string | null; handler: string | null }[];
    functions: { id: string; name: string; filePath: string | null; description: string | null }[];
    reach: Map<string, Set<string>>;
  } {
    const routes = (this.db.all(
      `SELECT r.id, r.name, r.description,
              (SELECT h.name FROM edges e JOIN nodes h ON h.id = e.to_node_id WHERE e.from_node_id = r.id AND e.kind = 'handler' LIMIT 1) AS handler
       FROM nodes r WHERE r.project_id = ? AND r.kind = 'route' ORDER BY r.route_path, r.http_method`,
      [projectId],
    ) as Row[]).map((r) => ({ id: String(r.id), name: String(r.name), description: str(r.description), handler: str(r.handler) }));
    const functions = (this.db.all(
      `SELECT n.id, n.name, n.description, f.path AS file_path FROM nodes n LEFT JOIN files f ON f.id = n.file_id
       WHERE n.project_id = ? AND n.kind NOT IN ('route', 'db', 'external', ${FRONTEND_KINDS_SQL}) ORDER BY f.path, n.start_line`,
      [projectId],
    ) as Row[]).map((r) => ({ id: String(r.id), name: String(r.name), filePath: str(r.file_path), description: str(r.description) }));
    const reach = new Map<string, Set<string>>();
    for (const r of this.db.all(
      `SELECT fs.flow_id, e.to_node_id FROM flow_steps fs JOIN edges e ON e.id = fs.edge_id JOIN flows fl ON fl.id = fs.flow_id
       WHERE fl.project_id = ?`,
      [projectId],
    ) as Row[]) {
      const set = reach.get(String(r.flow_id)) ?? new Set<string>();
      set.add(String(r.to_node_id));
      reach.set(String(r.flow_id), set);
    }
    return { routes, functions, reach };
  }

  groups(projectId: string): FeatureGroupRow[] {
    return (this.db.all('SELECT * FROM feature_groups WHERE project_id = ? ORDER BY sort_order, name', [projectId]) as Row[]).map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: str(r.description),
      kind: String(r.kind) as FeatureGroupRow['kind'],
      sortOrder: Number(r.sort_order),
      source: String(r.source) as FeatureGroupRow['source'],
    }));
  }

  /** Current group of each node (only nodes that have one). */
  groupAssignments(projectId: string): Map<string, { groupId: string; source: string }> {
    const out = new Map<string, { groupId: string; source: string }>();
    for (const r of this.db.all(
      'SELECT id, feature_group_id, group_source FROM nodes WHERE project_id = ? AND feature_group_id IS NOT NULL',
      [projectId],
    ) as Row[]) {
      out.set(String(r.id), { groupId: String(r.feature_group_id), source: String(r.group_source ?? 'llm') });
    }
    return out;
  }

  /**
   * Saves the groups and every node's group in one transaction. Groups marked `user` keep their name;
   * nodes marked `user` keep their group. Groups left with nothing in them are removed.
   */
  saveGrouping(
    projectId: string,
    groups: (Omit<FeatureGroupRow, 'source'> & { isNew: boolean })[],
    assignments: Map<string, { groupId: string | null; source: 'derived' | 'llm' }>,
  ): void {
    const ts = now();
    this.transaction(() => {
      for (const g of groups) {
        if (g.isNew) {
          this.db.run(
            `INSERT INTO feature_groups (id, project_id, name, description, kind, sort_order, source, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 'llm', ?, ?)`,
            [g.id, projectId, g.name, g.description, g.kind, g.sortOrder, ts, ts],
          );
        } else {
          this.db.run(
            `UPDATE feature_groups SET name = CASE WHEN source = 'user' THEN name ELSE ? END, description = ?, kind = ?,
               sort_order = ?, updated_at = ? WHERE id = ?`,
            [g.name, g.description, g.kind, g.sortOrder, ts, g.id],
          );
        }
      }
      for (const [nodeId, a] of assignments) {
        this.db.run(
          `UPDATE nodes SET feature_group_id = ?, group_source = ? WHERE id = ? AND (group_source IS NULL OR group_source != 'user')`,
          [a.groupId, a.groupId ? a.source : null, nodeId],
        );
      }
      this.db.run(
        `DELETE FROM feature_groups WHERE project_id = ? AND source != 'user'
           AND id NOT IN (SELECT feature_group_id FROM nodes WHERE project_id = ? AND feature_group_id IS NOT NULL)`,
        [projectId, projectId],
      );
    });
  }
}

function str(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

function num(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v);
}

function json<T>(v: unknown): T | null {
  if (v === null || v === undefined) return null;
  try {
    return JSON.parse(String(v)) as T;
  } catch {
    return null;
  }
}
