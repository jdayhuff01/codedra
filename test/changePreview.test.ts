// Change previews (Phase 2 spec §6, build step 5): the agent edits a small project that has a map, against
// a fake model. A real database, parser, git repository and worktree.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BetaMessage, MessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentService } from '../src/host/agent/service';
import { AgentStore } from '../src/host/store/agentStore';
import { Store } from '../src/host/store/store';
import { loadParsers, scanInto } from './helpers';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

type Block = Record<string, unknown>;
type Step = Block[] | string | (() => Block[] | string);
let nextId = 0;
const call = (name: string, input: unknown): Block => ({ type: 'tool_use', id: `toolu_${++nextId}`, name, input });

const MAIN = `import { total, format } from './orders.js';

export function report(items) {
  return format(total(items));
}
`;
const ORDERS = `export function total(items) {
  return items.reduce((sum, item) => sum + item.price, 0);
}

export function format(amount) {
  return amount.toFixed(2);
}
`;
const ORDERS_AFTER = `export function total(items) {
  return round(items.reduce((sum, item) => sum + item.price * item.quantity, 0));
}

export function round(amount) {
  return Math.round(amount * 100) / 100;
}
`;

let scratch: string;
let root: string;
let store: Store;
let projectId: string;
let agent: AgentService;
let script: Step[];
let requests: MessageCreateParamsNonStreaming[];

beforeEach(async () => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codedra-preview-')));
  root = path.join(scratch, 'repo');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(root, 'src', 'main.js'), MAIN);
  fs.writeFileSync(path.join(root, 'src', 'orders.js'), ORDERS);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  store = new Store(path.join(scratch, 'codedra.db'));
  projectId = store.getOrCreateProject(root, 'app').id;
  await scanInto(store, projectId, root, []);
  script = [];
  requests = [];
  const message = (content: Block[] | string, model: string): BetaMessage =>
    ({
      id: `msg_${++nextId}`,
      type: 'message',
      role: 'assistant',
      model,
      content: typeof content === 'string' ? [{ type: 'text', text: content }] : content,
      stop_reason: typeof content === 'string' ? 'end_turn' : 'tool_use',
      stop_sequence: null,
      stop_details: null,
      usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }) as unknown as BetaMessage;
  agent = new AgentService({
    store,
    projectId,
    projectName: 'app',
    root,
    storageDir: path.join(scratch, 'storage'),
    llm: async () => ({
      model: 'claude-sonnet-5-5',
      transport: async (params) => message('{"title":"Totals"}', params.model),
      streamTransport: async (params) => {
        requests.push(structuredClone(params));
        const step = script.shift();
        if (!step) throw new Error('The script ran out of replies.');
        return message(typeof step === 'function' ? step() : step, params.model);
      },
    }),
    settings: { effort: () => 'medium', budgetUsd: () => 5, secretPatterns: () => [] },
    emit: () => undefined,
    parser: { load: loadParsers },
    updateMap: async () => void (await scanInto(store, projectId, root, [])),
  });
});

