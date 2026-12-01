// The LLM passes (build step 4) end to end, with a fake transport instead of the API: app brief,
// gap fill and its Validator, bottom-up descriptions with cycle groups, flow summaries, and feature groups.
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { BetaMessage, MessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Transport } from '../src/host/llm/client';
import { validate } from '../src/host/llm/gapFill';
import { deriveFromRoutes } from '../src/host/llm/grouper';
import { runLlmPasses } from '../src/host/scan/llmPasses';
import { LlmStore } from '../src/host/store/llmStore';
import { MapReader } from '../src/host/store/mapReader';
import { Store, type ProjectRow } from '../src/host/store/store';
import { FIXTURES, scanInto } from './helpers';

let dir: string;
let root: string;
let store: Store;
let project: ProjectRow;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'flowmap-llm-'));
  root = path.join(dir, 'app');
  cpSync(path.join(FIXTURES, 'express-app'), root, { recursive: true });
  // Give the runtime prefix a default the gap fill can find evidence for.
  const app = path.join(root, 'src/app.ts');
  writeFileSync(app, readFileSync(app, 'utf8').replace('${process.env.API_VERSION}', "${process.env.API_VERSION ?? 'v1'}"));
  store = new Store(path.join(dir, 'flowmap.db'));
  project = store.getOrCreateProject(root, 'express-app');
  await scanInto(store, project.id, root, ['express']);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A fake Claude: answers each kind of request the way a good model would, and records what it was asked. */
