// Step 5 (spec §5): incremental updates and the impact review, with a fake model.
// Checks the "Typical cost" table: formatting → 0 calls; internal change → 1 review; visible change →
// 1 review + rewrites of what it flags; no cascade.
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { BetaMessage, MessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Transport } from '../src/host/llm/client';
import { impactSet } from '../src/host/llm/impactReview';
import { IncrementalUpdater } from '../src/host/scan/incremental';
import { runLlmPasses } from '../src/host/scan/llmPasses';
import { LlmStore } from '../src/host/store/llmStore';
import { MapReader } from '../src/host/store/mapReader';
import { Store, type ProjectRow } from '../src/host/store/store';
import { FIXTURES, loadParsers, scanInto } from './helpers';

type ReviewAnswer = { changed: 'keep' | 'rewrite'; flagNeighbors?: string[]; flagFlows?: boolean };

/** A fake model: describes anything, and answers impact reviews the way the test says. */
function fakeClaude() {
  const calls: { kind: string; text: string }[] = [];
  let review: ReviewAnswer = { changed: 'keep' };
  const json = (v: unknown) =>
    ({
      id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', stop_reason: 'end_turn', stop_details: null,
      content: [{ type: 'text', text: JSON.stringify(v) }],
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }) as unknown as BetaMessage;
  const textOf = (p: MessageCreateParamsNonStreaming) => (typeof p.messages[0].content === 'string' ? p.messages[0].content : '');
  const transport: Transport = async (params) => {
    const system = Array.isArray(params.system) ? params.system[0].text : '';
    const text = textOf(params);
    if (system.startsWith('You keep FlowMap')) {
      calls.push({ kind: 'review', text });
      const changedIds = [...text.matchAll(/^## (C\d+):/gm)].map((m) => m[1]);
      const neighbors = [...text.matchAll(/^(N\d+): (\S+)/gm)].map((m) => ({ id: m[1], name: m[2] }));
      const flows = [...text.matchAll(/^(F\d+): /gm)].map((m) => m[1]);
      return json({
        changed: changedIds.map((id) =>
          review.changed === 'keep'
            ? { id, verdict: 'keep', description: '', inputs: [], outputs: [], calls: [] }
            : { id, verdict: 'rewrite', description: 'Charges the card in euros.', inputs: [], outputs: [], calls: [] },
        ),
        neighbors: neighbors.map((n) => ({ id: n.id, verdict: review.flagNeighbors?.includes(n.name) ? 'rewrite' : 'keep', reason: 'test' })),
        flows: flows.map((id) => ({ id, verdict: review.flagFlows ? 'rewrite' : 'keep', reason: 'test' })),
      });
    }
    if (system.startsWith('You write the descriptions')) {
      const names = [...text.matchAll(/^Function: (.+) \(\w+\)$/gm)].map((m) => m[1]);
      calls.push({ kind: `describe:${names.join('+')}`, text });
      const d = (n: string) => ({ description: `${n} v2`, inputs: [], outputs: [], calls: [] });
      return text.includes('call each other') ? json({ members: names.map((n, i) => ({ member: i + 1, ...d(n) })) }) : json(d(names[0]));
    }
    if (system.startsWith('You write the flow summaries')) {
      calls.push({ kind: 'flow', text });
      return json({ summary: 'A flow summary.' });
    }
    if (system.startsWith('You sort the routes')) {
      calls.push({ kind: 'group_routes', text });
      const n = text.split('\n').filter((l) => /^\d+\. /.test(l)).length;
      return json({ groups: [{ ref: 'N1', name: 'Everything', description: 'All routes.', routes: Array.from({ length: n }, (_, i) => i + 1) }] });
    }
    if (system.startsWith('You place functions')) {
      calls.push({ kind: 'group_leftovers', text });
      return json({ new_groups: [], assignments: [] });
    }
    if (system.startsWith('You are helping FlowMap complete')) {
      calls.push({ kind: 'gap_fill', text });
      return json({ results: [] });
    }
    throw new Error(`unexpected: ${system.slice(0, 40)}`);
  };
  return {
    transport,
    calls,
    answerReview: (a: ReviewAnswer) => {
      review = a;
    },
    reset: () => calls.splice(0),
  };
}

let dir: string;
let root: string;
let store: Store;
let project: ProjectRow;
let fake: ReturnType<typeof fakeClaude>;
let updater: IncrementalUpdater;
let approvalLimit: number | null;
let confirmations: number[];
let approve: boolean;

const llmStore = () => new LlmStore(store.sql);
const node = (name: string) => new MapReader(store.sql).graph(project.id, null).nodes.find((n) => n.name === name)!;
const edit = (file: string, from: string | RegExp, to: string) => {
  const p = path.join(root, file);
  writeFileSync(p, readFileSync(p, 'utf8').replace(from, to));
};

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'flowmap-inc-'));
  root = path.join(dir, 'app');
  cpSync(path.join(FIXTURES, 'express-app'), root, { recursive: true });
  store = new Store(path.join(dir, 'flowmap.db'));
  project = store.getOrCreateProject(root, 'express-app');
  fake = fakeClaude();
  approvalLimit = null;
  confirmations = [];
  approve = true;
  // A full scan first: parser map, brief, descriptions, groups.
  await scanInto(store, project.id, root, ['express']);
  writeFileSync(path.join(root, 'README.md'), '# Shop');
  const scan = store.createScan(project.id, 'full', null);
  const brief = { purpose: 'A shop.', users: [], features: [], domain_terms: [], architecture: '', data: '', external_services: [], conventions: [], open_questions: [] };
  const transport: Transport = async (params, opts) => {
    const system = Array.isArray(params.system) ? params.system[0].text : '';
    if (system.startsWith('You are writing the app brief')) {
      return { id: 'b', type: 'message', role: 'assistant', model: 'x', stop_reason: 'tool_use', stop_details: null, content: [{ type: 'tool_use', id: 't', name: 'submit_app_brief', input: brief }], usage: { input_tokens: 1, output_tokens: 1 } } as unknown as BetaMessage;
    }
    return fake.transport(params, opts);
  };
  await runLlmPasses({
    store, llmStore: llmStore(), reader: new MapReader(store.sql), project, scanId: scan.id,
    setup: { transport, models: { brief: 'claude-sonnet-5-5', describe: 'claude-haiku-5-5' } },
    onStage: () => undefined, onProgress: () => undefined,
  });
  fake.reset();
  updater = new IncrementalUpdater({
    store,
    llmStore: llmStore(),
    reader: new MapReader(store.sql),
    project,
    cache: new Map(),
    emit: () => undefined,
    loadParsers,
    maxFileSizeBytes: () => 512 * 1024,
    excludes: () => [],
    llmSetup: async () => ({ transport: fake.transport, models: { brief: 'claude-sonnet-5-5', describe: 'claude-haiku-5-5' } }),
    approvalLimit: () => approvalLimit,
    confirm: async (count) => {
      confirmations.push(count);
      return approve;
    },
    fullScanRunning: () => false,
    debounceMs: 0,
  });
});