afterEach(async () => {
  agent.dispose();
  await agent.whenIdle();
  const sessions = new AgentStore(store.sql);
  for (const s of agent.listSessions()) {
    const change = sessions.openChange(s.id);
    if (change) await agent.discardChange(change.id);
  }
  store.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const nodeId = (name: string) => String((store.sql.get('SELECT id FROM nodes WHERE name = ?', [name]) as { id: string }).id);
const write = (file: string, content: string) => call('write_file', { path: file, content });
const lastResults = () =>
  (requests.at(-1)!.messages.filter((m) => m.role === 'user').pop()!.content as unknown as Block[]).map((b) => String(b.content));

async function run() {
  const id = await agent.start('Count quantities in the total', 'medium');
  await agent.whenIdle();
  expect(agent.getSession(id)!.error).toBeNull();
  return id;
}

describe('the change’s map diff', () => {
  it('finds the boxes and arrows added, changed and removed, without touching the map', async () => {
    const before = store.sql.all('SELECT id, body_hash FROM nodes ORDER BY id');
    script = [[write('src/orders.js', ORDERS_AFTER)], 'Done.'];
    const id = await run();
    const { diff } = agent.changeOverlay()!;

    expect(diff.added.map((b) => b.name)).toEqual(['round']);
    expect(diff.added[0].node).toMatchObject({ kind: 'function', filePath: 'src/orders.js' });
    expect(diff.changed.map((b) => b.id)).toEqual([nodeId('total')]);
    expect(diff.changed[0].diffPath).toBe('src/orders.js');
    expect(diff.removed.map((b) => b.id)).toEqual([nodeId('format')]);
    expect(diff.arrowsAdded.map((a) => `${a.from}>${a.to}`)).toEqual(['total>round']);
    expect(diff.arrowsRemoved.map((a) => `${a.from}>${a.to}`)).toEqual(['report>format']);
    // report calls total, so the change reaches it.
    expect(diff.impact).toContain(nodeId('report'));
    expect(agent.getSession(id)!.change!.mapSummary).toBe('1 function changed, 1 new function, 1 function removed');
    expect(store.sql.all('SELECT id, body_hash FROM nodes ORDER BY id')).toEqual(before);
  });

  it('leaves out what the user changed in files the agent didn’t touch', async () => {
    fs.writeFileSync(path.join(root, 'src', 'main.js'), `${MAIN}\nexport function extra() {\n  return report([]);\n}\n`);
    script = [[write('src/orders.js', ORDERS_AFTER)], 'Done.'];
    await run();
    expect(agent.changeOverlay()!.diff.added.map((b) => b.name)).toEqual(['round']);
  });

  it('is what map_changes reports, and new boxes can be looked up', async () => {
    script = [
      [write('src/orders.js', ORDERS_AFTER)],
      [call('map_changes', {}), call('map_search', { query: 'round' })],
      'Done.',
    ];
    await run();
    const [changes, search] = lastResults();
    expect(changes).toContain('Boxes added:\n  - round (function, src/orders.js, id change:');
    expect(search).toContain('new in this change');
  });

  it('gives the diff editor the file before and after', async () => {
    script = [[write('src/orders.js', ORDERS_AFTER)], 'Done.'];
    await run();
    const file = await agent.changedFile(agent.changeOverlay()!.changeId, 'src/orders.js');
    expect(file.before).toBe(ORDERS);
    expect(fs.readFileSync(file.after!, 'utf8')).toBe(ORDERS_AFTER);
    await expect(agent.changedFile(agent.changeOverlay()!.changeId, '../outside.txt')).rejects.toThrow("doesn't touch");
  });

  it('goes away when the change is discarded', async () => {
    script = [[write('src/orders.js', ORDERS_AFTER)], 'Done.'];
    await run();
    await agent.discardChange(agent.changeOverlay()!.changeId);
    expect(agent.changeOverlay()).toBeNull();
  });
});

describe('descriptions the agent writes', () => {
  const describeRound = () => [
    call('map_set_description', {
      id: agent.changeOverlay()!.diff.added[0].id,
      description: 'Rounds an amount to cents.',
      inputs: [{ name: 'amount', meaning: 'a price' }],
    }),
  ];
  const saved = (name: string) =>
    store.sql.get('SELECT description, description_status, description_by FROM nodes WHERE name = ?', [name]);

  it('are put on the map when the change is applied, marked as the agent’s', async () => {
    script = [[write('src/orders.js', ORDERS_AFTER)], describeRound, 'Done.'];
    await run();
    expect(agent.changeOverlay()!.diff.added[0].node!.description).toBe('Rounds an amount to cents.');
    await agent.applyChange(agent.changeOverlay()!.changeId, false);
    expect(saved('round')).toEqual({ description: 'Rounds an amount to cents.', description_status: 'done', description_by: 'agent' });
  });

  it('are dropped if the code changes again', async () => {
    script = [
      [write('src/orders.js', ORDERS_AFTER)],
      describeRound,
      [write('src/orders.js', ORDERS_AFTER.replace('* 100) / 100', '* 1000) / 1000'))],
      'Done.',
    ];
    await run();
    expect(agent.changeOverlay()!.diff.added[0].description).toBeNull();
  });

  it('are refused for a box the change doesn’t touch', async () => {
    script = [[write('src/orders.js', ORDERS_AFTER)], () => [call('map_set_description', { id: nodeId('report'), description: 'x' })], 'Done.'];
    await run();
    expect(lastResults()[0]).toContain('only a box your change adds or edits');
  });
});

describe('map_add_link', () => {
  const DYNAMIC = `${ORDERS}
const handlers = { total, format };

export function dispatch(name, value) {
  return handlers[name](value);
}
`;
  const link = (call_text: string) => () => [
    call('map_add_link', {
      from_id: agent.changeOverlay()!.diff.added.find((b) => b.name === 'dispatch')!.id,
      to_id: nodeId('total'),
      file: 'src/orders.js',
      line: DYNAMIC.split('\n').findIndex((l) => l.includes('handlers[name]')) + 1,
      call_text,
    }),
  ];

  it('draws a call the parser couldn’t follow, and keeps it through later updates', async () => {
    script = [[write('src/orders.js', DYNAMIC)], link('handlers[name](value)'), 'Done.'];
    await run();
    expect(lastResults()[0]).toBe('Added an arrow from dispatch to total.');
    expect(agent.changeOverlay()!.diff.arrowsAdded.find((a) => a.inferred)).toMatchObject({ from: 'dispatch', to: 'total' });
    await agent.applyChange(agent.changeOverlay()!.changeId, false);
    const edge = store.sql.get("SELECT from_node_id, to_node_id FROM edges WHERE source = 'llm_inferred'");
    expect(edge).toEqual({ from_node_id: nodeId('dispatch'), to_node_id: nodeId('total') });
    const arrows = () => store.sql.all("SELECT 1 FROM edges WHERE source = 'llm_inferred'").length;
    await scanInto(store, projectId, root, []);
    expect(arrows()).toBe(1);
    // Once the caller's code changes, the arrow can't be vouched for.
    const file = path.join(root, 'src', 'orders.js');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('handlers[name](value)', 'value'));
    await scanInto(store, projectId, root, []);
    expect(arrows()).toBe(0);
  });

  it('refuses text that isn’t there', async () => {
    script = [[write('src/orders.js', DYNAMIC)], link('somethingElse(value)'), 'Done.'];
    await run();
    expect(lastResults()[0]).toContain("That text isn't at line");
  });
});
