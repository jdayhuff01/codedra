// The agent loop (Phase 2 spec §2, build step 3) end to end against a fake model that replays scripted
// replies: a real database, a real git repository, real tools.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BetaMessage, MessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentService } from '../src/host/agent/service';
import { BranchChanges } from '../src/host/changes/branchChanges';
import { loadParsers } from './helpers';
import { AgentStore } from '../src/host/store/agentStore';
import { Store, type ProjectRow } from '../src/host/store/store';
import type { AgentEffort, AgentSessionView } from '../src/shared/protocol';
import { scanInto } from './helpers';

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

type Block = Record<string, unknown>;
interface Reply {
  content: Block[];
  stop?: string;
  /** Output tokens, to make a reply expensive. */
  output?: number;
}
/** A scripted reply, or a function run when the request arrives. */
type Step = Reply | ((params: MessageCreateParamsNonStreaming, signal?: AbortSignal) => Reply | Promise<Reply>);

const say = (text: string): Reply => ({ content: [{ type: 'text', text }] });
let nextId = 0;
const call = (name: string, input: unknown): Block => ({ type: 'tool_use', id: `toolu_${++nextId}`, name, input });
const use = (...calls: Block[]): Reply => ({ content: calls, stop: 'tool_use' });

let scratch: string;
let root: string;
let store: Store;
let project: ProjectRow;
let agent: AgentService;
let changes: BranchChanges;
let script: Step[];
let requests: MessageCreateParamsNonStreaming[];
let events: string[];
let budget: number;

function message(reply: Reply, model: string): BetaMessage {
  return {
    id: `msg_${++nextId}`,
    type: 'message',
    role: 'assistant',
    model,
    content: reply.content,
    stop_reason: reply.stop ?? 'end_turn',
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 1000, output_tokens: reply.output ?? 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as unknown as BetaMessage;
}

function createAgent(maxTurns?: number): AgentService {
  changes = new BranchChanges({
    store,
    projectId: project.id,
    root,
    storageDir: path.join(scratch, 'storage'),
    emit: (type) => events.push(type),
    parser: { load: loadParsers },
  });
  return new AgentService({
    store,
    projectId: project.id,
    projectName: 'app',
    root,
    changes,
    llm: async () => ({
      model: 'claude-sonnet-5-5',
      // The title call.
      transport: async (params) => message(say('{"title":"Greeting change"}'), params.model),
      streamTransport: async (params, options) => {
        requests.push(structuredClone(params));
        const step = script.shift();
        if (!step) throw new Error('The script ran out of replies.');
        const reply = typeof step === 'function' ? await step(params, options.signal) : step;
        for (const block of reply.content) if (block.type === 'text') options.onText?.(String(block.text));
        return message(reply, params.model);
      },
    }),
    settings: { effort: () => 'medium', budgetUsd: () => budget, secretPatterns: () => [] },
    emit: (type) => events.push(type),
    maxTurns,
  });
}

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codedra-agent-')));
  root = path.join(scratch, 'repo');
  fs.mkdirSync(root);
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(root, 'greet.js'), "const greeting = 'hello';\nconsole.log(greeting);\n");
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  store = new Store(path.join(scratch, 'codedra.db'));
  project = store.getOrCreateProject(root, 'app');
  script = [];
  requests = [];
  events = [];
  budget = 5;
  agent = createAgent();
});

