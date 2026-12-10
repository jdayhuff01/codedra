// The agent (Phase 2 spec §2): sessions, and the loop that runs one. A turn sends the conversation to the
// model, streams its reply, runs the tools it asked for and sends the results back, until it stops asking.
//
// Rules the loop keeps:
//  - The history is only ever added to. The API rejects a conversation that was edited after the fact.
//  - Every tool call gets a result, even when the user stops it, or the next request would be refused.
//  - No tool runs from a reply that was refused or cut off.
//  - One session works at a time per workspace.
import { existsSync } from 'node:fs';
import type {
  BetaContentBlock,
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaToolResultBlockParam,
  BetaToolUseBlock,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type {
  AgentEffort,
  AgentItem,
  AgentPending,
  AgentSessionSummary,
  AgentSessionView,
  AgentState,
  ApplyChangeResult,
  EventMap,
  EventType,
  PermissionAnswer,
  ToolCallStatus,
} from '../../shared/protocol';
import { LlmBadStreamError, LlmCancelledError, LlmClient, type StreamTransport, type Transport } from '../llm/client';
import { AgentStore, type SessionRow } from '../store/agentStore';
import { LlmStore } from '../store/llmStore';
import type { Store } from '../store/store';
import { classifyCommand, isAllowedWithoutAsking } from './commandPolicy';
import { FileTools, type ToolOutput } from './fileTools';
import { MapTools } from './mapTools';
import { buildSystemPrompt } from './prompt';
import { runCommand } from './runCommand';
import { SecretFiles } from './secrets';
import { AGENT_TOOLS, checkInput, isReadOnlyTool, runTool, toolTitle } from './tools';
import { newChangeId, NoCommitsError, NotARepositoryError, Worktrees, type WorktreeInfo } from './worktrees';

const MAX_TURNS = 100;
const MAX_TOKENS = 64_000;
const BAD_STREAM_RETRIES = 2;
const PREVIEW_CHARS = 2000;
const DELTA_INTERVAL_MS = 60;
const TITLE_MODEL = 'claude-haiku-5-5';
/** Models that can return their notes between tool calls. */
const PROGRESS_UPDATE_MODELS = new Set(['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2']);
/** A note to the model inside a user message; the chat doesn't show it. */
const NOTE_PREFIX = '<codedra-note>';
const DISCARDED_NOTE = `${NOTE_PREFIX}The user discarded your change: those edits are gone, and the files are as they were before it.</codedra-note>`;

export interface AgentLlm {
  transport: Transport;
  streamTransport: StreamTransport;
  model: string;
}

export interface AgentServiceOptions {
  store: Store;
  projectId: string;
  projectName: string;
  /** The open folder. */
  root: string;
  /** Where worktrees are kept: the extension's storage for this workspace. */
  storageDir: string;
  /** Null when there is no API key. */
  llm: () => Promise<AgentLlm | null>;
  settings: {
    effort(): AgentEffort;
    budgetUsd(): number;
    secretPatterns(): string[];
  };
  emit: <T extends EventType>(type: T, payload: EventMap[T]) => void;
  maxTurns?: number;
}

/** A session while it is working. */
interface Run {
  sessionId: string;
  abort: AbortController;
  /** Messages the user sent while it was working. */
  queued: string[];
  pending: AgentPending | null;
  /** Answers `pending`. */
  answer: ((value: PermissionAnswer | 'continue') => void) | null;
  done: Promise<void>;
}

export class AgentService {
  private readonly sessions: AgentStore;
  private readonly llmLog: LlmStore;
  private run: Run | null = null;
  /** Set while a session is being started, so two can't start at once. */
  private starting = false;
  private readonly background = new Set<Promise<void>>();

  constructor(private readonly options: AgentServiceOptions) {
    this.sessions = new AgentStore(options.store.sql);
    this.llmLog = new LlmStore(options.store.sql);
  }

  /** On startup: closes sessions VS Code interrupted, deletes old ones and removes leftover worktrees. */
  async init(): Promise<void> {
    const { projectId } = this.options;
    this.sessions.stopInterrupted(projectId);
    this.sessions.deleteOldSessions(projectId);
    try {
      const worktrees = await this.worktrees();
      await worktrees.cleanupLeftovers(new Set(this.sessions.openChangeIds(projectId)));
    } catch (err) {
      if (!(err instanceof NotARepositoryError || err instanceof NoCommitsError)) throw err;
    }
  }

  dispose(): void {
    this.run?.abort.abort();
  }

  /** Resolves when nothing is running. */
  async whenIdle(): Promise<void> {
    await this.run?.done;
    await Promise.all(this.background);
  }

  // ---- what the chat asks for ----

  async getState(): Promise<AgentState> {
    const defaultEffort = this.options.settings.effort();
    if (!(await this.options.llm())) return { problem: 'no_api_key', defaultEffort };
    try {
      await this.worktrees();
    } catch (err) {
      if (err instanceof NotARepositoryError) return { problem: 'no_repository', defaultEffort };
      if (err instanceof NoCommitsError) return { problem: 'no_commits', defaultEffort };
      throw err;
    }
    return { problem: null, defaultEffort };
  }

  async setUpGit(): Promise<void> {
    await Worktrees.initRepository(this.options.root);
  }

  listSessions(): AgentSessionSummary[] {
    return this.sessions
      .sessions(this.options.projectId)
      .map((s) => ({ id: s.id, title: s.title, status: s.status, costUsd: s.costUsd, updatedAt: s.updatedAt }));
  }

  getSession(sessionId: string): AgentSessionView | null {
    const s = this.sessions.session(sessionId);
    if (!s || s.projectId !== this.options.projectId) return null;
    const run = this.run?.sessionId === sessionId ? this.run : null;
    const change = this.sessions.openChange(sessionId);
    return {
      id: s.id,
      title: s.title,
      status: s.status,
      error: s.error,
      model: s.model,
      effort: s.effort,
      costUsd: s.costUsd,
      budgetUsd: s.budgetUsd,
      items: this.transcript(sessionId),
      pending: run?.pending ?? null,
      queued: run ? [...run.queued] : [],
      change: change && change.files.length ? { id: change.id, files: change.files, linesAdded: change.linesAdded, linesRemoved: change.linesRemoved } : null,
    };
  }

  async start(prompt: string, effort: AgentEffort): Promise<string> {
    const text = prompt.trim();
    if (!text) throw new Error('Describe what you want first.');
    this.requireFree();
    this.starting = true;
    try {
      const llm = await this.requireLlm();
      await this.worktrees(); // fails here if the folder isn't a git repository
      const system = await buildSystemPrompt({
        root: this.options.root,
        projectName: this.options.projectName,
        mapSummary: new MapTools(this.options.store, this.options.projectId).summary(),
      });
      const session = this.sessions.createSession({
        projectId: this.options.projectId,
        title: shortTitle(text),
        model: llm.model,
        effort,
        system,
        budgetUsd: this.options.settings.budgetUsd(),
      });
      this.sessions.addMessage(session.id, userMessage(text));
      this.launch(session.id, llm);
      this.nameSession(session.id, text, llm);
      return session.id;
    } finally {
      this.starting = false;
    }
  }

  async send(sessionId: string, message: string): Promise<void> {
    const text = message.trim();
    if (!text) return;
    if (this.run?.sessionId === sessionId && !this.run.abort.signal.aborted) {
      this.run.queued.push(text);
      this.changed(sessionId);
      return;
    }
    this.requireFree();
    this.requireSession(sessionId);
    this.starting = true;
    try {
      const llm = await this.requireLlm();
      this.repair(sessionId);
      const note = this.sessions.discardedSinceLastMessage(sessionId) ? DISCARDED_NOTE : null;
      this.sessions.addMessage(sessionId, userMessage(text, note));
      this.launch(sessionId, llm);
    } finally {
      this.starting = false;
    }
  }

  stop(sessionId: string): void {
    if (this.run?.sessionId === sessionId) this.run.abort.abort();
  }

  answerPermission(toolCallId: string, answer: PermissionAnswer): void {
    const run = this.run;
    if (run?.pending?.kind !== 'permission' || run.pending.toolCallId !== toolCallId) throw new Error('That command is no longer waiting.');
    run.answer?.(answer);
  }

  continueRun(sessionId: string): void {
    const run = this.run;
    if (run?.sessionId !== sessionId || !run.pending || run.pending.kind === 'permission') throw new Error("The agent isn't waiting to continue.");
    run.answer?.('continue');
  }

  setEffort(sessionId: string, effort: AgentEffort): void {
    this.requireSession(sessionId);
    this.sessions.setEffort(sessionId, effort);
    this.changed(sessionId);
  }

  // ---- changes ----

  async applyChange(changeId: string, allowConflicts: boolean): Promise<ApplyChangeResult> {
    const { change, worktrees, info } = await this.openChangeById(changeId);
    const result = await worktrees.apply(info, { allowConflicts });
    if (result.status === 'applied') {
      this.sessions.finishChange(change.id, 'applied', result.withConflicts);
      this.changed(change.sessionId);
    }
    return { status: result.status, conflicts: result.conflicts.map((c) => c.path) };
  }

  async discardChange(changeId: string): Promise<void> {
    const { change, worktrees } = await this.openChangeById(changeId);
    await worktrees.discard(change.id);
    this.sessions.finishChange(change.id, 'discarded');
    this.changed(change.sessionId);
  }

  private async openChangeById(changeId: string) {
    const change = this.sessions.change(changeId);
    if (!change || change.status !== 'open') throw new Error('That change has already been applied or discarded.');
    this.requireSession(change.sessionId);
    if (this.run?.sessionId === change.sessionId) throw new Error('Stop the agent first.');
    const worktrees = await this.worktrees();
    return { change, worktrees, info: await worktrees.info(change.id, change.baseCommit) };
  }

  /** The session's change, creating the worktree the first time something needs to write. */
  private async ensureChange(sessionId: string): Promise<{ worktrees: Worktrees; info: WorktreeInfo }> {
    const worktrees = await this.worktrees();
    const open = this.sessions.openChange(sessionId);
    if (open) {
      if (existsSync(open.worktreePath)) return { worktrees, info: await worktrees.info(open.id, open.baseCommit) };
      this.sessions.finishChange(open.id, 'failed'); // deleted from outside
    }
    const info = await worktrees.create(newChangeId());
    this.sessions.addChange({ id: info.changeId, sessionId, baseCommit: info.baseCommit, worktreePath: info.path });
    return { worktrees, info };
  }

  /** Where the file tools read: the worktree once there is one, the user's folder before that. */
  private async readRoot(sessionId: string): Promise<string> {
    const open = this.sessions.openChange(sessionId);
    if (!open || !existsSync(open.worktreePath)) return this.options.root;
    return (await (await this.worktrees()).info(open.id, open.baseCommit)).workspacePath;
  }

  private async refreshChange(sessionId: string): Promise<void> {
    const open = this.sessions.openChange(sessionId);
    if (!open) return;
    const worktrees = await this.worktrees();
    const summary = await worktrees.summarize(await worktrees.info(open.id, open.baseCommit));
    this.sessions.setChangeSummary(
      open.id,
      summary.files.map((f) => ({ path: f.path, status: f.status, added: f.added, removed: f.removed })),
      summary.linesAdded,
      summary.linesRemoved,
    );
  }

  // ---- the loop ----

  private launch(sessionId: string, llm: AgentLlm): void {
    const run: Run = { sessionId, abort: new AbortController(), queued: [], pending: null, answer: null, done: Promise.resolve() };
    this.run = run;
    this.sessions.setStatus(sessionId, 'running');
    this.changed(sessionId);
    run.done = this.loop(run, llm);
  }

  private async loop(run: Run, llm: AgentLlm): Promise<void> {
    const { sessionId } = run;
    const client = this.client(llm);
    const maxTurns = this.options.maxTurns ?? MAX_TURNS;
    let turns = 0;
    let failure: string | null = null;
    try {
      while (!run.abort.signal.aborted) {
        if (this.takeQueued(run)) turns = 0;
        const session = this.sessions.session(sessionId)!;

        if (session.costUsd >= session.budgetUsd) {
          const addUsd = this.options.settings.budgetUsd();
          if ((await this.ask(run, { kind: 'budget', spentUsd: session.costUsd, budgetUsd: session.budgetUsd, addUsd })) === null) break;
          this.sessions.setBudget(sessionId, session.costUsd + addUsd);
          continue;
        }
        if (turns >= maxTurns) {
          if ((await this.ask(run, { kind: 'turns', turns })) === null) break;
          turns = 0;
          continue;
        }

        const message = await this.reply(run, client, session);
        turns++;
        const problem = stopProblem(message);
        if (problem) throw new Error(problem);
        if (message.content.length === 0) break;

        // The whole reply goes back unchanged, thinking and compaction blocks included.
        const stored = this.sessions.addMessage(sessionId, { role: 'assistant', content: message.content as BetaContentBlockParam[] });
        this.changed(sessionId);

        const calls = message.content.filter((b): b is BetaToolUseBlock => b.type === 'tool_use');
        if (calls.length === 0) {
          if (run.queued.length) continue;
          break;
        }
        const results = await this.runCalls(run, stored.id, calls);
        this.sessions.addMessage(sessionId, { role: 'user', content: results });
      }
    } catch (err) {
      if (!(err instanceof LlmCancelledError) && !run.abort.signal.aborted) failure = err instanceof Error ? err.message : String(err);
    } finally {
      // Anything typed but not yet read stays in the conversation.
      this.takeQueued(run);
      this.run = null;
      this.sessions.setStatus(sessionId, failure ? 'failed' : run.abort.signal.aborted ? 'stopped' : 'idle', failure);
      this.changed(sessionId);
    }
  }

  /** One request to the model, streamed to the chat. */
  private async reply(run: Run, client: LlmClient, session: SessionRow): Promise<BetaMessage> {
    this.syncEffort(session);
    const messages: BetaMessageParam[] = this.sessions.messages(session.id).map((m) => m.param);
    const deltas = new Deltas((kind, text) => this.options.emit('agent.delta', { sessionId: session.id, kind, text }));
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await client.stream(
            {
              purpose: 'agent',
              sessionId: session.id,
              model: session.model,
              system: session.system,
              messages,
              tools: AGENT_TOOLS,
              maxTokens: MAX_TOKENS,
              effort: session.baseEffort,
              signal: run.abort.signal,
              cacheConversation: true,
              compaction: true,
              effortChanges: true,
              progressUpdates: PROGRESS_UPDATE_MODELS.has(session.model),
            },
            { onText: (t) => deltas.add('text', t), onThinking: (t) => deltas.add('note', t) },
          );
        } catch (err) {
          if (!(err instanceof LlmBadStreamError) || attempt >= BAD_STREAM_RETRIES) throw err;
          deltas.close();
          this.options.emit('agent.delta', { sessionId: session.id, kind: 'reset', text: '' });
        }
      }
    } finally {
      deltas.close();
    }
  }

  /**
   * Changing the request's effort would throw away the cached conversation, so every request is sent with
   * the effort the session started with, and a change is added to the conversation as a system message.
   */
  private syncEffort(session: SessionRow): void {
    let current: string = session.baseEffort;
    for (const { param } of this.sessions.messages(session.id)) {
      if (param.role === 'system' && param.output_config?.effort) current = param.output_config.effort;
    }
    if (current !== session.effort) {
      this.sessions.addMessage(session.id, { role: 'system', content: [], output_config: { effort: session.effort } });
    }
  }

  /** Runs a reply's tool calls in order. Neighbouring read-only calls run together. */
  private async runCalls(run: Run, messageId: string, calls: BetaToolUseBlock[]): Promise<BetaToolResultBlockParam[]> {
    const results: BetaToolResultBlockParam[] = [];
    for (let i = 0; i < calls.length; ) {
      let end = i + 1;
      if (isReadOnlyTool(calls[i].name)) while (end < calls.length && isReadOnlyTool(calls[end].name)) end++;
      results.push(...(await Promise.all(calls.slice(i, end).map((c) => this.runCall(run, messageId, c)))));
      i = end;
    }
    return results;
  }

  private async runCall(run: Run, messageId: string, call: BetaToolUseBlock): Promise<BetaToolResultBlockParam> {
    const { sessionId } = run;
    const started = Date.now();
    this.sessions.startToolCall(sessionId, messageId, call.id, call.name, call.input);
    this.changed(sessionId);

    let output: ToolOutput & { status?: ToolCallStatus };
    try {
      const invalid = checkInput(call.name, call.input);
      if (run.abort.signal.aborted) output = { content: 'The user stopped before this ran.', isError: true, status: 'cancelled' };
      else if (invalid) output = { content: `Error: ${invalid}`, isError: true };
      else if (call.name === 'run_command') output = await this.command(run, call.id, call.input as Record<string, unknown>);
      else output = await this.tool(sessionId, call.name, call.input as Record<string, unknown>);
    } catch (err) {
      output = { content: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }

    this.sessions.finishToolCall(call.id, output.status ?? (output.isError ? 'error' : 'ok'), output.content.slice(0, PREVIEW_CHARS), Date.now() - started);
    this.changed(sessionId);
    return { type: 'tool_result', tool_use_id: call.id, content: output.content, ...(output.isError ? { is_error: true } : {}) };
  }

  private async tool(sessionId: string, name: string, input: Record<string, unknown>): Promise<ToolOutput> {
    const writes = !isReadOnlyTool(name);
    const root = writes ? (await this.ensureChange(sessionId)).info.workspacePath : await this.readRoot(sessionId);
    const output = await runTool(name, input, {
      files: new FileTools({ root, secrets: this.secrets() }),
      map: new MapTools(this.options.store, this.options.projectId),
    });
    if (writes && !output.isError) await this.refreshChange(sessionId);
    return output;
  }

  private async command(run: Run, toolCallId: string, input: Record<string, unknown>): Promise<ToolOutput & { status?: ToolCallStatus }> {
    const command = String(input.command);
    const secrets = this.secrets();
    const isSecret = (file: string) => secrets.isSecret(file);
    if (isAllowedWithoutAsking(command, this.sessions.allowedPrefixes(this.options.projectId), isSecret)) {
      this.sessions.setPermission(toolCallId, 'auto');
    } else {
      const c = classifyCommand(command, isSecret);
      const answer = await this.ask(run, {
        kind: 'permission',
        toolCallId,
        command,
        reason: c.reason,
        canRemember: c.rememberable,
        prefixes: c.prefixes,
      });
      if (answer === null) return { content: 'The user stopped before this ran.', isError: true, status: 'cancelled' };
      if (answer === 'deny') {
        this.sessions.setPermission(toolCallId, 'denied');
        return { content: 'The user denied this command.', isError: true, status: 'denied' };
      }
      const remember = answer === 'always' && c.rememberable;
      if (remember) for (const prefix of c.prefixes) this.sessions.allowPrefix(this.options.projectId, prefix);
      this.sessions.setPermission(toolCallId, remember ? 'allowed_always' : 'allowed_once');
    }

    const { info } = await this.ensureChange(run.sessionId);
    const timeout = typeof input.timeout_seconds === 'number' ? input.timeout_seconds : null;
    const output = await runCommand(command, { cwd: info.workspacePath, timeoutSeconds: timeout, signal: run.abort.signal });
    await this.refreshChange(run.sessionId); // commands can change files too
    return run.abort.signal.aborted ? { ...output, status: 'cancelled' } : output;
  }

  /** Pauses until the user answers. Null means they pressed Stop. */
  private async ask(run: Run, pending: AgentPending): Promise<PermissionAnswer | 'continue' | null> {
    const { signal } = run.abort;
    if (signal.aborted) return null;
    let onAbort = () => {};
    const answered = new Promise<PermissionAnswer | 'continue' | null>((resolve) => {
      run.answer = resolve;
      onAbort = () => resolve(null);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    run.pending = pending;
    this.sessions.setStatus(run.sessionId, 'waiting_user');
    this.changed(run.sessionId);
    try {
      return await answered;
    } finally {
      signal.removeEventListener('abort', onAbort);
      run.pending = null;
      run.answer = null;
      this.sessions.setStatus(run.sessionId, 'running');
      this.changed(run.sessionId);
    }
  }

  private takeQueued(run: Run): boolean {
    if (run.queued.length === 0) return false;
    for (const text of run.queued.splice(0)) this.sessions.addMessage(run.sessionId, userMessage(text));
    this.changed(run.sessionId);
    return true;
  }

  /**
   * If VS Code closed in the middle of a turn, the last reply may have tool calls with no results. The API
   * refuses such a conversation, so they're answered as interrupted.
   */
  private repair(sessionId: string): void {
    const last = this.sessions.messages(sessionId).filter((m) => m.param.role !== 'system').pop();
    if (!last || last.param.role !== 'assistant' || typeof last.param.content === 'string') return;
    const unanswered = last.param.content.flatMap((b) => (b.type === 'tool_use' ? [b.id] : []));
    if (unanswered.length === 0) return;
    for (const call of this.sessions.toolCalls(sessionId)) {
      if (call.status === 'running') this.sessions.finishToolCall(call.id, 'cancelled', 'Interrupted.', 0);
    }
    this.sessions.addMessage(sessionId, {
      role: 'user',
      content: unanswered.map((id) => ({ type: 'tool_result' as const, tool_use_id: id, content: 'Interrupted before it finished.', is_error: true })),
    });
  }

  // ---- helpers ----

  private transcript(sessionId: string): AgentItem[] {
    const calls = new Map(this.sessions.toolCalls(sessionId).map((c) => [c.id, c]));
    const items: AgentItem[] = [];
    for (const { param } of this.sessions.messages(sessionId)) {
      if (param.role === 'system') continue;
      const blocks = typeof param.content === 'string' ? [{ type: 'text' as const, text: param.content }] : param.content;
      for (const block of blocks as (BetaContentBlock | BetaContentBlockParam)[]) {
        if (param.role === 'user') {
          if (block.type === 'text' && !block.text.startsWith(NOTE_PREFIX)) items.push({ kind: 'user', text: block.text });
        } else if (block.type === 'text') {
          if (block.text.trim()) items.push({ kind: 'assistant', text: block.text });
        } else if (block.type === 'thinking') {
          if (block.thinking.trim()) items.push({ kind: 'note', text: block.thinking });
        } else if (block.type === 'tool_use') {
          const call = calls.get(block.id);
          items.push({
            kind: 'tool',
            id: block.id,
            tool: block.name,
            title: toolTitle(block.name, block.input),
            status: call?.status ?? 'running',
            preview: call?.resultPreview ?? null,
          });
        }
      }
    }
    return items;
  }

  /** A better title than the first line of the request, from a small model. Not worth failing over. */
  private nameSession(sessionId: string, prompt: string, llm: AgentLlm): void {
    const task = this.client(llm)
      .json<{ title: string }>(
        {
          purpose: 'agent_title',
          sessionId,
          model: TITLE_MODEL,
          system: ['Give a coding request a title of at most six words. No quotes or full stop.'],
          messages: [{ role: 'user', content: prompt.slice(0, 2000) }],
          maxTokens: 2000,
          effort: 'low',
        },
        { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false },
      )
      .then(({ title }) => {
        if (!title?.trim()) return;
        this.sessions.setTitle(sessionId, shortTitle(title));
        this.changed(sessionId);
      })
      .catch(() => undefined)
      .finally(() => this.background.delete(task));
    this.background.add(task);
  }

  private client(llm: AgentLlm): LlmClient {
    return new LlmClient(llm.transport, (record) => this.llmLog.logCall(this.options.projectId, null, record), 4, llm.streamTransport);
  }

  private secrets(): SecretFiles {
    return new SecretFiles(this.options.settings.secretPatterns());
  }

  private worktrees(): Promise<Worktrees> {
    return Worktrees.open(this.options.root, this.options.storageDir);
  }

  private async requireLlm(): Promise<AgentLlm> {
    const llm = await this.options.llm();
    if (!llm) throw new Error('The agent needs an Anthropic API key. Add one in Codedra: Set Anthropic API Key.');
    return llm;
  }

  private requireFree(): void {
    if (this.run || this.starting) throw new Error("Codedra's agent is already working in this workspace. Stop it first.");
  }

  private requireSession(sessionId: string): SessionRow {
    const session = this.sessions.session(sessionId);
    if (!session || session.projectId !== this.options.projectId) throw new Error('That session no longer exists.');
    return session;
  }

  private changed(sessionId: string): void {
    this.options.emit('agent.updated', { sessionId });
  }
}

/** Why a reply can't be used, or null. No tool from such a reply runs. */
function stopProblem(message: BetaMessage): string | null {
  switch (message.stop_reason) {
    case 'refusal':
      return `The model declined this request (${message.stop_details?.category ?? 'unspecified'}).`;
    case 'max_tokens':
      return 'The reply was too long and got cut off, so nothing from it was run. Try asking for a smaller step.';
    case 'model_context_window_exceeded':
      return 'This session has grown too large for the model. Start a new one.';
    default:
      return null;
  }
}

function userMessage(text: string, note: string | null = null): BetaMessageParam {
  return { role: 'user', content: [...(note ? [{ type: 'text' as const, text: note }] : []), { type: 'text' as const, text }] };
}

function shortTitle(text: string): string {
  const line = text.trim().split('\n')[0].replace(/\s+/g, ' ');
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

/** Gathers streamed text into a few events a second instead of one per token. */
class Deltas {
  private kind: 'text' | 'note' = 'text';
  private buffer = '';
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly send: (kind: 'text' | 'note', text: string) => void) {}

  add(kind: 'text' | 'note', text: string): void {
    if (kind !== this.kind) this.flush();
    this.kind = kind;
    this.buffer += text;
    this.timer ??= setTimeout(() => this.flush(), DELTA_INTERVAL_MS);
  }

  close(): void {
    this.flush();
  }

  private flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.buffer) this.send(this.kind, this.buffer);
    this.buffer = '';
  }
}
