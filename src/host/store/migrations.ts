// Schema migrations (spec §1). Each migration runs once, in order, inside a transaction.
// Never edit a migration that has shipped: add a new one instead.

export interface Migration {
  version: number;
  sql: string;
  /**
   * Run with foreign keys off (checked afterwards), for migrations that rebuild a table other tables
   * point at. Dropping `nodes` with foreign keys on would cascade-delete every edge.
   */
  rebuildsTables?: boolean;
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
        app_brief_path           TEXT NOT NULL DEFAULT '.codedra/app-brief.md',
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
  {
    // Build step 7 (frontend mapping, spec §4e). New node kinds, edge kinds, an unresolved reason and an
    // LLM purpose: their CHECK constraints can't be altered, so nodes, edges, unresolved_calls and
    // llm_calls are rebuilt (foreign keys off, so nothing cascades). Then the frontend columns and
    // frontend_calls.
    version: 4,
    rebuildsTables: true,
    sql: /* sql */ `
      CREATE TABLE nodes_v4 (
        id                    TEXT PRIMARY KEY,
        symbol_key            TEXT NOT NULL,
        project_id            TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        file_id               TEXT REFERENCES files(id) ON DELETE CASCADE,
        kind                  TEXT NOT NULL CHECK (kind IN ('route', 'middleware', 'dependency', 'function', 'method', 'db', 'external', 'job',
                                                            'screen', 'component', 'app', 'ui_helper')),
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
        body_sig              TEXT,
        scc_id                TEXT,
        feature_group_id      TEXT REFERENCES feature_groups(id) ON DELETE SET NULL,
        group_source          TEXT CHECK (group_source IN ('derived', 'llm', 'user')),
        source                TEXT NOT NULL CHECK (source IN ('parser', 'llm_inferred')),
        evidence_line         INTEGER,
        description           TEXT,
        inputs_desc_json      TEXT,
        outputs_desc_json     TEXT,
        description_body_hash TEXT,
        description_status    TEXT NOT NULL DEFAULT 'pending' CHECK (description_status IN ('pending', 'done', 'stale', 'failed')),
        stale_reason          TEXT CHECK (stale_reason IN ('code_changed', 'neighbor_changed', 'brief_changed')),
        frontend_app          TEXT,
        screen_names_json     TEXT,
        screen_source         TEXT CHECK (screen_source IN ('navigation', 'suggested')),
        frontend_reachable    INTEGER,
        created_at            TEXT NOT NULL,
        updated_at            TEXT NOT NULL,
        UNIQUE (project_id, symbol_key)
      );
      INSERT INTO nodes_v4 (id, symbol_key, project_id, file_id, kind, layer, name, http_method, route_path, route_path_resolved,
          start_line, end_line, signature, params_json, returns_type, throws_json, is_async, is_exported, body_hash, body_sig,
          scc_id, feature_group_id, group_source, source, evidence_line, description, inputs_desc_json, outputs_desc_json,
          description_body_hash, description_status, stale_reason, created_at, updated_at)
        SELECT id, symbol_key, project_id, file_id, kind, layer, name, http_method, route_path, route_path_resolved,
          start_line, end_line, signature, params_json, returns_type, throws_json, is_async, is_exported, body_hash, body_sig,
          scc_id, feature_group_id, group_source, source, evidence_line, description, inputs_desc_json, outputs_desc_json,
          description_body_hash, description_status, stale_reason, created_at, updated_at
        FROM nodes;
      DROP TABLE nodes;
      ALTER TABLE nodes_v4 RENAME TO nodes;
      CREATE INDEX idx_nodes_body_hash ON nodes (project_id, body_hash);
      CREATE INDEX idx_nodes_file      ON nodes (project_id, file_id);
      CREATE INDEX idx_nodes_kind      ON nodes (project_id, kind);
      CREATE INDEX idx_nodes_scc       ON nodes (scc_id);
      CREATE INDEX idx_nodes_group     ON nodes (feature_group_id);

      CREATE TABLE edges_v4 (
        id                       TEXT PRIMARY KEY,
        edge_key                 TEXT NOT NULL,
        project_id               TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        from_node_id             TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        to_node_id               TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        kind                     TEXT NOT NULL CHECK (kind IN ('call', 'handler', 'middleware', 'dependency', 'renders', 'http', 'navigates')),
        seq                      INTEGER NOT NULL DEFAULT 0,
        call_line                INTEGER,
        call_text                TEXT,
        args_json                TEXT,
        data_desc                TEXT,
        condition                TEXT,
        is_async_fire_and_forget INTEGER NOT NULL DEFAULT 0,
        is_back_edge             INTEGER NOT NULL DEFAULT 0,
        resolved_by              TEXT CHECK (resolved_by IN ('parser', 'imports', 'definition_provider', 'llm')),
        source                   TEXT NOT NULL CHECK (source IN ('parser', 'llm_inferred')),
        trigger_json             TEXT,
        created_at               TEXT NOT NULL,
        updated_at               TEXT NOT NULL,
        UNIQUE (project_id, edge_key)
      );
      INSERT INTO edges_v4 (id, edge_key, project_id, from_node_id, to_node_id, kind, seq, call_line, call_text, args_json,
          data_desc, condition, is_async_fire_and_forget, is_back_edge, resolved_by, source, created_at, updated_at)
        SELECT id, edge_key, project_id, from_node_id, to_node_id, kind, seq, call_line, call_text, args_json,
          data_desc, condition, is_async_fire_and_forget, is_back_edge, resolved_by, source, created_at, updated_at
        FROM edges;
      DROP TABLE edges;
      ALTER TABLE edges_v4 RENAME TO edges;
      CREATE INDEX idx_edges_from ON edges (from_node_id);
      CREATE INDEX idx_edges_to   ON edges (to_node_id);

      CREATE TABLE unresolved_calls_v4 (
        id           TEXT PRIMARY KEY,
        project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        from_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        call_line    INTEGER NOT NULL,
        call_text    TEXT NOT NULL,
        reason       TEXT NOT NULL CHECK (reason IN ('dynamic_target', 'unknown_import', 'unknown_receiver_type', 'dynamic_route_prefix', 'dynamic_url')),
        status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'gave_up'))
      );
      INSERT INTO unresolved_calls_v4 SELECT id, project_id, from_node_id, call_line, call_text, reason, status FROM unresolved_calls;
      DROP TABLE unresolved_calls;
      ALTER TABLE unresolved_calls_v4 RENAME TO unresolved_calls;
      CREATE INDEX idx_unresolved_status ON unresolved_calls (project_id, status);

      CREATE TABLE llm_calls_v4 (
        id                 TEXT PRIMARY KEY,
        project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        scan_id            TEXT REFERENCES scans(id) ON DELETE SET NULL,
        purpose            TEXT NOT NULL CHECK (purpose IN ('brief', 'gap_fill', 'describe_node', 'describe_group', 'describe_flow',
                                                            'impact_review', 'group_features', 'describe_screen')),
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
      INSERT INTO llm_calls_v4 SELECT * FROM llm_calls;
      DROP TABLE llm_calls;
      ALTER TABLE llm_calls_v4 RENAME TO llm_calls;
      CREATE INDEX idx_llm_calls_scan ON llm_calls (scan_id);

      ALTER TABLE projects ADD COLUMN frontend_apps_json TEXT NOT NULL DEFAULT '[]';

      CREATE TABLE frontend_calls (
        id                TEXT PRIMARY KEY,
        call_key          TEXT NOT NULL,
        project_id        TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        from_node_id      TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        route_node_id     TEXT REFERENCES nodes(id) ON DELETE SET NULL,
        external_node_id  TEXT REFERENCES nodes(id) ON DELETE SET NULL,
        helper_node_id    TEXT REFERENCES nodes(id) ON DELETE SET NULL,
        method            TEXT,
        path_as_written   TEXT,
        path_pattern      TEXT,
        trigger_kind      TEXT NOT NULL CHECK (trigger_kind IN ('open', 'action')),
        trigger_key       TEXT NOT NULL,
        action_label      TEXT NOT NULL,
        action_label_llm  TEXT,
        via_json          TEXT NOT NULL DEFAULT '[]',
        call_line         INTEGER,
        evidence_file     TEXT,
        evidence_line     INTEGER,
        match             TEXT NOT NULL CHECK (match IN ('exact', 'inferred', 'none', 'unresolved', 'external')),
        source            TEXT NOT NULL DEFAULT 'parser' CHECK (source IN ('parser', 'llm_inferred')),
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL,
        UNIQUE (project_id, call_key)
      );
      CREATE INDEX idx_frontend_calls_from  ON frontend_calls (project_id, from_node_id);
      CREATE INDEX idx_frontend_calls_route ON frontend_calls (route_node_id);
    `,
  },
  {
    // Editing the app brief no longer makes descriptions stale (2026-12-02): the new brief is used for
    // new and changed code only. Descriptions and flow summaries a past brief edit marked are current again.
    version: 5,
    sql: /* sql */ `
      UPDATE flows SET summary_status = 'done'
        WHERE summary_status = 'stale' AND summary IS NOT NULL
          AND route_node_id IN (SELECT id FROM nodes WHERE stale_reason = 'brief_changed');
      UPDATE nodes SET description_status = 'done', stale_reason = NULL
        WHERE stale_reason = 'brief_changed' AND description IS NOT NULL;
    `,
  },
  {
    // Message entry points (2026-12-02): the messages from an extension that each screen or component
    // listens for, shown in the Inspector ("Listens for"). Handlers and commands themselves are route
    // nodes with the method MSG or CMD, so they need no schema change.
    version: 6,
    sql: /* sql */ `
      CREATE TABLE frontend_listens (
        id            TEXT PRIMARY KEY,
        project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        from_node_id  TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        name          TEXT NOT NULL,
        file          TEXT,
        line          INTEGER
      );
      CREATE INDEX idx_frontend_listens_from ON frontend_listens (from_node_id);
    `,
  },
  {
    // Database schema (2026-12-06, Database Schema plan). Databases and tables are `db` nodes as before;
    // these tables hold what the ORM models declare. `edges.access` marks calls into a table as reads
    // or writes.
    version: 7,
    sql: /* sql */ `
      ALTER TABLE edges ADD COLUMN access TEXT CHECK (access IN ('read', 'write'));

      CREATE TABLE db_databases (
        node_id     TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
        project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        orm         TEXT NOT NULL,
        dialect     TEXT,
        files_json  TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX idx_db_databases_project ON db_databases (project_id);

      CREATE TABLE db_tables (
        node_id          TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
        project_id       TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        database_node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
        orm              TEXT NOT NULL,
        model            TEXT NOT NULL,
        table_name       TEXT NOT NULL,
        columns_json     TEXT NOT NULL DEFAULT '[]',
        relations_json   TEXT NOT NULL DEFAULT '[]',
        constraints_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX idx_db_tables_project  ON db_tables (project_id);
      CREATE INDEX idx_db_tables_database ON db_tables (database_node_id);
    `,
  },
  {
    // The agent (2026-12-09, Phase 2 spec §7): sessions, their conversation and tool calls, changes (one
    // worktree each) and the commands the user always allows. `llm_calls` gains the agent's purposes and a
    // session, which means rebuilding it (a CHECK constraint can't be altered).
    version: 8,
    rebuildsTables: true,
    sql: /* sql */ `
      CREATE TABLE agent_sessions (
        id                 TEXT PRIMARY KEY,
        project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title              TEXT NOT NULL,
        model              TEXT NOT NULL,
        mode               TEXT NOT NULL DEFAULT 'build' CHECK (mode IN ('plan', 'build')),
        status             TEXT NOT NULL CHECK (status IN ('running', 'waiting_user', 'idle', 'stopped', 'failed')),
        error              TEXT,
        base_effort        TEXT NOT NULL,
        effort             TEXT NOT NULL,
        system_json        TEXT NOT NULL,
        origin_target_id   TEXT,
        plan_json          TEXT,
        input_tokens       INTEGER NOT NULL DEFAULT 0,
        output_tokens      INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd           REAL NOT NULL DEFAULT 0,
        budget_usd         REAL NOT NULL,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL
      );
      CREATE INDEX idx_agent_sessions_project ON agent_sessions (project_id, updated_at);

      CREATE TABLE agent_messages (
        id           TEXT PRIMARY KEY,
        session_id   TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        seq          INTEGER NOT NULL,
        role         TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
        content_json TEXT NOT NULL,
        created_at   TEXT NOT NULL,
        UNIQUE (session_id, seq)
      );

      CREATE TABLE agent_tool_calls (
        id             TEXT PRIMARY KEY,
        session_id     TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        message_id     TEXT NOT NULL REFERENCES agent_messages(id) ON DELETE CASCADE,
        tool           TEXT NOT NULL,
        input_json     TEXT NOT NULL,
        status         TEXT NOT NULL CHECK (status IN ('running', 'ok', 'error', 'denied', 'blocked_plan_mode', 'cancelled')),
        permission     TEXT CHECK (permission IN ('auto', 'allowed_once', 'allowed_always', 'denied')),
        result_preview TEXT,
        duration_ms    INTEGER,
        created_at     TEXT NOT NULL
      );
      CREATE INDEX idx_agent_tool_calls_session ON agent_tool_calls (session_id);

      CREATE TABLE changes (
        id                     TEXT PRIMARY KEY,
        session_id             TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        base_commit            TEXT NOT NULL,
        worktree_path          TEXT NOT NULL,
        status                 TEXT NOT NULL CHECK (status IN ('open', 'applied', 'discarded', 'failed')),
        files_changed          INTEGER NOT NULL DEFAULT 0,
        lines_added            INTEGER NOT NULL DEFAULT 0,
        lines_removed          INTEGER NOT NULL DEFAULT 0,
        files_json             TEXT NOT NULL DEFAULT '[]',
        map_diff_json          TEXT,
        applied_with_conflicts INTEGER NOT NULL DEFAULT 0,
        created_at             TEXT NOT NULL,
        finished_at            TEXT
      );
      CREATE INDEX idx_changes_session ON changes (session_id);

      CREATE TABLE command_permissions (
        id         TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        prefix     TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (project_id, prefix)
      );

      CREATE TABLE llm_calls_v8 (
        id                 TEXT PRIMARY KEY,
        project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        scan_id            TEXT REFERENCES scans(id) ON DELETE SET NULL,
        purpose            TEXT NOT NULL CHECK (purpose IN ('brief', 'gap_fill', 'describe_node', 'describe_group', 'describe_flow',
                                                            'impact_review', 'group_features', 'describe_screen', 'agent', 'agent_title')),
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
        created_at         TEXT NOT NULL,
        session_id         TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL
      );
      INSERT INTO llm_calls_v8 SELECT *, NULL FROM llm_calls;
      DROP TABLE llm_calls;
      ALTER TABLE llm_calls_v8 RENAME TO llm_calls;
      CREATE INDEX idx_llm_calls_scan    ON llm_calls (scan_id);
      CREATE INDEX idx_llm_calls_session ON llm_calls (session_id);
    `,
  },
  {
    // Plan mode (2026-12-09, Phase 2 build step 4). Each session keeps the tool list it started with: the
    // API rejects a conversation whose tools changed, and new tools arrive with new versions.
    version: 9,
    sql: /* sql */ `
      ALTER TABLE agent_sessions ADD COLUMN tools_json TEXT;
    `,
  },
  {
    // Change previews (2026-12-10, Phase 2 build step 5). A description the agent wrote for a box it
    // added or changed is marked as its own when the change is applied.
    version: 10,
    sql: /* sql */ `
      ALTER TABLE nodes ADD COLUMN description_by TEXT;
    `,
  },
];