function fakeClaude() {
  const calls: { kind: string; params: MessageCreateParamsNonStreaming }[] = [];
  const reply = (content: unknown[], stop: string = 'end_turn'): BetaMessage =>
    ({
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-5-5',
      content,
      stop_reason: stop,
      stop_sequence: null,
      stop_details: null,
      usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 },
    }) as unknown as BetaMessage;
  const json = (value: unknown) => reply([{ type: 'text', text: JSON.stringify(value) }]);
  const userText = (params: MessageCreateParamsNonStreaming) => {
    const first = params.messages[0].content;
    return typeof first === 'string' ? first : '';
  };

  const transport: Transport = async (params) => {
    const system = Array.isArray(params.system) ? params.system[0].text : '';
    const text = userText(params);
    if (system.startsWith('You are writing the app brief')) {
      calls.push({ kind: 'brief', params });
      if (params.messages.length === 1) {
        return reply([{ type: 'tool_use', id: 'tu_1', name: 'glob', input: { pattern: 'src/routes/*.ts' } }], 'tool_use');
      }
      return reply(
        [
          {
            type: 'tool_use',
            id: 'tu_2',
            name: 'submit_app_brief',
            input: {
              purpose: 'A shop backend: customers place and cancel orders, paid by card.',
              users: ['shoppers'],
              features: [{ name: 'Orders', description: 'Place, view and cancel orders.' }],
              domain_terms: [{ term: 'charge', meaning: 'A card payment taken through Stripe.' }],
              architecture: 'Express routers call services, which call repositories (Prisma) and Stripe.',
              data: 'Orders, users and categories in a Prisma database.',
              external_services: [{ name: 'Stripe', used_for: 'card payments' }],
              conventions: ['Services are classes with an exported instance.'],
              open_questions: [],
            },
          },
        ],
        'tool_use',
      );
    }
    if (system.startsWith('You are helping FlowMap complete')) {
      calls.push({ kind: 'gap_fill', params });
      const line = readFileSync(path.join(root, 'src/app.ts'), 'utf8').split('\n').findIndex((l) => l.includes("?? 'v1'")) + 1;
      return json({
        results: [
          {
            item: 1,
            decision: 'prefix',
            target: null,
            prefix: '/v1',
            evidence_file: 'src/app.ts',
            evidence_line: line,
            evidence_text: "process.env.API_VERSION ?? 'v1'",
            reason: 'The environment variable defaults to v1.',
          },
        ],
      });
    }
    if (system.startsWith('You write the descriptions')) {
      const members = [...text.matchAll(/^Function: (.+) \(\w+\)$/gm)].map((m) => m[1]);
      const describe = (name: string) => ({ description: `${name} does its job.`, inputs: [], outputs: [], calls: [{ call: 1, data: 'the data' }] });
      if (text.includes('call each other')) {
        calls.push({ kind: `group:${members.join('+')}`, params });
        return json({ members: members.map((name, i) => ({ member: i + 1, ...describe(name) })) });
      }
      calls.push({ kind: `node:${members[0]}`, params });
      return json(describe(members[0]));
    }
    if (system.startsWith('You write the flow summaries')) {
      calls.push({ kind: 'flow', params });
      return json({ summary: `${/^Route: (.*?)(?: \(registered in .*\))?$/m.exec(text)?.[1]} in brief.` });
    }
    if (system.startsWith('You sort the routes')) {
      calls.push({ kind: 'group_routes', params });
      const lines = text.split('\n').filter((l) => /^\d+\. /.test(l));
      const num = (pred: (l: string) => boolean) => lines.filter(pred).map((l) => Number(l.split('.')[0]));
      return json({
        groups: [
          { ref: 'N1', name: 'Orders', description: 'Placing and cancelling orders.', routes: num((l) => l.includes('/orders')) },
          { ref: 'N2', name: 'Accounts', description: 'The signed-in user.', routes: num((l) => /\/(users|members)\//.test(l)) },
          { ref: 'N3', name: 'Catalog', description: 'Product categories.', routes: num((l) => l.includes('/categories')) },
          { ref: 'N4', name: 'Operations', description: 'Health and legacy endpoints.', routes: num((l) => /\/health|\/legacy/.test(l)) },
        ],
      });
    }
    if (system.startsWith('You place functions')) {
      calls.push({ kind: 'group_leftovers', params });
      const fns = text.split('\n').filter((l) => /^\d+\. /.test(l));
      return json({
        new_groups: [{ ref: 'N1', name: 'Email', description: 'Sending email in the background.' }],
        assignments: fns.map((_, i) => ({ function: i + 1, group: 'N1' })),
      });
    }
    throw new Error(`Unexpected request: ${system.slice(0, 60)}`);
  };
  return { transport, calls };
}

function run(fake: ReturnType<typeof fakeClaude>) {
  const scan = store.createScan(project.id, 'full', null);
  const stages: string[] = [];
  const promise = runLlmPasses({
    store,
    llmStore: new LlmStore(store.sql),
    reader: new MapReader(store.sql),
    project,
    scanId: scan.id,
    setup: { transport: fake.transport, models: { brief: 'claude-sonnet-5-5', describe: 'claude-haiku-5-5' } },
    onStage: (s) => stages.push(s),
    onProgress: () => undefined,
  });
  return { promise, stages, scanId: scan.id };
}

const nodeByName = (name: string) => new MapReader(store.sql).graph(project.id, null).nodes.find((n) => n.name === name)!;

describe('LLM passes', () => {
  it('runs every stage in order and writes the brief, descriptions, summaries and groups', async () => {
    const fake = fakeClaude();
    const { promise, stages, scanId } = run(fake);
    const result = await promise;
    // Describing runs twice: new functions, then (after any impact review) whatever is still stale.
    expect(stages).toEqual(['brief', 'gap_fill', 'validating', 'analyzing', 'describing', 'describing', 'grouping']);

    // App brief, written to .flowmap with the hand-off folder ignored.
    expect(result.briefGenerated).toBe(true);
    const brief = readFileSync(path.join(root, '.flowmap/app-brief.md'), 'utf8');
    expect(brief).toContain('# App brief: express-app');
    expect(brief).toContain('**Stripe**: card payments');
    expect(readFileSync(path.join(root, '.flowmap/.gitignore'), 'utf8')).toBe('handoffs/\n');
    // The brief agent got its glob result back as a tool_result.
    const secondTurn = fake.calls.filter((c) => c.kind === 'brief')[1].params.messages[2];
    expect(JSON.stringify(secondTurn)).toContain('src/routes/orders.ts');

    // Gap fill: the runtime prefix was filled from evidence in the code.
    expect(result.edgesInferred).toBe(1);
    expect(nodeByName('GET /v1/legacy/status')).toMatchObject({ routePath: '/v1/legacy/status' });

    // Every function, database and service is described; routes carry their flow summary.
    const graph = new MapReader(store.sql).graph(project.id, null);
    expect(graph.nodes.filter((n) => n.descriptionStatus !== 'done').map((n) => n.name)).toEqual([]);
    expect(nodeByName('POST /api/orders').description).toBe('POST /api/orders in brief.');
    expect(nodeByName('stripe').description).toContain('outside the app');

    // Groups: functions follow their routes, cross-cutting code is Shared, unreached code was placed by the LLM.
    const llmStore = new LlmStore(store.sql);
    const groups = new Map(llmStore.groups(project.id).map((g) => [g.id, g]));
    const groupOf = (name: string) => groups.get(llmStore.groupAssignments(project.id).get(nodeByName(name).id)?.groupId ?? '')?.name;
    expect(groupOf('POST /api/orders')).toBe('Orders');
    expect(groupOf('OrderService.calculateTotals')).toBe('Orders');
    expect(groupOf('buildTree')).toBe('Catalog');
    expect(groupOf('verifyToken')).toBe('Shared');
    expect(groupOf('sendEmail')).toBe('Email');

    // Every call was logged with tokens and cost, and added to the scan's totals.
    const scan = store.getScan(scanId)!;
    expect(scan.costUsd).toBeGreaterThan(0);
    expect(scan.inputTokens).toBe(1000 * fake.calls.length);
  });

  it('describes callees before callers, and a cycle in one call', async () => {
    const fake = fakeClaude();
    await run(fake).promise;
    const order = fake.calls.map((c) => c.kind);
    const at = (kind: string) => order.indexOf(kind);
    expect(at('node:PaymentService.charge')).toBeLessThan(at('node:OrderService.createOrder'));
    expect(at('node:OrderService.createOrder')).toBeLessThan(at('node:POST / handler'));
    expect(order.filter((k) => k.startsWith('group:'))).toEqual(['group:walkCategory+visitChildren']);
    expect(at('group:walkCategory+visitChildren')).toBeLessThan(at('node:buildTree'));
    // A caller's prompt includes what its callees do.
    const createOrder = fake.calls.find((c) => c.kind === 'node:OrderService.createOrder')!;
    expect(JSON.stringify(createOrder.params.messages)).toContain('PaymentService.charge: PaymentService.charge does its job.');
    // Every request sends the brief as a cached system block, with a refusal fallback.
    expect(createOrder.params.system).toEqual([
      expect.objectContaining({ type: 'text' }),
      expect.objectContaining({ cache_control: { type: 'ephemeral' } }),
    ]);
    expect(createOrder.params).toMatchObject({ model: 'claude-haiku-5-5', fallbacks: 'default', output_config: { effort: 'low' } });
  });

  it('costs nothing to run again when nothing changed', async () => {
    await run(fakeClaude()).promise;
    const again = fakeClaude();
    const result = await run(again).promise;
    expect(again.calls).toEqual([]);
    expect(result.briefGenerated).toBe(false);
  });

  it('keeps an edited brief and never overwrites it', async () => {
    const briefPath = path.join(root, '.flowmap/app-brief.md');
    await run(fakeClaude()).promise;
    writeFileSync(briefPath, '# My own brief\nA shop.');
    const fake = fakeClaude();
    // A stale description forces a describe call, which must use the edited brief.
    store.sql.run("UPDATE nodes SET description_status = 'stale' WHERE name = 'verifyToken'");
    await run(fake).promise;
    expect(readFileSync(briefPath, 'utf8')).toBe('# My own brief\nA shop.');
    const call = fake.calls.find((c) => c.kind === 'node:verifyToken')!;
    expect(JSON.stringify(call.params.system)).toContain('# My own brief');
    expect(fake.calls.some((c) => c.kind === 'brief')).toBe(false);
  });
});

describe('Validator', () => {
  const row = { id: 'u1', fromNodeId: 'n1', fromName: 'getCategoryTree', fromKind: 'function', filePath: 'src/routes/categories.ts', startLine: 9, endLine: 12, callLine: 10, callText: 'categoryRepository.findAll()', reason: 'unknown_receiver_type' };
  const candidates = [{ key: 'src/db/categoryRepository.ts#categoryRepository.findAll', nodeId: 'target', name: 'categoryRepository.findAll', filePath: 'src/db/categoryRepository.ts', line: 4, signature: null }];
  const base = { item: 1, decision: 'edge' as const, target: candidates[0].key, prefix: null, evidence_file: 'src/routes/categories.ts', evidence_line: 3, reason: '' };

  it('accepts an edge whose evidence is in the file', async () => {
    const ok = await validate(root, row, { ...base, evidence_text: "import { categoryRepository } from '../db/categoryRepository';" }, candidates, new Map());
    expect(ok).toEqual({ kind: 'edge', target: 'target' });
  });

  it('rejects made-up evidence, unknown targets and unsupported prefixes', async () => {
    expect(await validate(root, row, { ...base, evidence_text: 'import { somethingElse } from "x";' }, candidates, new Map())).toBeNull();
    expect(await validate(root, row, { ...base, target: 'src/x.ts#nope', evidence_text: "import { categoryRepository } from '../db/categoryRepository';" }, candidates, new Map())).toBeNull();
    const prefixRow = { ...row, reason: 'dynamic_route_prefix', fromNodeId: 'route1', filePath: 'src/app.ts' };
    const line = readFileSync(path.join(root, 'src/app.ts'), 'utf8').split('\n').findIndex((l) => l.includes('API_VERSION')) + 1;
    // The variable name isn't a value: only a quoted literal counts.
    const byName = { ...base, decision: 'prefix' as const, target: null, prefix: '/API_VERSION', evidence_file: 'src/app.ts', evidence_line: line, evidence_text: 'process.env.API_VERSION' };
    expect(await validate(root, prefixRow, byName, [], new Map([['route1', '/{?}/legacy/status']]))).toBeNull();
  });
});

describe('deriveFromRoutes', () => {
  it('gives a function its routes’ group, or Shared when several groups use it', () => {
    const reach = new Map([
      ['r1', new Set(['a', 'shared'])],
      ['r2', new Set(['b', 'shared'])],
      ['r3', new Set(['a'])],
    ]);
    const groups = new Map([['r1', 'G1'], ['r2', 'G2'], ['r3', 'G1']]);
    const out = deriveFromRoutes(groups, reach, ['a', 'b', 'shared', 'unreached'], 'SHARED');
    expect(Object.fromEntries(out)).toEqual({ a: 'G1', b: 'G2', shared: 'SHARED' });
  });
});

it('the test fixture has no brief before the passes run', () => {
  expect(existsSync(path.join(FIXTURES, 'express-app/.flowmap'))).toBe(false);
});
