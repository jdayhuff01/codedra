// Database reads and writes for the agent (Phase 2 spec §7): sessions, their conversation, tool calls,
// changes and the commands the user always allows in this project.
import { randomUUID } from 'node:crypto';
import type { BetaMessageParam, BetaTool } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { Database } from 'node-sqlite3-wasm';
import type { AgentEffort, AgentPlan, AgentStatus, ChangedFileInfo, MapDiff, ToolCallStatus } from '../../shared/protocol';
import { now } from './store';

type Row = Record<string, string | number | bigint | Uint8Array | null>;

/** Sessions are deleted this long after their change was finished, or their last message (spec §7, Retention). */
export const RETENTION_DAYS = 30;

export interface SessionRow {
  id: string;
  projectId: string;
  title: string;
  model: string;
  status: AgentStatus;
  error: string | null;
  /** The effort every request is sent with. Later changes travel as system messages, so the cache survives. */
  baseEffort: AgentEffort;
  /** The effort the user has chosen now. */
  effort: AgentEffort;
  /** The system prompt, frozen when the session started: changing it would break the conversation so far. */
  system: string[];
  /** The tools it started with, frozen like the system prompt. Null for sessions from before they were saved. */
  tools: BetaTool[] | null;
  mode: 'plan' | 'build';
  plan: AgentPlan | null;
  costUsd: number;
  budgetUsd: number;
  createdAt: string;
  updatedAt: string;
}

export interface MessageRow {
  id: string;
  seq: number;
  param: BetaMessageParam;
}

export type Permission = 'auto' | 'allowed_once' | 'allowed_always' | 'denied';

export interface ToolCallRow {
  id: string;
  messageId: string;
  tool: string;
  input: unknown;
  status: ToolCallStatus;
  permission: Permission | null;
  resultPreview: string | null;
}

export interface ChangeRow {
  id: string;
  sessionId: string;
  baseCommit: string;
  worktreePath: string;
  status: 'open' | 'applied' | 'discarded' | 'failed';
  files: ChangedFileInfo[];
  linesAdded: number;
  linesRemoved: number;
  mapDiff: MapDiff | null;
}

export class AgentStore {
  constructor(private readonly db: Database) {}

  // ---- sessions ----

  createSession(session: {
    projectId: string;
    title: string;
    model: string;
    effort: AgentEffort;
    system: string[];
    tools: BetaTool[];
    mode: 'plan' | 'build';
    budgetUsd: number;
  }): SessionRow {
    const id = randomUUID();
    const at = now();
    this.db.run(
      `INSERT INTO agent_sessions (id, project_id, title, model, mode, status, base_effort, effort, system_json, tools_json, budget_usd, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'idle', ?, ?, ?, ?, ?, ?, ?)`,
      [id, session.projectId, session.title, session.model, session.mode, session.effort, session.effort, JSON.stringify(session.system),
        JSON.stringify(session.tools), session.budgetUsd, at, at],
    );
    return this.session(id)!;
  }

  session(id: string): SessionRow | null {
    const r = this.db.get('SELECT * FROM agent_sessions WHERE id = ?', [id]) as Row | null;
    return r ? toSession(r) : null;
  }

  sessions(projectId: string, limit = 50): SessionRow[] {
    const rows = this.db.all('SELECT * FROM agent_sessions WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?', [projectId, limit]) as Row[];
    return rows.map(toSession);
  }

  setStatus(id: string, status: AgentStatus, error: string | null = null): void {
    this.db.run('UPDATE agent_sessions SET status = ?, error = ?, updated_at = ? WHERE id = ?', [status, error, now(), id]);
  }

  setTitle(id: string, title: string): void {
    this.db.run('UPDATE agent_sessions SET title = ? WHERE id = ?', [title, id]);
  }

  setEffort(id: string, effort: AgentEffort): void {
    this.db.run('UPDATE agent_sessions SET effort = ? WHERE id = ?', [effort, id]);
  }

  setMode(id: string, mode: 'plan' | 'build'): void {
    this.db.run('UPDATE agent_sessions SET mode = ? WHERE id = ?', [mode, id]);
  }

  setPlan(id: string, plan: AgentPlan): void {
    this.db.run('UPDATE agent_sessions SET plan_json = ? WHERE id = ?', [JSON.stringify(plan), id]);
  }

  setBudget(id: string, budgetUsd: number): void {
    this.db.run('UPDATE agent_sessions SET budget_usd = ? WHERE id = ?', [budgetUsd, id]);
  }

