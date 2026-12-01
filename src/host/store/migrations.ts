// Schema migrations (spec §1). Each migration runs once, in order, inside a transaction.
// Never edit a migration that has shipped: add a new one instead.

export interface Migration {
  version: number;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: /* sql */ `
      CREATE TABLE projects (
        id                       TEXT PRIMARY KEY,
        root_path                TEXT NOT NULL UNIQUE,
        name                     TEXT NOT NULL,
        detected_languages_json  TEXT NOT NULL DEFAULT '[]',
        detected_frameworks_json TEXT NOT NULL DEFAULT '[]',
        app_brief_path           TEXT NOT NULL DEFAULT '.flowmap/app-brief.md',
        app_brief_hash           TEXT,
        last_scan_id             TEXT REFERENCES scans(id) ON DELETE SET NULL,
        created_at               TEXT NOT NULL,
        updated_at               TEXT NOT NULL
      );

      CREATE TABLE scans (
        id                 TEXT PRIMARY KEY,
        project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        type               TEXT NOT NULL CHECK (type IN ('full', 'incremental')),
        status             TEXT NOT NULL CHECK (status IN ('queued', 'running', 'complete', 'failed', 'cancelled')),
        stage              TEXT,
        git_commit         TEXT,
        files_total        INTEGER NOT NULL DEFAULT 0,
        files_parsed       INTEGER NOT NULL DEFAULT 0,
        files_skipped      INTEGER NOT NULL DEFAULT 0,
        nodes_total        INTEGER NOT NULL DEFAULT 0,
        nodes_described    INTEGER NOT NULL DEFAULT 0,
        edges_total        INTEGER NOT NULL DEFAULT 0,
        edges_inferred     INTEGER NOT NULL DEFAULT 0,
        edges_rejected     INTEGER NOT NULL DEFAULT 0,
        calls_unresolved   INTEGER NOT NULL DEFAULT 0,
        input_tokens       INTEGER NOT NULL DEFAULT 0,
        output_tokens      INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd           REAL NOT NULL DEFAULT 0,
        error              TEXT,
        started_at         TEXT NOT NULL,
        finished_at        TEXT
      );

      CREATE TABLE files (
        id             TEXT PRIMARY KEY,
        project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        path           TEXT NOT NULL,
        language       TEXT NOT NULL,
        size_bytes     INTEGER NOT NULL,
        line_count     INTEGER NOT NULL,
        content_hash   TEXT,
        parse_status   TEXT NOT NULL CHECK (parse_status IN ('pending', 'ok', 'unsupported', 'ignored', 'error')),
        parse_error    TEXT,
        last_parsed_at TEXT,
        UNIQUE (project_id, path)
      );

      CREATE TABLE nodes (
        id                    TEXT PRIMARY KEY,
        symbol_key            TEXT NOT NULL,
        project_id            TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        file_id               TEXT REFERENCES files(id) ON DELETE CASCADE,
        kind                  TEXT NOT NULL CHECK (kind IN ('route', 'middleware', 'dependency', 'function', 'method', 'db', 'external', 'job')),
        layer                 INTEGER NOT NULL,
        name                  TEXT NOT NULL,
        http_method           TEXT,
        route_path            TEXT,
        route_path_resolved   INTEGER,
        start_line            INTEGER,
        end_line              INTEGER,
        signature             TEXT,
        params_json           TEXT,
        returns_type          TEXT,
        throws_json           TEXT,
        is_async              INTEGER NOT NULL DEFAULT 0,
        is_exported           INTEGER NOT NULL DEFAULT 0,
        body_hash             TEXT,
        scc_id                TEXT,
        source                TEXT NOT NULL CHECK (source IN ('parser', 'llm_inferred')),
        evidence_line         INTEGER,
        description           TEXT,
        inputs_desc_json      TEXT,
        outputs_desc_json     TEXT,
        description_body_hash TEXT,
        description_status    TEXT NOT NULL DEFAULT 'pending' CHECK (description_status IN ('pending', 'done', 'stale', 'failed')),
        stale_reason          TEXT CHECK (stale_reason IN ('code_changed', 'neighbor_changed', 'brief_changed')),
        created_at            TEXT NOT NULL,
        updated_at            TEXT NOT NULL,
        UNIQUE (project_id, symbol_key)
      );

      CREATE TABLE edges (
        id                       TEXT PRIMARY KEY,
        edge_key                 TEXT NOT NULL,
        project_id               TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        from_node_id             TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        to_node_id               TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        kind                     TEXT NOT NULL CHECK (kind IN ('call', 'handler', 'middleware', 'dependency')),
        call_line                INTEGER,
        call_text                TEXT,
        args_json                TEXT,
        data_desc                TEXT,
        condition                TEXT,
        is_async_fire_and_forget INTEGER NOT NULL DEFAULT 0,
        is_back_edge             INTEGER NOT NULL DEFAULT 0,
        resolved_by              TEXT CHECK (resolved_by IN ('parser', 'imports', 'definition_provider', 'llm')),
        source                   TEXT NOT NULL CHECK (source IN ('parser', 'llm_inferred')),
        created_at               TEXT NOT NULL,
        updated_at               TEXT NOT NULL,
        UNIQUE (project_id, edge_key)
      );

      CREATE TABLE unresolved_calls (
        id           TEXT PRIMARY KEY,
        project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        from_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        call_line    INTEGER NOT NULL,
        call_text    TEXT NOT NULL,
        reason       TEXT NOT NULL CHECK (reason IN ('dynamic_target', 'unknown_import', 'unknown_receiver_type', 'dynamic_route_prefix')),
        status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'gave_up'))
      );

      CREATE TABLE flows (
        id             TEXT PRIMARY KEY,
        project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        route_node_id  TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        summary        TEXT,
        summary_status TEXT NOT NULL DEFAULT 'pending' CHECK (summary_status IN ('pending', 'done', 'stale')),
        step_count     INTEGER NOT NULL DEFAULT 0,
        updated_at     TEXT NOT NULL
      );

      CREATE TABLE flow_steps (
        flow_id    TEXT NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
        step_order INTEGER NOT NULL,
        edge_id    TEXT NOT NULL REFERENCES edges(id) ON DELETE CASCADE,
        depth      INTEGER NOT NULL,
        PRIMARY KEY (flow_id, step_order)
      );

      CREATE TABLE llm_calls (
        id                 TEXT PRIMARY KEY,
        project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        scan_id            TEXT REFERENCES scans(id) ON DELETE SET NULL,
        purpose            TEXT NOT NULL CHECK (purpose IN ('brief', 'gap_fill', 'describe_node', 'describe_group', 'describe_flow', 'impact_review')),
        target_id          TEXT,
        provider           TEXT NOT NULL,
        model              TEXT NOT NULL,
        input_tokens       INTEGER NOT NULL DEFAULT 0,
        output_tokens      INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd           REAL NOT NULL DEFAULT 0,
        latency_ms         INTEGER,
        status             TEXT NOT NULL CHECK (status IN ('ok', 'error', 'cancelled')),
        error              TEXT,
        created_at         TEXT NOT NULL
      );

      CREATE TABLE handoffs (
        id          TEXT PRIMARY KEY,
        project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        target_type TEXT NOT NULL CHECK (target_type IN ('node', 'flow')),
        target_id   TEXT NOT NULL,
        prompt      TEXT NOT NULL,
        file_path   TEXT NOT NULL,
        destination TEXT NOT NULL CHECK (destination IN ('claude_code', 'clipboard')),
        created_at  TEXT NOT NULL
      );

      CREATE INDEX idx_nodes_body_hash   ON nodes (project_id, body_hash);
      CREATE INDEX idx_nodes_file        ON nodes (project_id, file_id);
      CREATE INDEX idx_nodes_kind        ON nodes (project_id, kind);
      CREATE INDEX idx_nodes_scc         ON nodes (scc_id);
      CREATE INDEX idx_edges_from        ON edges (from_node_id);
      CREATE INDEX idx_edges_to          ON edges (to_node_id);
      CREATE INDEX idx_unresolved_status ON unresolved_calls (project_id, status);
      CREATE INDEX idx_llm_calls_scan    ON llm_calls (scan_id);
      CREATE INDEX idx_scans_project     ON scans (project_id, started_at);
    `,
  },
  {
    // Build step 2 (parser map).
    // body_sig: MinHash signature of the body's tokens, for the "similar body" match (spec §1a step 3).
    //   The old code is gone by the time a file is re-parsed, so the signature is stored instead.
    // seq: order of an edge among its caller's outgoing edges (call order in the source, or the
    //   position in a route's middleware chain). FlowBuilder walks edges in this order.
    version: 2,
    sql: /* sql */ `
      ALTER TABLE nodes ADD COLUMN body_sig TEXT;
      ALTER TABLE edges ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX idx_flows_route ON flows (route_node_id);
    `,
  },
  {
    // Build step 4 (LLM passes): feature groups (spec §4d), and the `group_features` LLM call purpose.
    // SQLite can't change a CHECK constraint, so llm_calls is rebuilt (nothing references it).
    version: 3,
    sql: /* sql */ `
      CREATE TABLE feature_groups (
        id          TEXT PRIMARY KEY,
        project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name        TEXT NOT NULL,
        description TEXT,
        kind        TEXT NOT NULL CHECK (kind IN ('feature', 'shared', 'other')),
        sort_order  INTEGER NOT NULL DEFAULT 0,
        source      TEXT NOT NULL DEFAULT 'llm' CHECK (source IN ('llm', 'user')),
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );
      CREATE INDEX idx_feature_groups_project ON feature_groups (project_id);

      ALTER TABLE nodes ADD COLUMN feature_group_id TEXT REFERENCES feature_groups(id) ON DELETE SET NULL;
      ALTER TABLE nodes ADD COLUMN group_source TEXT CHECK (group_source IN ('derived', 'llm', 'user'));
      CREATE INDEX idx_nodes_group ON nodes (feature_group_id);

      CREATE TABLE llm_calls_v3 (
        id                 TEXT PRIMARY KEY,
        project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        scan_id            TEXT REFERENCES scans(id) ON DELETE SET NULL,
        purpose            TEXT NOT NULL CHECK (purpose IN ('brief', 'gap_fill', 'describe_node', 'describe_group', 'describe_flow', 'impact_review', 'group_features')),
        target_id          TEXT,
        provider           TEXT NOT NULL,
        model              TEXT NOT NULL,
        input_tokens       INTEGER NOT NULL DEFAULT 0,
        output_tokens      INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd           REAL NOT NULL DEFAULT 0,
        latency_ms         INTEGER,
        status             TEXT NOT NULL CHECK (status IN ('ok', 'error', 'cancelled')),
        error              TEXT,
        created_at         TEXT NOT NULL
      );
      INSERT INTO llm_calls_v3 SELECT * FROM llm_calls;
      DROP TABLE llm_calls;
      ALTER TABLE llm_calls_v3 RENAME TO llm_calls;
      CREATE INDEX idx_llm_calls_scan ON llm_calls (scan_id);
    `,
  },
];
