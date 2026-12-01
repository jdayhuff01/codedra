// Store (spec §4): the SQLite access layer. One database file per workspace.
// Uses node-sqlite3-wasm, a WebAssembly build of SQLite that writes straight to a file on disk.
import { randomUUID } from 'node:crypto';
import { Database } from 'node-sqlite3-wasm';
import type { MapOverview, ScanInfo, ScanStage, ScanStatus } from '../../shared/protocol';
import type { FlowStep } from '../graph/flows';
import { matchNodes, type ExistingNode } from '../graph/matcher';
import { analyzeGraph } from '../graph/analyzer';
import { buildFlows } from '../graph/flows';
import { LAYER, type GraphEdge, type GraphNode, type ParserGraph } from '../graph/model';
import type { IndexedFile } from '../indexer/fileIndexer';
import { MIGRATIONS, type Migration } from './migrations';

type Row = Record<string, string | number | bigint | Uint8Array | null>;

export interface ProjectRow {
  id: string;
  rootPath: string;
  name: string;
  detectedLanguages: string[];
  detectedFrameworks: string[];
  lastScanId: string | null;
}

export interface ScanUpdate {
  status?: ScanStatus;
  stage?: ScanStage | null;
  filesTotal?: number;
  filesParsed?: number;
  filesSkipped?: number;
  nodesTotal?: number;
  edgesTotal?: number;
  callsUnresolved?: number;
  error?: string | null;
  finishedAt?: string | null;
}

export interface ApplyMapResult {
  nodesTotal: number;
  edgesTotal: number;
  unresolved: number;
  nodesAdded: number;
  nodesRemoved: number;
  nodesChanged: number;
  /** Nodes whose description was marked stale because their code changed. */
  descriptionsStale: number;
  addedIds: string[];
  /** Matched nodes whose code changed (body_hash differs): the impact review's input (spec §5). */
  changedIds: string[];
  removedIds: string[];
}

export interface FileSyncResult {
  added: number;
  changed: number;
  unchanged: number;
  removed: number;
  /** With `keepRemoved`: IDs of files that are gone, to pass to `deleteFiles` after matching. */
  removedIds: string[];
}

const SCAN_COLUMNS: Record<keyof ScanUpdate, string> = {
  status: 'status',
  stage: 'stage',
  filesTotal: 'files_total',
  filesParsed: 'files_parsed',
  filesSkipped: 'files_skipped',
  nodesTotal: 'nodes_total',
  edgesTotal: 'edges_total',
  callsUnresolved: 'calls_unresolved',
  error: 'error',
  finishedAt: 'finished_at',
};

export const now = (): string => new Date().toISOString();

export class Store {
  private readonly db: Database;