  /** Sessions still marked as working when VS Code closed. */
  stopInterrupted(projectId: string): void {
    this.db.run(`UPDATE agent_sessions SET status = 'stopped' WHERE project_id = ? AND status IN ('running', 'waiting_user')`, [projectId]);
  }

  /**
   * Deletes old sessions in full (messages, tool calls, change rows). Their `llm_calls` stay, with the
   * session cleared, so usage totals don't change. A session with an open change is never deleted.
   */
  deleteOldSessions(projectId: string, today = new Date()): number {
    const cutoff = new Date(today.getTime() - RETENTION_DAYS * 86_400_000).toISOString();
    const old = this.db.all(
      `SELECT s.id FROM agent_sessions s
       WHERE s.project_id = ?
         AND NOT EXISTS (SELECT 1 FROM changes c WHERE c.session_id = s.id AND c.status = 'open')
         AND COALESCE(
               (SELECT MAX(c.finished_at) FROM changes c WHERE c.session_id = s.id),
               (SELECT MAX(m.created_at) FROM agent_messages m WHERE m.session_id = s.id),
               s.created_at) < ?`,
      [projectId, cutoff],
    ) as Row[];
    for (const r of old) this.db.run('DELETE FROM agent_sessions WHERE id = ?', [String(r.id)]);
    return old.length;
  }

  // ---- the conversation ----