afterEach(async () => {
  agent.dispose();
  await agent.whenIdle();
  await changes.dispose();
  store.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const userFile = (name = 'greet.js') => fs.readFileSync(path.join(root, name), 'utf8');
const view = (id: string): AgentSessionView => agent.getSession(id)!;
const tools = (id: string) => view(id).items.flatMap((i) => (i.kind === 'tool' ? [i] : []));

async function run(prompt = 'Change the greeting', effort: AgentEffort = 'medium'): Promise<string> {
  const id = await agent.start(prompt, effort);
  await agent.whenIdle();
  return id;
}

/** Waits until the agent is waiting for the user. */
async function waitForPending(id: string): Promise<NonNullable<AgentSessionView['pending']>> {
  for (let i = 0; i < 500; i++) {
    const pending = view(id).pending;
    if (pending) return pending;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Never asked. Status ${view(id).status}: ${view(id).error}`);
}

/** The tool results sent with the nth request. */
function results(n: number): { content: string; is_error?: boolean }[] {
  const last = requests[n].messages.filter((m) => m.role === 'user').pop()!;
  return (last.content as unknown as Block[]).filter((b) => b.type === 'tool_result') as never;
}

const edit = () => call('edit_file', { path: 'greet.js', old_text: "'hello'", new_text: "'hi'" });

describe('walking through uncommitted changes', () => {
  // The sample repo has no functions, so it gets one, committed, to be a box on the map.
  const hail = "export function hail() {\n  return 'hello';\n}\n";
  beforeEach(async () => {
    fs.writeFileSync(path.join(root, 'hail.js'), hail);
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'hail');
    await scanInto(store, project.id, root, []);
  });

  it('sends the diff and the boxes it touches to an agent that cannot edit, without secrets', async () => {
    fs.writeFileSync(path.join(root, 'hail.js'), hail.replace("'hello'", "'howdy'"));
    fs.writeFileSync(path.join(root, '.env'), 'PASSWORD=hunter2\n');
    script = [say('Done.')];
    const id = await agent.walkThroughUncommitted('medium');
    await agent.whenIdle();
    const sent = JSON.stringify(requests[0].messages);
    expect(sent).toContain('howdy');
    expect(sent).toContain('hail.js (edited)');
    expect(sent).toMatch(/- hail \(function\), ID /);
    expect(sent).not.toContain('hunter2');
    expect(view(id).mode).toBe('plan');
    // The chat shows the question, not the diff.
    expect(view(id).items.flatMap((i) => (i.kind === 'user' ? [i.text] : []))).toEqual(['Walk me through my uncommitted changes']);
  });

  it('says when there is nothing uncommitted', async () => {
    await expect(agent.walkThroughUncommitted('medium')).rejects.toThrow('no uncommitted changes');
    expect(requests).toHaveLength(0);
  });
});

describe('a turn', () => {
  it('reads, then edits the user’s files on their branch', async () => {
    script = [use(call('read_file', { path: 'greet.js' })), use(edit()), say('Changed it.')];
    const id = await run();

    expect(view(id).status).toBe('idle');
    expect(userFile()).toContain("'hi'");
    expect(git(root, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(git(root, 'log', '--oneline').split('\n')).toHaveLength(1); // nothing committed
    expect(git(root, 'diff', '--cached', '--name-only')).toBe(''); // or staged
    expect(changes.overlay()!.files).toEqual([{ path: 'greet.js', status: 'modified', added: 1, removed: 1 }]);
    expect(results(1)[0].content).toContain("const greeting = 'hello';");
    expect(view(id).items.map((i) => i.kind)).toEqual(['user', 'tool', 'tool', 'assistant']);
    expect(events).toContain('agent.delta');
    expect(events).toContain('change.overlay');
  });

  it('only ever adds to the conversation, with the same system prompt and tools', async () => {
    script = [use(call('list_dir', { path: '.' })), use(edit()), say('Done.'), say('You are welcome.')];
    const id = await run();
    await agent.send(id, 'Thanks');
    await agent.whenIdle();

    expect(requests).toHaveLength(4);
    for (let i = 1; i < requests.length; i++) {
      const before = requests[i - 1];
      expect(requests[i].messages.slice(0, before.messages.length)).toEqual(before.messages);
      expect(requests[i].system).toEqual(before.system);
      expect(requests[i].tools).toEqual(before.tools);
    }
  });

  it('asks for streaming tool inputs, compaction and the cache', async () => {
    script = [say('Hi.')];
    await run();
    const request = requests[0];
    expect(request.model).toBe('claude-sonnet-5-5');
    expect(request.output_config).toEqual({ effort: 'medium' });
    expect(request.context_management).toEqual({ edits: [{ type: 'compact_20260112' }] });
    expect(request.betas).toContain('compact-2026-01-12');
    expect(request.cache_control).toEqual({ type: 'ephemeral' });
    expect(request.tools!.every((t) => 'eager_input_streaming' in t && t.eager_input_streaming)).toBe(true);
  });

  it('sends an effort change as a message, leaving the request’s own effort alone', async () => {
    script = [say('First.'), say('Second.')];
    const id = await run();
    agent.setEffort(id, 'high');
    await agent.send(id, 'Think harder');
    await agent.whenIdle();

    expect(requests[1].output_config).toEqual({ effort: 'medium' });
    expect(requests[1].messages.at(-1)).toEqual({ role: 'system', content: [], output_config: { effort: 'high' } });
    expect(view(id).items.map((i) => i.kind)).toEqual(['user', 'assistant', 'user', 'assistant']);
  });

  it('adds a message typed while it works at the next turn', async () => {
    script = [
      async () => {
        await agent.send(agent.listSessions()[0].id, 'Also say goodbye');
        return use(call('list_dir', { path: '.' }));
      },
      say('Will do.'),
    ];
    const id = await agent.start('Change the greeting', 'medium');
    await agent.whenIdle();
    expect(requests[1].messages.at(-1)).toEqual({ role: 'user', content: [{ type: 'text', text: 'Also say goodbye' }] });
    expect(view(id).queued).toEqual([]);
  });

});

describe('tool calls', () => {
  it('returns bad input to the model as an error instead of running it', async () => {
    script = [use(call('write_file', { path: 'new.js' }), call('made_up', {}), call('read_file', { path: 'greet.js', start_line: 'one' })), say('Sorry.')];
    await run();
    expect(results(1).map((r) => [r.is_error, r.content])).toEqual([
      [true, 'Error: "content" is required.'],
      [true, 'Error: There is no tool called made_up.'],
      [true, 'Error: "start_line" must be a whole number.'],
    ]);
    expect(userFile()).toContain("'hello'");
  });

  it.each([
    ['a refusal', 'refusal', /declined/],
    ['a cut-off reply', 'max_tokens', /cut off/],
  ])('runs nothing from %s', async (_, stop, error) => {
    script = [{ content: [edit()], stop }];
    const id = await run();
    expect(view(id).status).toBe('failed');
    expect(view(id).error).toMatch(error);
    expect(userFile()).toContain("'hello'");

    // The session still works afterwards.
    script = [say('Trying again.')];
    await agent.send(id, 'Again');
    await agent.whenIdle();
    expect(view(id).status).toBe('idle');
  });
});

describe('commands', () => {
  const node = 'node -e "console.log(process.cwd())"';

  it('runs a read-only command without asking', async () => {
    script = [use(call('run_command', { command: 'git status' })), say('Clean.')];
    const id = await run();
    expect(tools(id)[0].status).toBe('ok');
    expect(results(1)[0].content).toMatch(/^Exit code 0/);
  });

  it('waits for permission, and runs in the user’s folder', async () => {
    script = [use(call('run_command', { command: node })), say('Ran it.')];
    const id = await agent.start('Run it', 'medium');
    const pending = await waitForPending(id);
    expect(pending).toMatchObject({ kind: 'permission', command: node });
    expect(view(id).status).toBe('waiting_user');
    agent.answerPermission((pending as { toolCallId: string }).toolCallId, 'once');
    await agent.whenIdle();
    expect(results(1)[0].content).toContain(root);
  });

  it('tells the model when a command is denied', async () => {
    script = [use(call('run_command', { command: node })), say('Fine.')];
    const id = await agent.start('Run it', 'medium');
    const pending = await waitForPending(id);
    agent.answerPermission((pending as { toolCallId: string }).toolCallId, 'deny');
    await agent.whenIdle();
    expect(results(1)[0]).toMatchObject({ is_error: true, content: 'The user denied this command.' });
    expect(tools(id)[0].status).toBe('denied');
  });

  it('remembers "always allow" for the project', async () => {
    script = [use(call('run_command', { command: 'node greet.js' })), say('Once.')];
    const id = await agent.start('Run it', 'medium');
    const pending = await waitForPending(id);
    expect(pending).toMatchObject({ canRemember: true, prefixes: ['node greet.js'] });
    agent.answerPermission((pending as { toolCallId: string }).toolCallId, 'always');
    await agent.whenIdle();

    script = [use(call('run_command', { command: 'node greet.js' })), say('Twice.')];
    await agent.send(id, 'Again');
    await agent.whenIdle(); // would hang if it asked
    expect(results(3)[0].content).toContain('hello');
  });

  it('shows a command’s file changes too', async () => {
    script = [use(call('run_command', { command: `node -e "require('fs').writeFileSync('made.txt','x')"` })), say('Made.')];
    const id = await agent.start('Make a file', 'medium');
    const pending = await waitForPending(id);
    agent.answerPermission((pending as { toolCallId: string }).toolCallId, 'once');
    await agent.whenIdle();
    expect(changes.overlay()!.files.map((f) => f.path)).toEqual(['made.txt']);
  });
});

describe('stopping and limits', () => {
  it('Stop while waiting for permission leaves a conversation that can continue', async () => {
    script = [use(call('run_command', { command: 'node greet.js' }), edit())];
    const id = await agent.start('Run it', 'medium');
    await waitForPending(id);
    agent.stop(id);
    await agent.whenIdle();
    expect(view(id).status).toBe('stopped');
    expect(tools(id).map((t) => t.status)).toEqual(['cancelled', 'cancelled']);

    script = [say('Carrying on.')];
    await agent.send(id, 'Continue');
    await agent.whenIdle();
    const sent = requests[1].messages;
    expect((sent.at(-2)!.content as unknown as Block[]).map((b) => b.type)).toEqual(['tool_result', 'tool_result']);
  });

  it('Stop cancels the request in flight', async () => {
    script = [
      (_, signal) =>
        new Promise<Reply>((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted')))),
    ];
    const id = await agent.start('Wait', 'medium');
    await new Promise((r) => setTimeout(r, 50));
    agent.stop(id);
    await agent.whenIdle();
    expect(view(id)).toMatchObject({ status: 'stopped', error: null });
  });

  it('answers tool calls left over from a VS Code restart', async () => {
    script = [say('Hi.')];
    const id = await run();
    const sessions = new AgentStore(store.sql);
    const dangling = call('read_file', { path: 'greet.js' });
    const m = sessions.addMessage(id, { role: 'assistant', content: [dangling as never] });
    sessions.startToolCall(id, m.id, String(dangling.id), 'read_file', dangling.input);

    script = [say('Back.')];
    await agent.send(id, 'Still there?');
    await agent.whenIdle();
    expect((requests[1].messages.at(-2)!.content as unknown as Block[])[0]).toMatchObject({ type: 'tool_result', tool_use_id: dangling.id });
    expect(tools(id)[0].status).toBe('cancelled');
  });

  it('pauses at the session budget and carries on when told to', async () => {
    budget = 0.5;
    // 100K output tokens on Sonnet 5.5 is $1.
    script = [{ ...use(call('list_dir', { path: '.' })), output: 100_000 }, say('Done.')];
    const id = await agent.start('Expensive', 'medium');
    const pending = await waitForPending(id);
    expect(pending).toMatchObject({ kind: 'budget', budgetUsd: 0.5, addUsd: 0.5 });
    expect(requests).toHaveLength(1);
    agent.continueRun(id);
    await agent.whenIdle();
    expect(requests).toHaveLength(2);
    expect(view(id).status).toBe('idle');
    expect(view(id).budgetUsd).toBeGreaterThan(1.4);
  });

  it('pauses after too many turns in a row', async () => {
    agent = createAgent(2);
    const list = () => use(call('list_dir', { path: '.' }));
    script = [list(), list(), say('Done.')];
    const id = await agent.start('Loop', 'medium');
    expect(await waitForPending(id)).toEqual({ kind: 'turns', turns: 2 });
    agent.continueRun(id);
    await agent.whenIdle();
    expect(requests).toHaveLength(3);
  });

  it('runs one session at a time', async () => {
    script = [use(call('run_command', { command: 'node greet.js' }))];
    const id = await agent.start('First', 'medium');
    await waitForPending(id);
    await expect(agent.start('Second', 'medium')).rejects.toThrow(/already working/);
    agent.stop(id);
  });
});

describe('records', () => {
  it('logs each call against the session and names it', async () => {
    script = [say('Hi.')];
    const id = await run();
    const calls = store.sql.all('SELECT purpose, session_id, cost_usd FROM llm_calls ORDER BY purpose') as Record<string, unknown>[];
    expect(calls.map((c) => c.purpose)).toEqual(['agent', 'agent_title']);
    expect(calls.every((c) => c.session_id === id)).toBe(true);
    expect(view(id).costUsd).toBeCloseTo(calls.reduce((n, c) => n + Number(c.cost_usd), 0), 8);
    expect(view(id).title).toBe('Greeting change');
  });

  it('deletes old sessions but keeps their usage', async () => {
    script = [say('Hi.')];
    const old = await run('A question');

    const later = new Date(Date.now() + 31 * 86_400_000);
    expect(new AgentStore(store.sql).deleteOldSessions(project.id, later)).toBe(1);
    expect(agent.getSession(old)).toBeNull();
    const kept = store.sql.get('SELECT COUNT(*) AS n FROM llm_calls WHERE session_id IS NULL') as { n: number };
    expect(kept.n).toBe(2);
  });
});

describe('plan mode', () => {
  it('can show a walkthrough, with no approval, since it only changes what is displayed', async () => {
    script = [use(call('map_show', { title: 'Greeting', steps: [{ node_id: 'nope', note: 'Says hello.' }] })), say('Done.')];
    const id = await agent.start('how does the greeting work?', 'medium', true);
    await agent.whenIdle();
    // Refused for the box, not for plan mode.
    expect(results(1)[0].content).toContain('not boxes on the map: nope');
    expect(agent.getSession(id)!.pending).toBeNull();
  });

  const plan = (over: Record<string, unknown> = {}) =>
    call('exit_plan_mode', {
      summary: 'Say hi instead of hello.',
      steps: [{ title: 'Change the greeting', description: 'Edit greet.js.', new_boxes: [{ name: 'farewell', file: './greet.js' }] }],
      ...over,
    });

  async function propose(): Promise<string> {
    const id = await agent.start('Change the greeting', 'medium', true);
    expect(await waitForPending(id)).toEqual({ kind: 'plan' });
    return id;
  }

  it('starts read-only and says so to the model, not in the chat', async () => {
    script = [use(edit(), call('run_command', { command: 'node greet.js' })), say('Right, planning first.')];
    const id = await agent.start('Change the greeting', 'medium', true);
    await agent.whenIdle(); // the command is refused outright, not put to the user

    expect(view(id).mode).toBe('plan');
    expect(tools(id).map((t) => t.status)).toEqual(['blocked_plan_mode', 'blocked_plan_mode']);
    expect(results(1)[0].content).toMatch(/^Plan mode/);
    expect(userFile()).toContain("'hello'");
    expect(JSON.stringify(requests[0].messages[0])).toContain("You're in plan mode");
    expect(view(id).items[0]).toEqual({ kind: 'user', text: 'Change the greeting' });
  });

  it('allows reading commands', async () => {
    script = [use(call('run_command', { command: 'git status' })), say('Clean.')];
    const id = await agent.start('Look', 'medium', true);
    await agent.whenIdle();
    expect(tools(id)[0].status).toBe('ok');
  });

  it('waits for approval, then builds and ticks off steps', async () => {
    script = [
      use(plan()),
      use(call('update_plan_step', { step: 1, status: 'in_progress' }), edit(), call('update_plan_step', { step: 1, status: 'done' })),
      say('Done.'),
    ];
    const id = await propose();
    expect(view(id).status).toBe('waiting_user');
    expect(view(id).plan).toMatchObject({ approved: false, steps: [{ status: 'pending', boxes: [{ nodeId: null, filePath: 'greet.js' }] }] });
    expect(agent.planOverlay()).toMatchObject({ sessionId: id, focusStep: null });

    await agent.approvePlan(id);
    await agent.whenIdle();
    expect(results(1)[0].content).toContain('approved the plan');
    expect(view(id)).toMatchObject({ mode: 'build', status: 'idle', plan: { approved: true, steps: [{ status: 'done' }] } });
    expect(userFile()).toContain("'hi'");
  });

  it('takes a reply as a comment on the plan and stays in plan mode', async () => {
    script = [use(plan()), use(plan({ summary: 'Revised.' }))];
    const id = await propose();
    await agent.send(id, 'Say hey instead');
    for (let i = 0; i < 500 && view(id).plan?.summary !== 'Revised.'; i++) await new Promise((r) => setTimeout(r, 10));
    await waitForPending(id);

    expect(view(id)).toMatchObject({ mode: 'plan', plan: { summary: 'Revised.', approved: false } });
    expect(JSON.stringify(requests[1].messages.at(-2))).toContain("hasn't approved");
    expect(requests[1].messages.at(-1)).toEqual({ role: 'user', content: [{ type: 'text', text: 'Say hey instead' }] });
    agent.stop(id);
  });

  it('can still be approved after the agent was stopped', async () => {
    script = [use(plan())];
    const id = await propose();
    agent.stop(id);
    await agent.whenIdle();

    script = [say('Building.')];
    await agent.approvePlan(id);
    await agent.whenIdle();
    expect(view(id)).toMatchObject({ mode: 'build', plan: { approved: true } });
    expect(JSON.stringify(requests[1].messages.at(-1))).toContain('The plan is approved');
  });

  it('rejects a plan that names a box that is not on the map', async () => {
    script = [use(plan({ steps: [{ title: 'x', description: 'y', boxes: ['nope'] }] })), say('Let me look.')];
    const id = await agent.start('Plan', 'medium', true);
    await agent.whenIdle();
    expect(results(1)[0].content).toContain('no boxes with these IDs: nope');
    expect(view(id).plan).toBeNull();
  });

  it('checks the shape of each step', async () => {
    script = [use(plan({ steps: [{ title: 'x' }] })), say('Oops.')];
    await agent.start('Plan', 'medium', true);
    await agent.whenIdle();
    expect(results(1)[0].content).toBe('Error: "steps[0].description" is required.');
  });

  it('lets the agent choose plan mode itself', async () => {
    script = [use(call('enter_plan_mode', {}), edit()), say('Planning.')];
    const id = await run();
    expect(view(id).mode).toBe('plan');
    expect(tools(id).map((t) => t.status)).toEqual(['ok', 'blocked_plan_mode']);
  });

  it('sends the plan again after the conversation is summarized', async () => {
    script = [
      use(plan()),
      { content: [{ type: 'compaction', content: 'Summary.', encrypted_content: null }, call('list_dir', { path: '.' })], stop: 'tool_use' },
      say('Done.'),
    ];
    const id = await propose();
    await agent.approvePlan(id);
    await agent.whenIdle();
    const sent = JSON.stringify(requests[2].messages.at(-1));
    expect(sent).toContain('The approved plan, with progress so far');
    expect(view(id).items.some((i) => i.kind === 'user' && i.text.includes('approved plan'))).toBe(false);
  });

  it('keeps the tool list a session started with', async () => {
    script = [say('Hi.'), say('Again.')];
    const id = await run();
    // A session from before tool lists were saved.
    store.sql.run('UPDATE agent_sessions SET tools_json = NULL WHERE id = ?', [id]);
    await agent.send(id, 'Again');
    await agent.whenIdle();
    const names = (r: MessageCreateParamsNonStreaming) => r.tools!.map((t) => ('name' in t ? t.name : ''));
    expect(names(requests[0])).toContain('exit_plan_mode');
    expect(names(requests[1])).toHaveLength(11);
    expect(names(requests[1])).not.toContain('exit_plan_mode');
  });
});
