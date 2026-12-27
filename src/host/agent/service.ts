// The agent (Phase 2 spec §2): sessions, and the loop that runs one. A turn sends the conversation to the
// model, streams its reply, runs the tools it asked for and sends the results back, until it stops asking.
//
// Rules the loop keeps:
//  - The history is only ever added to. The API rejects a conversation that was edited after the fact.
//  - Every tool call gets a result, even when the user stops it, or the next request would be refused.
//  - No tool runs from a reply that was refused or cut off.
//  - One session works at a time per workspace.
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
  AgentPlan,
  AgentSessionSummary,
  AgentSessionView,
  AgentState,
  EventMap,
  EventType,
  PermissionAnswer,
  PlanOverlay,
  PlanStepStatus,
  ToolCallStatus,
} from '../../shared/protocol';
import type { BranchChanges } from '../changes/branchChanges';
import { checkLink, saveLink, type DiffEnd } from '../changes/mapDiff';
import { initRepository, NoCommitsError, NotARepositoryError, openRepository } from '../changes/repository';
import { describeUncommitted } from '../changes/uncommitted';
import { LlmBadStreamError, LlmCancelledError, LlmClient, type StreamTransport, type Transport } from '../llm/client';
import { AgentStore, type SessionRow } from '../store/agentStore';
import { LlmStore } from '../store/llmStore';
import { now, type Store } from '../store/store';
import { classifyCommand, isAllowedWithoutAsking } from './commandPolicy';
import { FileTools, type ToolOutput } from './fileTools';
import type { Walkthroughs } from '../walkthrough';
import { MapTools } from './mapTools';
import { blockedInPlanMode, buildPlan, planAsText } from './plan';
import { buildSystemPrompt } from './prompt';
import { runCommand } from './runCommand';
import { SecretFiles } from './secrets';
import { AGENT_TOOLS, checkInput, isReadOnlyTool, originalTools, runTool, toolTitle } from './tools';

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
const note = (text: string) => `${NOTE_PREFIX}${text}</codedra-note>`;
const PLAN_FIRST_NOTE = note("You're in plan mode. Work out the change and present it with exit_plan_mode before changing anything. A question that needs no change can just be answered.");
const APPROVED_MESSAGE = 'The plan is approved. Go ahead.';

/** What a paused run can be told. `revise`: the user commented on the plan instead of approving it. */
type Answer = PermissionAnswer | 'continue' | 'approve' | 'revise';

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
  /** Null when there is no API key. */
  llm: () => Promise<AgentLlm | null>;
  settings: {
    effort(): AgentEffort;
    budgetUsd(): number;
    secretPatterns(): string[];
  };
  emit: <T extends EventType>(type: T, payload: EventMap[T]) => void;
  maxTurns?: number;
  /** What differs from the branch on GitHub, which is what the agent has to go on about its own edits. */
  changes: BranchChanges;
  /** Brings the map up to date with the user's files, after the agent has edited them. */
  updateMap?: () => Promise<void>;
  /** Where map_show draws. */
  walkthroughs?: Walkthroughs;
}

/** A session while it is working. */
interface Run {
  sessionId: string;
  abort: AbortController;
  /** Messages the user sent while it was working. */
  queued: string[];
  pending: AgentPending | null;
  /** Answers `pending`. */
  answer: ((value: Answer) => void) | null;
  done: Promise<void>;
}

export class AgentService {
  private readonly sessions: AgentStore;
  private readonly llmLog: LlmStore;
  private run: Run | null = null;
  /** Set while a session is being started, so two can't start at once. */
  private starting = false;
  /** The session whose plan the map shows, and the step highlighted. */
  private shown: { sessionId: string; step: number | null; seq: number } | null = null;
  private readonly background = new Set<Promise<void>>();

  constructor(private readonly options: AgentServiceOptions) {
    this.sessions = new AgentStore(options.store.sql);
    this.llmLog = new LlmStore(options.store.sql);
  }