afterEach(() => {
  updater.dispose();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('saving a file (parser only)', () => {
  it('does nothing when no file changed', async () => {
    expect(await updater.update()).toBeNull();
    expect(fake.calls).toEqual([]);
  });

  it('updates the structure and marks changed functions stale, without any LLM call', async () => {
    edit('src/services/paymentService.ts', "currency: 'usd'", "currency: 'eur'");
    const result = await updater.update();
    expect(result).toMatchObject({ filesChanged: 1, nodesChanged: 1, llm: null });
    expect(fake.calls).toEqual([]);
    expect(node('PaymentService.charge').descriptionStatus).toBe('stale');
    expect(new MapReader(store.sql).staleCount(project.id)).toBe(1);
  });

  it('removes deleted functions and keeps moved ones', async () => {
    const id = node('sendEmail').id;
    renameSync(path.join(root, 'src/lib/mailer.ts'), path.join(root, 'src/lib/mail.ts'));
    edit('src/jobs/emailQueue.ts', "'../lib/mailer'", "'../lib/mail'");
    edit('src/routes/categories.ts', "categoriesRouter.get('/tree', getCategoryTree);", '');
    const result = await updater.update();
    expect(node('sendEmail').id).toBe(id);
    expect(node('GET /api/categories/tree')).toBeUndefined();
    expect(result?.nodesRemoved).toBeGreaterThan(0);
    expect(fake.calls).toEqual([]);
  });
});

describe('the Update button (spec §5 typical cost)', () => {
  /** Save (parser), check it cost nothing, then click Update. */
  const saveThenUpdate = async () => {
    const saved = await updater.update();
    expect(fake.calls).toEqual([]);
    await updater.updateDescriptions();
    return saved;
  };

  it('makes no calls when everything is up to date', async () => {
    await updater.updateDescriptions();
    expect(fake.calls).toEqual([]);
  });

  it('makes no calls for a formatting or comment change', async () => {
    edit('src/services/paymentService.ts', 'async charge(amountCents: number, paymentMethodId: string) {', 'async charge(amountCents: number, paymentMethodId: string) {\n    // Takes the payment.\n');
    const saved = await saveThenUpdate();
    expect(saved).toMatchObject({ filesChanged: 1, nodesChanged: 0, nodesAdded: 0 });
    expect(fake.calls).toEqual([]);
    expect(node('PaymentService.charge').descriptionStatus).toBe('done');
  });

  it('makes one review call for an internal change, and keeps the description', async () => {
    const before = node('PaymentService.charge').description;
    edit('src/services/paymentService.ts', "currency: 'usd'", "currency: 'eur'");
    await saveThenUpdate();
    expect(fake.calls.map((c) => c.kind)).toEqual(['review']);
    // The review saw the changed code, its callers up to the route, and the route's flow; no code for neighbours.
    const review = fake.calls[0].text;
    expect(review).toContain("currency: 'eur'");
    expect(review).toMatch(/N\d+: OrderService\.createOrder/);
    expect(review).toContain('POST /api/orders');
    expect(review).not.toContain('const charge = await this.payments.charge');
    expect(node('PaymentService.charge')).toMatchObject({ description: before, descriptionStatus: 'done' });
    // Nothing left to do: clicking Update again is free.
    fake.reset();
    await updater.updateDescriptions();
    expect(fake.calls).toEqual([]);
  });

  it('batches several saves into one review', async () => {
    edit('src/services/paymentService.ts', "currency: 'usd'", "currency: 'eur'");
    await updater.update();
    edit('src/services/paymentService.ts', '{ payment_intent: chargeId }', '{ payment_intent: chargeId, reason: "requested_by_customer" }');
    await updater.update();
    expect(fake.calls).toEqual([]);
    await updater.updateDescriptions();
    expect(fake.calls.map((c) => c.kind)).toEqual(['review']);
    expect(fake.calls[0].text).toMatch(/## C1: PaymentService\.(charge|refund)/);
    expect(fake.calls[0].text).toMatch(/## C2: PaymentService\.(charge|refund)/);
  });

  it('rewrites a visible change in the review, then only what it flags, with no second review', async () => {
    fake.answerReview({ changed: 'rewrite', flagNeighbors: ['OrderService.createOrder'], flagFlows: true });
    edit('src/services/paymentService.ts', "currency: 'usd'", "currency: 'eur'");
    await saveThenUpdate();
    const kinds = fake.calls.map((c) => c.kind);
    expect(kinds.filter((k) => k === 'review')).toHaveLength(1);
    expect(kinds).toContain('flow');
    expect(node('PaymentService.charge').description).toBe('Charges the card in euros.');
    expect(node('OrderService.createOrder')).toMatchObject({ description: 'OrderService.createOrder v2', descriptionStatus: 'done' });
    // Only the flagged neighbour was rewritten (the changed function was rewritten inside the review).
    expect(kinds.filter((k) => k.startsWith('describe:'))).toEqual(['describe:OrderService.createOrder']);
  });

  it('describes a new function, and reviews the caller that now uses it', async () => {
    edit('src/services/paymentService.ts', 'async refund(chargeId: string) {', 'async refund(chargeId: string) {\n    audit(chargeId);');
    writeFileSync(
      path.join(root, 'src/services/paymentService.ts'),
      `${readFileSync(path.join(root, 'src/services/paymentService.ts'), 'utf8')}\nfunction audit(id: string) {\n  console.log('refund', id);\n}\n`,
    );
    const saved = await saveThenUpdate();
    expect(saved).toMatchObject({ nodesAdded: 1, nodesChanged: 1 });
    const kinds = fake.calls.map((c) => c.kind);
    expect(kinds.indexOf('describe:audit')).toBeLessThan(kinds.indexOf('review'));
    // The review sees what the new callee does.
    expect(fake.calls.find((c) => c.kind === 'review')!.text).toContain('audit: audit v2');
  });

  it('catches up on unsaved structure changes before describing', async () => {
    // Edited on disk but the save-triggered update hasn't run yet: Update parses it first.
    edit('src/services/paymentService.ts', "currency: 'usd'", "currency: 'eur'");
    const result = await updater.updateDescriptions();
    expect(result).toMatchObject({ filesChanged: 1, nodesChanged: 1 });
    expect(fake.calls.map((c) => c.kind)).toEqual(['review']);
  });

  it('asks before going over the function limit, and does nothing if declined', async () => {
    approvalLimit = 1;
    approve = false;
    edit('src/services/paymentService.ts', "currency: 'usd'", "currency: 'eur'");
    edit('src/services/paymentService.ts', '{ payment_intent: chargeId }', '{ payment_intent: chargeId, reason: "requested_by_customer" }');
    await saveThenUpdate();
    expect(confirmations).toEqual([2]);
    expect(fake.calls).toEqual([]);
    expect(node('PaymentService.charge').descriptionStatus).toBe('stale');
  });

  it('marks everything stale when the brief is edited, and rewrites it on Update', async () => {
    writeFileSync(path.join(root, '.flowmap/app-brief.md'), '# A different brief');
    const marked = await updater.briefChanged();
    expect(marked).toBeGreaterThan(10);
    expect(fake.calls).toEqual([]);
    edit('src/lib/mailer.ts', 'Sending', 'Sending email');
    await saveThenUpdate();
    // The function whose code changed is reviewed; everything stale from the brief edit is rewritten.
    const kinds = fake.calls.map((c) => c.kind);
    expect(kinds.filter((k) => k === 'review')).toHaveLength(1);
    expect(fake.calls.find((c) => c.kind === 'review')!.text).toContain('## C1: sendEmail');
    expect(kinds.filter((k) => k.startsWith('describe')).length).toBeGreaterThan(10);
    expect(new MapReader(store.sql).graph(project.id, null).nodes.filter((n) => n.descriptionStatus !== 'done')).toEqual([]);
  });
});

describe('impactSet', () => {
  const e = (from: string, to: string, isBackEdge = false) => ({ id: `${from}>${to}`, from, to, kind: 'call', seq: 1, callLine: 1, callText: '', isBackEdge, fireAndForget: false });
  it('goes all the way up, one level down, and across the cycle', () => {
    const edges = [e('route', 'handler'), e('handler', 'service'), e('service', 'changed'), e('changed', 'repo'), e('repo', 'db'), e('changed', 'peer'), e('peer', 'changed', true)];
    const set = impactSet(['changed'], edges, new Map([['changed', 's1'], ['peer', 's1']]), (id) => id === 'route');
    expect(Object.fromEntries(set.neighbors)).toEqual({ service: 1, handler: 2, repo: 1, peer: 1 });
    expect([...set.routes]).toEqual(['route']);
  });
});