  /** Messages are only ever added: the API requires the history to come back exactly as it was. */
  addMessage(sessionId: string, param: BetaMessageParam): MessageRow {
    const id = randomUUID();
    const last = this.db.get('SELECT MAX(seq) AS s FROM agent_messages WHERE session_id = ?', [sessionId]) as Row | null;
    const seq = Number(last?.s ?? 0) + 1;
    this.db.run('INSERT INTO agent_messages (id, session_id, seq, role, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
      id, sessionId, seq, param.role, JSON.stringify(param), now(),
    ]);
    this.db.run('UPDATE agent_sessions SET updated_at = ? WHERE id = ?', [now(), sessionId]);
    return { id, seq, param };
  }

  messages(sessionId: string): MessageRow[] {
    const rows = this.db.all('SELECT id, seq, content_json FROM agent_messages WHERE session_id = ? ORDER BY seq', [sessionId]) as Row[];
    return rows.map((r) => ({ id: String(r.id), seq: Number(r.seq), param: JSON.parse(String(r.content_json)) as BetaMessageParam }));
  }

  // ---- tool calls ----

  startToolCall(sessionId: string, messageId: string, id: string, tool: string, input: unknown): void {
    this.db.run(
      `INSERT INTO agent_tool_calls (id, session_id, message_id, tool, input_json, status, created_at) VALUES (?, ?, ?, ?, ?, 'running', ?)`,
      [id, sessionId, messageId, tool, JSON.stringify(input ?? {}), now()],
    );
  }

  finishToolCall(id: string, status: ToolCallStatus, resultPreview: string, durationMs: number): void {
    this.db.run('UPDATE agent_tool_calls SET status = ?, result_preview = ?, duration_ms = ? WHERE id = ?', [status, resultPreview, durationMs, id]);
  }

  setPermission(id: string, permission: Permission): void {
    this.db.run('UPDATE agent_tool_calls SET permission = ? WHERE id = ?', [permission, id]);
  }

  toolCalls(sessionId: string): ToolCallRow[] {
    const rows = this.db.all('SELECT * FROM agent_tool_calls WHERE session_id = ? ORDER BY rowid', [sessionId]) as Row[];
    return rows.map((r) => ({
      id: String(r.id),
      messageId: String(r.message_id),
      tool: String(r.tool),
      input: JSON.parse(String(r.input_json)) as unknown,
      status: String(r.status) as ToolCallStatus,
      permission: r.permission === null ? null : (String(r.permission) as Permission),
      resultPreview: r.result_preview === null ? null : String(r.result_preview),
    }));
  }

  // ---- changes ----

  addChange(change: { id: string; sessionId: string; baseCommit: string; worktreePath: string }): void {
    this.db.run(`INSERT INTO changes (id, session_id, base_commit, worktree_path, status, created_at) VALUES (?, ?, ?, ?, 'open', ?)`, [
      change.id, change.sessionId, change.baseCommit, change.worktreePath, now(),
    ]);
  }

  openChange(sessionId: string): ChangeRow | null {
    const r = this.db.get(`SELECT * FROM changes WHERE session_id = ? AND status = 'open'`, [sessionId]) as Row | null;
    return r ? toChange(r) : null;
  }

  change(id: string): ChangeRow | null {
    const r = this.db.get('SELECT * FROM changes WHERE id = ?', [id]) as Row | null;
    return r ? toChange(r) : null;
  }

  /** Every open change in the project, so cleanup knows which worktrees to keep. */
  openChangeIds(projectId: string): string[] {
    const rows = this.db.all(
      `SELECT c.id FROM changes c JOIN agent_sessions s ON s.id = c.session_id WHERE s.project_id = ? AND c.status = 'open'`,
      [projectId],
    ) as Row[];
    return rows.map((r) => String(r.id));
  }

  setChangeSummary(id: string, files: ChangedFileInfo[], linesAdded: number, linesRemoved: number): void {
    this.db.run('UPDATE changes SET files_json = ?, files_changed = ?, lines_added = ?, lines_removed = ? WHERE id = ?', [
      JSON.stringify(files), files.length, linesAdded, linesRemoved, id,
    ]);
  }

  setMapDiff(id: string, diff: MapDiff): void {
    this.db.run('UPDATE changes SET map_diff_json = ? WHERE id = ?', [JSON.stringify(diff), id]);
  }

  /** The project's open change that was worked on most recently. */
  latestOpenChange(projectId: string): ChangeRow | null {
    const r = this.db.get(
      `SELECT c.* FROM changes c JOIN agent_sessions s ON s.id = c.session_id
       WHERE s.project_id = ? AND c.status = 'open' ORDER BY s.updated_at DESC LIMIT 1`,
      [projectId],
    ) as Row | null;
    return r ? toChange(r) : null;
  }

  finishChange(id: string, status: 'applied' | 'discarded' | 'failed', withConflicts = false): void {
    this.db.run('UPDATE changes SET status = ?, applied_with_conflicts = ?, finished_at = ? WHERE id = ?', [status, withConflicts ? 1 : 0, now(), id]);
  }

  /** Whether the user threw away a change since the conversation last moved, so the agent needs telling. */
  discardedSinceLastMessage(sessionId: string): boolean {
    return Boolean(
      this.db.get(
        `SELECT 1 AS yes FROM changes WHERE session_id = ? AND status = 'discarded'
           AND finished_at >= (SELECT MAX(created_at) FROM agent_messages WHERE session_id = ?)`,
        [sessionId, sessionId],
      ),
    );
  }

  // ---- always-allowed commands ----

  allowedPrefixes(projectId: string): string[] {
    const rows = this.db.all('SELECT prefix FROM command_permissions WHERE project_id = ? ORDER BY prefix', [projectId]) as Row[];
    return rows.map((r) => String(r.prefix));
  }

  allowPrefix(projectId: string, prefix: string): void {
    this.db.run('INSERT OR IGNORE INTO command_permissions (id, project_id, prefix, created_at) VALUES (?, ?, ?, ?)', [randomUUID(), projectId, prefix, now()]);
  }
}

function toSession(r: Row): SessionRow {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    title: String(r.title),
    model: String(r.model),
    status: String(r.status) as AgentStatus,
    error: r.error === null ? null : String(r.error),
    baseEffort: String(r.base_effort) as AgentEffort,
    effort: String(r.effort) as AgentEffort,
    system: JSON.parse(String(r.system_json)) as string[],
    tools: r.tools_json === null ? null : (JSON.parse(String(r.tools_json)) as BetaTool[]),
    mode: String(r.mode) as SessionRow['mode'],
    plan: r.plan_json === null ? null : (JSON.parse(String(r.plan_json)) as AgentPlan),
    costUsd: Number(r.cost_usd),
    budgetUsd: Number(r.budget_usd),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function toChange(r: Row): ChangeRow {
  return {
    id: String(r.id),
    sessionId: String(r.session_id),
    baseCommit: String(r.base_commit),
    worktreePath: String(r.worktree_path),
    status: String(r.status) as ChangeRow['status'],
    files: JSON.parse(String(r.files_json)) as ChangedFileInfo[],
    linesAdded: Number(r.lines_added),
    linesRemoved: Number(r.lines_removed),
    mapDiff: r.map_diff_json === null ? null : (JSON.parse(String(r.map_diff_json)) as MapDiff),
  };
}