  /** On startup: closes sessions VS Code interrupted and deletes old ones. */
  init(): void {
    const { projectId } = this.options;
    this.sessions.stopInterrupted(projectId);
    this.sessions.deleteOldSessions(projectId);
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
      await openRepository(this.options.root);
    } catch (err) {
      if (err instanceof NotARepositoryError) return { problem: 'no_repository', defaultEffort };
      if (err instanceof NoCommitsError) return { problem: 'no_commits', defaultEffort };
      throw err;
    }
    return { problem: null, defaultEffort };
  }

  async setUpGit(): Promise<void> {
    await initRepository(this.options.root);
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
    return {
      id: s.id,
      title: s.title,
      status: s.status,
      error: s.error,
      model: s.model,
      effort: s.effort,
      mode: s.mode,
      plan: s.plan,
      costUsd: s.costUsd,
      budgetUsd: s.budgetUsd,
      items: this.transcript(sessionId),
      pending: run?.pending ?? null,
      queued: run ? [...run.queued] : [],
    };
  }

  /** A session that walks through what isn't committed. In plan mode, so it can't change anything. */
  async walkThroughUncommitted(effort: AgentEffort): Promise<string> {
    const { root, store, projectId, settings } = this.options;
    if (!store.countNodes(projectId)) throw new Error('There is no map yet. Scan the workspace first.');
    const context = await describeUncommitted({ root, store, projectId, secrets: new SecretFiles(settings.secretPatterns()) });
    return this.start('Walk me through my uncommitted changes', effort, true, context);
  }

  async start(prompt: string, effort: AgentEffort, planFirst = false, context?: string): Promise<string> {
    const text = prompt.trim();
    if (!text) throw new Error('Describe what you want first.');
    this.requireFree();
    this.starting = true;
    try {
      const llm = await this.requireLlm();
      await openRepository(this.options.root); // without git there's nothing to compare with or go back to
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
        tools: AGENT_TOOLS,
        mode: planFirst ? 'plan' : 'build',
        budgetUsd: this.options.settings.budgetUsd(),
      });
      const hidden = [planFirst && PLAN_FIRST_NOTE, context && note(context)].filter(Boolean).join('\n');
      this.sessions.addMessage(session.id, userMessage(text, hidden || null));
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
      // Typing while a plan waits means "change this": the agent reads it and revises.
      if (this.run.pending?.kind === 'plan') this.run.answer?.('revise');
      return;
    }
    this.requireFree();
    this.requireSession(sessionId);
    this.starting = true;
    try {
      const llm = await this.requireLlm();
      this.repair(sessionId);
      this.sessions.addMessage(sessionId, userMessage(text, this.reminderAfterCompaction(sessionId)));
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
    if (run?.sessionId !== sessionId || (run.pending?.kind !== 'budget' && run.pending?.kind !== 'turns')) {
      throw new Error("The agent isn't waiting to continue.");
    }
    run.answer?.('continue');
  }

  setEffort(sessionId: string, effort: AgentEffort): void {
    this.requireSession(sessionId);
    this.sessions.setEffort(sessionId, effort);
    this.changed(sessionId);
  }

  // ---- plans ----

  /** The user approved the proposed plan. */
  async approvePlan(sessionId: string): Promise<void> {
    const session = this.requireSession(sessionId);
    if (!session.plan || session.plan.approved) throw new Error('There is no plan waiting for approval.');
    if (this.run?.sessionId === sessionId) {
      if (this.run.pending?.kind !== 'plan') throw new Error('The agent is still working on the plan.');
      this.run.answer?.('approve');
      return;
    }
    // VS Code was closed, or the agent stopped, while the plan waited.
    this.requireFree();
    await this.requireLlm();
    this.markApproved(sessionId);
    await this.send(sessionId, APPROVED_MESSAGE);
  }

  /** Puts a session's plan on the map, optionally highlighting one step. */
  showPlan(sessionId: string, step: number | null): void {
    if (!this.requireSession(sessionId).plan) throw new Error('This session has no plan.');
    this.shown = { sessionId, step, seq: (this.shown?.seq ?? 0) + 1 };
    this.planChanged();
  }

  hidePlan(): void {
    this.shown = null;
    this.planChanged();
  }

  planOverlay(): PlanOverlay | null {
    if (!this.shown) return null;
    const plan = this.sessions.session(this.shown.sessionId)?.plan;
    return plan ? { sessionId: this.shown.sessionId, plan, focusStep: this.shown.step, focusSeq: this.shown.seq } : null;
  }

  private planChanged(): void {
    this.options.emit('plan.overlay', this.planOverlay());
  }

  private markApproved(sessionId: string): void {
    const plan = this.sessions.session(sessionId)!.plan!;
    this.sessions.setPlan(sessionId, { ...plan, approved: true });
    this.sessions.setMode(sessionId, 'build');
    this.planChanged();
    this.changed(sessionId);
  }

  /** `exit_plan_mode`: saves the plan, shows it, and waits for the user. */
  private async proposePlan(run: Run, input: Record<string, unknown>): Promise<ToolOutput & { status?: ToolCallStatus }> {
    const { sessionId } = run;
    if (this.sessions.session(sessionId)!.mode !== 'plan') return { content: "Error: you aren't in plan mode.", isError: true };
    const plan: AgentPlan | string = buildPlan(this.options.store.sql, this.options.projectId, input);
    if (typeof plan === 'string') return { content: `Error: ${plan}`, isError: true };
    this.sessions.setPlan(sessionId, plan);
    this.showPlan(sessionId, null);

    // A message typed while the plan was being written counts as a comment on it.
    const answer = run.queued.length ? 'revise' : await this.ask(run, { kind: 'plan' });
    if (answer === null) return { content: 'The user stopped before answering.', isError: true, status: 'cancelled' };
    if (answer === 'approve') {
      this.markApproved(sessionId);
      return { content: "The user approved the plan. You're out of plan mode: carry it out, marking each step with update_plan_step." };
    }
    return { content: "The user hasn't approved the plan; their reply follows. You're still in plan mode: answer it, and call exit_plan_mode again with the revised plan." };
  }

  private updateStep(sessionId: string, input: Record<string, unknown>): ToolOutput {
    const plan = this.sessions.session(sessionId)!.plan;
    if (!plan?.approved) return { content: 'Error: there is no approved plan.', isError: true };
    const number = input.step as number;
    const step = plan.steps[number - 1];
    if (!step) return { content: `Error: the plan has steps 1 to ${plan.steps.length}.`, isError: true };
    step.status = input.status as PlanStepStatus;
    step.note = typeof input.note === 'string' && input.note.trim() ? input.note.trim() : null;
    this.sessions.setPlan(sessionId, plan);
    this.planChanged();
    return { content: `Step ${number} marked ${step.status.replace('_', ' ')}.` };
  }

  /**
   * After the API summarizes the earlier conversation, the plan may survive only roughly, so it's sent
   * again with the next message. Looks at the latest reply.
   */
  private reminderAfterCompaction(sessionId: string): string | null {
    const reply = this.sessions.messages(sessionId).filter((m) => m.param.role === 'assistant').pop();
    const content = reply?.param.content;
    if (!Array.isArray(content) || !content.some((b) => b.type === 'compaction')) return null;
    const plan = this.sessions.session(sessionId)!.plan;
    return plan?.approved ? note(planAsText(plan)) : null;
  }

  // ---- the map ----

  /** The agent has edited files: the map and the changes against GitHub catch up before it looks again. */
  private async filesChanged(): Promise<void> {
    try {
      await this.options.updateMap?.();
      await this.options.changes.refresh();
    } catch (err) {
      // The edit itself worked; the map just doesn't move.
      console.warn('Codedra: could not update the map after an edit', err);
    }
  }

  /** `map_add_link` and `map_set_description`. */
  private async annotate(name: string, input: Record<string, unknown>): Promise<ToolOutput> {
    const fail = (content: string): ToolOutput => ({ content: `Error: ${content}`, isError: true });
    const { store, projectId, root, changes } = this.options;
    const diff = changes.overlay()?.diff;
    const map = changes.headMap();
    if (!diff || !map) return fail("nothing on the map differs from the branch on GitHub.");

    if (name === 'map_set_description') {
      const box = [...diff.added, ...diff.changed].find((b) => b.id === input.id);
      if (!box) return fail('only a box that has been added or edited can be described. map_changes lists them with their IDs.');
      const description = String(input.description).trim();
      if (!description) return fail('the description is empty.');
      const json = (value: unknown) => (value ? JSON.stringify(value) : null);
      store.sql.run(
        `UPDATE nodes SET description = ?, inputs_desc_json = ?, outputs_desc_json = ?, description_body_hash = body_hash,
           description_status = 'done', stale_reason = NULL, description_by = 'agent', updated_at = ?
         WHERE project_id = ? AND id = ?`,
        [description, json(input.inputs), json(input.outputs), now(), projectId, box.id],
      );
      this.options.emit('map.updated', { changedNodeIds: [box.id], removedNodeIds: [] });
      return { content: `Described ${box.name}.` };
    }

    const end = (id: string) => {
      const r = store.sql.get('SELECT symbol_key, name FROM nodes WHERE id = ? AND project_id = ?', [id, projectId]) as
        | { symbol_key: string; name: string }
        | null;
      return r ? ({ id, key: r.symbol_key, name: r.name } satisfies DiffEnd) : null;
    };
    const from = end(String(input.from_id));
    const to = end(String(input.to_id));
    if (!from || !to) return fail(`there is no box with the ID ${String(from ? input.to_id : input.from_id)}.`);
    const link = await checkLink(root, map, from, to, String(input.file).replace(/\\/g, '/'), input.line as number, String(input.call_text));
    if (typeof link === 'string') return fail(link);
    saveLink(store, projectId, link, now());
    this.options.emit('map.updated', { changedNodeIds: [from.id], removedNodeIds: [] });
    await changes.refresh();
    return { content: `Added an arrow from ${from.name} to ${to.name}.` };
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
        const reminder = this.reminderAfterCompaction(sessionId);
        this.sessions.addMessage(sessionId, {
          role: 'user',
          content: [...results, ...(reminder ? [{ type: 'text' as const, text: reminder }] : [])],
        });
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
              tools: session.tools ?? originalTools(),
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
      else output = await this.dispatch(run, call.id, call.name, call.input as Record<string, unknown>);
    } catch (err) {
      output = { content: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }

    this.sessions.finishToolCall(call.id, output.status ?? (output.isError ? 'error' : 'ok'), output.content.slice(0, PREVIEW_CHARS), Date.now() - started);
    this.changed(sessionId);
    return { type: 'tool_result', tool_use_id: call.id, content: output.content, ...(output.isError ? { is_error: true } : {}) };
  }

  private async dispatch(run: Run, callId: string, name: string, input: Record<string, unknown>): Promise<ToolOutput & { status?: ToolCallStatus }> {
    const { sessionId } = run;
    const secrets = this.secrets();
    if (this.sessions.session(sessionId)!.mode === 'plan' && blockedInPlanMode(name, input, (f) => secrets.isSecret(f))) {
      return { content: 'Plan mode: read-only tools only. Present your plan with exit_plan_mode first.', isError: true, status: 'blocked_plan_mode' };
    }
    switch (name) {
      case 'run_command':
        return this.command(run, callId, input);
      case 'enter_plan_mode':
        this.sessions.setMode(sessionId, 'plan');
        return { content: "You're in plan mode. Present your plan with exit_plan_mode." };
      case 'exit_plan_mode':
        return this.proposePlan(run, input);
      case 'update_plan_step':
        return this.updateStep(sessionId, input);
      case 'map_add_link':
      case 'map_set_description':
        return this.annotate(name, input);
      default:
        return this.tool(name, input);
    }
  }

  private async tool(name: string, input: Record<string, unknown>): Promise<ToolOutput> {
    const { store, projectId, root, changes } = this.options;
    const output = await runTool(name, input, {
      files: new FileTools({ root, secrets: this.secrets() }),
      map: new MapTools(store, projectId, () => changes.overlay()?.diff ?? null, (request) => this.options.walkthroughs?.show(request)),
    });
    if (!isReadOnlyTool(name) && !output.isError) await this.filesChanged();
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

    const timeout = typeof input.timeout_seconds === 'number' ? input.timeout_seconds : null;
    const output = await runCommand(command, { cwd: this.options.root, timeoutSeconds: timeout, signal: run.abort.signal });
    // Commands can change files too. In plan mode only reading commands get this far.
    if (this.sessions.session(run.sessionId)!.mode !== 'plan') await this.filesChanged();
    return run.abort.signal.aborted ? { ...output, status: 'cancelled' } : output;
  }

  /** Pauses until the user answers. Null means they pressed Stop. */
  private async ask(run: Run, pending: AgentPending): Promise<Answer | null> {
    const { signal } = run.abort;
    if (signal.aborted) return null;
    let onAbort = () => {};
    const answered = new Promise<Answer | null>((resolve) => {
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