  constructor(filename: string, migrations: readonly Migration[] = MIGRATIONS) {
    this.db = new Database(filename);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate(migrations);
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  /** The database connection, for read-only query modules such as MapReader. */
  get sql(): Database {
    return this.db;
  }

  schemaVersion(): number {
    const row = this.db.get('SELECT MAX(version) AS v FROM schema_version') as Row | null;
    return Number(row?.v ?? 0);
  }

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

  private migrate(migrations: readonly Migration[]): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    const current = this.schemaVersion();
    for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
      if (migration.version <= current) continue;
      this.transaction(() => {
        this.db.exec(migration.sql);
        this.db.run('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)', [migration.version, now()]);
      });
    }
  }

  // ---- projects ----

  getOrCreateProject(rootPath: string, name: string): ProjectRow {
    const existing = this.db.get('SELECT * FROM projects WHERE root_path = ?', [rootPath]) as Row | null;
    if (existing) return toProject(existing);
    const id = randomUUID();
    const ts = now();
    this.db.run('INSERT INTO projects (id, root_path, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [
      id,
      rootPath,
      name,
      ts,
      ts,
    ]);
    return { id, rootPath, name, detectedLanguages: [], detectedFrameworks: [], lastScanId: null };
  }

  findProject(rootPath: string): ProjectRow | null {
    const row = this.db.get('SELECT * FROM projects WHERE root_path = ?', [rootPath]) as Row | null;
    return row ? toProject(row) : null;
  }

  updateProjectDetection(projectId: string, languages: string[], frameworks: string[]): void {
    this.db.run(
      'UPDATE projects SET detected_languages_json = ?, detected_frameworks_json = ?, updated_at = ? WHERE id = ?',
      [JSON.stringify(languages), JSON.stringify(frameworks), now(), projectId],
    );
  }

  // ---- scans ----

  createScan(projectId: string, type: 'full' | 'incremental', gitCommit: string | null): ScanInfo {
    const id = randomUUID();
    const startedAt = now();
    this.transaction(() => {
      this.db.run(
        `INSERT INTO scans (id, project_id, type, status, stage, git_commit, started_at)
         VALUES (?, ?, ?, 'running', 'indexing', ?, ?)`,
        [id, projectId, type, gitCommit, startedAt],
      );
      this.db.run('UPDATE projects SET last_scan_id = ?, updated_at = ? WHERE id = ?', [id, startedAt, projectId]);
    });
    return this.getScan(id)!;
  }

  updateScan(scanId: string, update: ScanUpdate): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const [key, column] of Object.entries(SCAN_COLUMNS) as [keyof ScanUpdate, string][]) {
      if (update[key] === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(update[key] as string | number | null);
    }
    if (sets.length === 0) return;
    this.db.run(`UPDATE scans SET ${sets.join(', ')} WHERE id = ?`, [...values, scanId]);
  }

  setScanGitCommit(scanId: string, gitCommit: string): void {
    this.db.run('UPDATE scans SET git_commit = ? WHERE id = ?', [gitCommit, scanId]);
  }

  getScan(scanId: string): ScanInfo | null {
    const row = this.db.get('SELECT * FROM scans WHERE id = ?', [scanId]) as Row | null;
    return row ? toScan(row) : null;
  }

  getLastScan(projectId: string): ScanInfo | null {
    const row = this.db.get(
      'SELECT s.* FROM scans s JOIN projects p ON p.last_scan_id = s.id WHERE p.id = ?',
      [projectId],
    ) as Row | null;
    return row ? toScan(row) : null;
  }

  /** Marks scans left `running` by a previous session (VS Code closed mid-scan) as failed. */
  failInterruptedScans(projectId: string): void {
    this.db.run(
      `UPDATE scans SET status = 'failed', error = 'Interrupted: VS Code closed during the scan', finished_at = ?
       WHERE project_id = ? AND status IN ('queued', 'running')`,
      [now(), projectId],
    );
  }

  // ---- files ----

  /**
   * Makes the `files` table match the indexer's result: inserts new files, updates changed ones,
   * and deletes files that no longer exist (which also deletes their nodes, through the foreign key).
   * A file whose content hash is unchanged keeps its parse status, so it isn't re-parsed.
   *
   * With `keepRemoved`, files that are gone stay until `deleteFiles` is called. A scan uses this so
   * a function in a moved file is matched to its new location before its old file is deleted
   * (spec §1a: deletion happens only after matching).
   */
  syncFiles(projectId: string, files: readonly IndexedFile[], options: { keepRemoved?: boolean } = {}): FileSyncResult {
    return this.transaction(() => {
      const existing = new Map<string, { id: string; hash: string | null; status: string }>();
      for (const row of this.db.all('SELECT id, path, content_hash, parse_status FROM files WHERE project_id = ?', [
        projectId,
      ]) as Row[]) {
        existing.set(String(row.path), {
          id: String(row.id),
          hash: row.content_hash === null ? null : String(row.content_hash),
          status: String(row.parse_status),
        });
      }

      const result: FileSyncResult = { added: 0, changed: 0, unchanged: 0, removed: 0, removedIds: [] };
      const insert = this.db.prepare(
        `INSERT INTO files (id, project_id, path, language, size_bytes, line_count, content_hash, parse_status, parse_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const update = this.db.prepare(
        `UPDATE files SET language = ?, size_bytes = ?, line_count = ?, content_hash = ?, parse_status = ?, parse_error = ?
         WHERE id = ?`,
      );
      try {
        for (const file of files) {
          const prev = existing.get(file.path);
          existing.delete(file.path);
          if (!prev) {
            insert.run([randomUUID(), projectId, file.path, file.language, file.sizeBytes, file.lineCount,
              file.contentHash, file.status, file.reason]);
            result.added++;
          } else if (prev.hash === file.contentHash && isSkipped(prev.status) === isSkipped(file.status)) {
            // Same content and still parseable (or still skipped): keep its parse status, e.g. 'ok'.
            result.unchanged++;
          } else {
            update.run([file.language, file.sizeBytes, file.lineCount, file.contentHash, file.status, file.reason,
              prev.id]);
            result.changed++;
          }
        }
      } finally {
        insert.finalize();
        update.finalize();
      }

      for (const gone of existing.values()) {
        if (options.keepRemoved) result.removedIds.push(gone.id);
        else this.db.run('DELETE FROM files WHERE id = ?', [gone.id]);
        result.removed++;
      }
      return result;
    });
  }

  /** Deletes files (and, through the foreign key, any nodes still in them). */
  deleteFiles(fileIds: readonly string[]): void {
    if (fileIds.length === 0) return;
    this.transaction(() => {
      for (const id of fileIds) this.db.run('DELETE FROM files WHERE id = ?', [id]);
    });
  }

  /** Content hash of every indexed file, to tell which changed since the last scan. */
  fileHashes(projectId: string): Map<string, string | null> {
    const out = new Map<string, string | null>();
    for (const row of this.db.all('SELECT path, content_hash FROM files WHERE project_id = ?', [projectId]) as Row[]) {
      out.set(String(row.path), row.content_hash === null ? null : String(row.content_hash));
    }
    return out;
  }

  countFilesByStatus(projectId: string): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const row of this.db.all(
      'SELECT parse_status, COUNT(*) AS n FROM files WHERE project_id = ? GROUP BY parse_status',
      [projectId],
    ) as Row[]) {
      counts[String(row.parse_status)] = Number(row.n);
    }
    return counts;
  }

  countEdges(projectId: string): number {
    const row = this.db.get('SELECT COUNT(*) AS n FROM edges WHERE project_id = ?', [projectId]) as Row | null;
    return Number(row?.n ?? 0);
  }

  countNodes(projectId: string): number {
    const row = this.db.get('SELECT COUNT(*) AS n FROM nodes WHERE project_id = ?', [projectId]) as Row | null;
    return Number(row?.n ?? 0);
  }

  // ---- parser map (build step 2) ----

  /**
   * Writes the parser map: matches fresh nodes onto existing IDs (spec §1a), then inserts, updates
   * and deletes nodes, edges, unresolved calls and flows to match. One transaction, so a failed
   * write leaves the previous map intact.
   */
  applyParserMap(projectId: string, map: ParserMapInput): ApplyMapResult {
    return this.transaction(() => {
      const ts = now();
      const fileIds = new Map<string, string>();
      for (const row of this.db.all('SELECT id, path FROM files WHERE project_id = ?', [projectId]) as Row[]) {
        fileIds.set(String(row.path), String(row.id));
      }

      // ---- nodes ----
      const existingRows = this.db.all(
        `SELECT n.id, n.symbol_key, n.kind, n.body_hash, n.body_sig, n.description_status, f.path AS file_path
         FROM nodes n LEFT JOIN files f ON f.id = n.file_id
         WHERE n.project_id = ? AND n.source = 'parser'`,
        [projectId],
      ) as Row[];
      const existing: ExistingNode[] = existingRows.map((r) => ({
        id: String(r.id),
        symbolKey: String(r.symbol_key),
        kind: String(r.kind),
        filePath: r.file_path === null ? null : String(r.file_path),
        bodyHash: r.body_hash === null ? null : String(r.body_hash),
        bodySig: r.body_sig === null ? null : String(r.body_sig),
      }));
      const statusById = new Map(existingRows.map((r) => [String(r.id), String(r.description_status)]));
      const keyById = new Map(existing.map((n) => [n.id, n.symbolKey]));
      // Route prefixes gap fill filled in (spec §4a): the parser still sees `{?}`, so keep the filled path.
      const filledRoutes = new Map<string, { path: string; name: string }>();
      for (const r of this.db.all(
        "SELECT id, route_path, name FROM nodes WHERE project_id = ? AND kind = 'route' AND evidence_line IS NOT NULL",
        [projectId],
      ) as Row[]) {
        filledRoutes.set(String(r.id), { path: String(r.route_path), name: String(r.name) });
      }
      const { matches, deletedIds } = matchNodes(existing, map.graph.nodes.values());
      const addedIds: string[] = [];
      const changedIds: string[] = [];

      for (const id of deletedIds) this.db.run('DELETE FROM nodes WHERE id = ?', [id]);
      // Renamed nodes: move them to a temporary key first, so swapping two names can't collide.
      for (const [key, m] of matches) {
        if (!m.isNew && keyById.get(m.id) !== key) this.db.run('UPDATE nodes SET symbol_key = ? WHERE id = ?', [`~moving~${m.id}`, m.id]);
      }

      const insertNode = this.db.prepare(
        `INSERT INTO nodes (id, symbol_key, project_id, file_id, kind, layer, name, http_method, route_path,
           route_path_resolved, start_line, end_line, signature, params_json, returns_type, throws_json, is_async,
           is_exported, body_hash, body_sig, scc_id, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'parser', ?, ?)`,
      );
      const updateNode = this.db.prepare(
        `UPDATE nodes SET symbol_key = ?, file_id = ?, kind = ?, layer = ?, name = ?, http_method = ?, route_path = ?,
           route_path_resolved = ?, start_line = ?, end_line = ?, signature = ?, params_json = ?, returns_type = ?,
           throws_json = ?, is_async = ?, is_exported = ?, body_hash = ?, body_sig = ?, scc_id = ?, updated_at = ?
         WHERE id = ?`,
      );
      let nodesAdded = 0;
      let nodesChanged = 0;
      let descriptionsStale = 0;
      try {
        for (const node of map.graph.nodes.values()) {
          const m = matches.get(node.symbolKey)!;
          const values = [
            node.symbolKey,
            node.filePath ? fileIds.get(node.filePath) ?? null : null,
            node.kind,
            LAYER[node.kind],
            node.name,
            node.httpMethod,
            node.routePath,
            node.routePathResolved === null ? null : node.routePathResolved ? 1 : 0,
            node.startLine,
            node.endLine,
            node.signature,
            node.params ? JSON.stringify(node.params) : null,
            node.returnsType,
            node.throws ? JSON.stringify(node.throws) : null,
            node.isAsync ? 1 : 0,
            node.isExported ? 1 : 0,
            node.bodyHash,
            node.bodySig,
            map.sccOf.get(node.symbolKey) ?? null,
          ];
          const filled = m.isNew ? undefined : filledRoutes.get(m.id);
          if (filled && node.routePath?.includes('{?}')) {
            values[4] = filled.name;
            values[6] = filled.path;
          }
          if (m.isNew) {
            insertNode.run([m.id, values[0], projectId, ...values.slice(1), ts, ts]);
            nodesAdded++;
            addedIds.push(m.id);
          } else {
            updateNode.run([...values, ts, m.id]);
            if (m.bodyChanged) {
              nodesChanged++;
              changedIds.push(m.id);
              // Also when it was stale only because of a brief edit: a real code change outranks that.
              if (statusById.get(m.id) === 'done' || statusById.get(m.id) === 'stale') {
                this.db.run(
                  "UPDATE nodes SET description_status = 'stale', stale_reason = 'code_changed' WHERE id = ?",
                  [m.id],
                );
                descriptionsStale++;
              }
            }
          }
        }
      } finally {
        insertNode.finalize();
        updateNode.finalize();
      }
      const idOf = (key: string) => matches.get(key)!.id;

      // ---- edges ----
      const existingEdges = new Map<string, string>();
      for (const row of this.db.all("SELECT id, edge_key FROM edges WHERE project_id = ? AND source = 'parser'", [projectId]) as Row[]) {
        existingEdges.set(String(row.edge_key), String(row.id));
      }
      const edgeIds = new Map<GraphEdge, string>();
      const pairCount = new Map<string, number>();
      const keyed = [...map.graph.edges]
        .sort((a, b) => (a.from === b.from ? a.seq - b.seq : a.from < b.from ? -1 : 1))
        .map((edge) => {
          const pair = `${idOf(edge.from)}→${idOf(edge.to)}`;
          const n = (pairCount.get(pair) ?? 0) + 1;
          pairCount.set(pair, n);
          return { edge, key: `${pair}#${n}` };
        });
      const keep = new Set(keyed.map((k) => k.key));
      for (const [key, id] of existingEdges) if (!keep.has(key)) this.db.run('DELETE FROM edges WHERE id = ?', [id]);

      const insertEdge = this.db.prepare(
        `INSERT INTO edges (id, edge_key, project_id, from_node_id, to_node_id, kind, seq, call_line, call_text, args_json,
           is_async_fire_and_forget, is_back_edge, resolved_by, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'parser', ?, ?)`,
      );
      const updateEdge = this.db.prepare(
        `UPDATE edges SET kind = ?, seq = ?, call_line = ?, call_text = ?, args_json = ?, is_async_fire_and_forget = ?,
           is_back_edge = ?, resolved_by = ?, updated_at = ?
         WHERE id = ?`,
      );
      try {
        for (const { edge, key } of keyed) {
          const values = [
            edge.kind,
            edge.seq,
            edge.callLine,
            edge.callText,
            JSON.stringify(edge.args),
            edge.fireAndForget ? 1 : 0,
            edge.isBackEdge ? 1 : 0,
            edge.resolvedBy,
          ];
          const existingId = existingEdges.get(key);
          if (existingId) {
            updateEdge.run([...values, ts, existingId]);
            edgeIds.set(edge, existingId);
          } else {
            const id = randomUUID();
            insertEdge.run([id, key, projectId, idOf(edge.from), idOf(edge.to), ...values, ts, ts]);
            edgeIds.set(edge, id);
          }
        }
      } finally {
        insertEdge.finalize();
        updateEdge.finalize();
      }

      // ---- unresolved calls ----
      // Rebuilt from the parser, but a call gap fill already settled keeps its status, so it isn't
      // sent to the LLM again. A call matches by caller, text and reason (lines move with edits).
      const unresolvedKey = (from: string, text: string, reason: string) => `${from}\u0000${text}\u0000${reason}`;
      const previous = new Map<string, string>();
      for (const r of this.db.all('SELECT from_node_id, call_text, reason, status FROM unresolved_calls WHERE project_id = ?', [projectId]) as Row[]) {
        previous.set(unresolvedKey(String(r.from_node_id), String(r.call_text), String(r.reason)), String(r.status));
      }
      this.db.run('DELETE FROM unresolved_calls WHERE project_id = ?', [projectId]);
      const resolvedCalls = new Set<string>();
      for (const u of map.graph.unresolved) {
        if (!matches.has(u.from)) continue;
        const from = idOf(u.from);
        const status = previous.get(unresolvedKey(from, u.callText, u.reason)) ?? 'open';
        if (status === 'resolved') resolvedCalls.add(`${from}\u0000${u.callText}`);
        this.db.run(
          `INSERT INTO unresolved_calls (id, project_id, from_node_id, call_line, call_text, reason, status)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [randomUUID(), projectId, from, u.callLine, u.callText, u.reason, status],
        );
      }
      // An inferred edge stays only while its call is still one the parser can't resolve.
      for (const r of this.db.all("SELECT id, from_node_id, call_text FROM edges WHERE project_id = ? AND source = 'llm_inferred'", [projectId]) as Row[]) {
        if (!resolvedCalls.has(`${String(r.from_node_id)}\u0000${String(r.call_text)}`)) this.db.run('DELETE FROM edges WHERE id = ?', [String(r.id)]);
      }

      // ---- cycles, back edges and flows: from everything stored, inferred edges included ----
      this.recompute(projectId, ts);

      // ---- files ----
      for (const p of map.parsedPaths) {
        const id = fileIds.get(p);
        if (id) this.db.run("UPDATE files SET parse_status = 'ok', parse_error = NULL, last_parsed_at = ? WHERE id = ?", [ts, id]);
      }
      for (const e of map.parseErrors) {
        const id = fileIds.get(e.path);
        if (id) this.db.run("UPDATE files SET parse_status = 'error', parse_error = ?, last_parsed_at = ? WHERE id = ?", [e.error, ts, id]);
      }

      return {
        nodesTotal: map.graph.nodes.size,
        edgesTotal: map.graph.edges.length,
        unresolved: map.graph.unresolved.length,
        nodesAdded,
        nodesRemoved: deletedIds.length,
        nodesChanged,
        descriptionsStale,
        addedIds,
        changedIds,
        removedIds: deletedIds,
      };
    });
  }

  /**
   * Writes each route's flow. A flow whose steps connect the same nodes in the same order keeps its
   * summary status even if edge IDs changed (inferred edges are recreated every scan); a flow that
   * really changed goes stale, so its summary is rewritten.
   */
  private writeFlows(projectId: string, flows: { routeId: string; steps: { edgeId: string; from: string; to: string; depth: number }[] }[], ts: string): void {
    for (const { routeId, steps } of flows) {
      const old = this.db.get('SELECT summary_status FROM flows WHERE id = ?', [routeId]) as Row | null;
      const oldSteps = this.db.all(
        `SELECT fs.edge_id, e.from_node_id, e.to_node_id, fs.depth FROM flow_steps fs JOIN edges e ON e.id = fs.edge_id
         WHERE fs.flow_id = ? ORDER BY fs.step_order`,
        [routeId],
      ) as Row[];
      const shape = (list: { from: string; to: string; depth: number }[]) => list.map((s) => `${s.from}>${s.to}@${s.depth}`).join(',');
      const oldShape = shape(oldSteps.map((r) => ({ from: String(r.from_node_id), to: String(r.to_node_id), depth: Number(r.depth) })));
      const reshaped = oldShape !== shape(steps);
      const relinked = oldSteps.map((r) => String(r.edge_id)).join(',') !== steps.map((s) => s.edgeId).join(',');
      if (!old) {
        this.db.run(
          `INSERT INTO flows (id, project_id, route_node_id, summary_status, step_count, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)`,
          [routeId, projectId, routeId, steps.length, ts],
        );
      } else {
        const status = reshaped && String(old.summary_status) === 'done' ? 'stale' : String(old.summary_status);
        this.db.run('UPDATE flows SET step_count = ?, summary_status = ?, updated_at = ? WHERE id = ?', [steps.length, status, ts, routeId]);
        if (reshaped && status === 'stale') {
          this.db.run("UPDATE nodes SET description_status = 'stale', stale_reason = 'neighbor_changed' WHERE id = ? AND description_status = 'done'", [routeId]);
        }
      }
      if (reshaped || relinked) {
        this.db.run('DELETE FROM flow_steps WHERE flow_id = ?', [routeId]);
        steps.forEach((s, i) => {
          this.db.run('INSERT INTO flow_steps (flow_id, step_order, edge_id, depth) VALUES (?, ?, ?, ?)', [routeId, i + 1, s.edgeId, s.depth]);
        });
      }
    }
  }

  /**
   * Recomputes cycles, back edges and flows from what's in the database, after gap fill added
   * inferred edges (spec §4: validate → analyze graph → build flows).
   */
  refreshAnalysis(projectId: string): void {
    this.transaction(() => this.recompute(projectId, now()));
  }

  /** The body of refreshAnalysis, for use inside a transaction that's already open. */
  private recompute(projectId: string, ts: string): void {
    // Keyed by symbol_key, like the parser pass, so both pick the same back edges.
    const graph: ParserGraph = { nodes: new Map(), edges: [], unresolved: [] };
    const keyOf = new Map<string, string>();
    const idOf = new Map<string, string>();
    for (const r of this.db.all('SELECT id, symbol_key, kind FROM nodes WHERE project_id = ?', [projectId]) as Row[]) {
      keyOf.set(String(r.id), String(r.symbol_key));
      idOf.set(String(r.symbol_key), String(r.id));
      graph.nodes.set(String(r.symbol_key), { symbolKey: String(r.symbol_key), kind: String(r.kind) } as GraphNode);
    }
    const idOfEdge = new Map<GraphEdge, string>();
    for (const r of this.db.all('SELECT id, from_node_id, to_node_id, kind, seq, call_line FROM edges WHERE project_id = ?', [projectId]) as Row[]) {
      const edge: GraphEdge = {
        from: keyOf.get(String(r.from_node_id))!,
        to: keyOf.get(String(r.to_node_id))!,
        kind: String(r.kind) as GraphEdge['kind'],
        order: Number(r.seq),
        seq: Number(r.seq),
        callLine: r.call_line === null ? null : Number(r.call_line),
        callText: null,
        args: [],
        fireAndForget: false,
        resolvedBy: 'parser',
      };
      graph.edges.push(edge);
      idOfEdge.set(edge, String(r.id));
    }
    const analysis = analyzeGraph(graph);
    const flows = buildFlows(graph);
    this.db.run('UPDATE nodes SET scc_id = NULL WHERE project_id = ? AND scc_id IS NOT NULL', [projectId]);
    for (const [key, sccId] of analysis.sccOf) this.db.run('UPDATE nodes SET scc_id = ? WHERE id = ?', [sccId, idOf.get(key)!]);
    for (const e of graph.edges) this.db.run('UPDATE edges SET is_back_edge = ? WHERE id = ?', [e.isBackEdge ? 1 : 0, idOfEdge.get(e)!]);
    this.writeFlows(
      projectId,
      [...flows].map(([routeKey, steps]) => ({
        routeId: idOf.get(routeKey)!,
        steps: steps.map((s) => ({ edgeId: idOfEdge.get(s.edge)!, from: idOf.get(s.edge.from)!, to: idOf.get(s.edge.to)!, depth: s.depth })),
      })),
      ts,
    );
  }

  /** Totals and the route list for the map overview (spec §3b map.getOverview). */
  getOverview(projectId: string): MapOverview {
    const kinds = new Map<string, number>();
    for (const row of this.db.all('SELECT kind, COUNT(*) AS n FROM nodes WHERE project_id = ? GROUP BY kind', [projectId]) as Row[]) {
      kinds.set(String(row.kind), Number(row.n));
    }
    const one = (sql: string) => Number((this.db.get(sql, [projectId]) as Row | null)?.n ?? 0);
    const routes = (this.db.all(
      `SELECT n.id, n.http_method, n.route_path, n.route_path_resolved, COALESCE(f.step_count, 0) AS step_count,
              f.summary_status, fi.path AS file_path, n.feature_group_id
       FROM nodes n
       LEFT JOIN flows f ON f.route_node_id = n.id
       LEFT JOIN files fi ON fi.id = n.file_id
       WHERE n.project_id = ? AND n.kind = 'route'
       ORDER BY n.route_path, n.http_method`,
      [projectId],
    ) as Row[]).map((r) => ({
      id: String(r.id),
      method: String(r.http_method),
      path: String(r.route_path),
      resolved: Number(r.route_path_resolved) === 1,
      stepCount: Number(r.step_count),
      filePath: r.file_path === null ? null : String(r.file_path),
      stale: r.summary_status === 'stale',
      groupId: r.feature_group_id === null ? null : String(r.feature_group_id),
    }));
    return {
      totals: {
        routes: kinds.get('route') ?? 0,
        functions: (kinds.get('function') ?? 0) + (kinds.get('method') ?? 0) + (kinds.get('job') ?? 0),
        middleware: kinds.get('middleware') ?? 0,
        dependencies: kinds.get('dependency') ?? 0,
        databases: kinds.get('db') ?? 0,
        services: kinds.get('external') ?? 0,
        edges: one('SELECT COUNT(*) AS n FROM edges WHERE project_id = ?'),
        unresolved: one("SELECT COUNT(*) AS n FROM unresolved_calls WHERE project_id = ? AND status = 'open'"),
        cycles: one('SELECT COUNT(DISTINCT scc_id) AS n FROM nodes WHERE project_id = ? AND scc_id IS NOT NULL'),
        // What the Update button would work on (same rule as MapReader.staleCount).
        stale: one("SELECT COUNT(*) AS n FROM nodes WHERE project_id = ? AND description_status != 'done' AND kind NOT IN ('db', 'external')"),
        parseErrors: one("SELECT COUNT(*) AS n FROM files WHERE project_id = ? AND parse_status = 'error'"),
      },
      routes,
    };
  }
}

/** What applyParserMap needs from a ParserMap (kept structural so the store doesn't import the pipeline). */
export interface ParserMapInput {
  graph: ParserGraph;
  sccOf: ReadonlyMap<string, string>;
  flows: ReadonlyMap<string, readonly FlowStep[]>;
  parsedPaths: readonly string[];
  parseErrors: readonly { path: string; error: string }[];
}

const isSkipped = (status: string): boolean => status === 'ignored' || status === 'unsupported';

function parseJsonArray(value: unknown): string[] {
  try {
    const parsed = JSON.parse(String(value ?? '[]'));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function toProject(row: Row): ProjectRow {
  return {
    id: String(row.id),
    rootPath: String(row.root_path),
    name: String(row.name),
    detectedLanguages: parseJsonArray(row.detected_languages_json),
    detectedFrameworks: parseJsonArray(row.detected_frameworks_json),
    lastScanId: row.last_scan_id === null ? null : String(row.last_scan_id),
  };
}

function toScan(row: Row): ScanInfo {
  const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
  return {
    id: String(row.id),
    type: String(row.type) as ScanInfo['type'],
    status: String(row.status) as ScanStatus,
    stage: str(row.stage) as ScanStage | null,
    filesTotal: Number(row.files_total),
    filesParsed: Number(row.files_parsed),
    filesSkipped: Number(row.files_skipped),
    nodesTotal: Number(row.nodes_total),
    nodesDescribed: Number(row.nodes_described),
    edgesTotal: Number(row.edges_total),
    edgesInferred: Number(row.edges_inferred),
    edgesRejected: Number(row.edges_rejected),
    callsUnresolved: Number(row.calls_unresolved),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    costUsd: Number(row.cost_usd),
    error: str(row.error),
    startedAt: String(row.started_at),
    finishedAt: str(row.finished_at),
  };
}
