// Step 6: the context package handed to a coding agent, and how it's saved.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentPrompt, buildHandoff, saveHandoff, slug } from '../src/host/handoff';
import { MapReader } from '../src/host/store/mapReader';
import { Store, type ProjectRow } from '../src/host/store/store';
import { FIXTURES, scanInto } from './helpers';

let dir: string;
let root: string;
let store: Store;
let project: ProjectRow;
let reader: MapReader;
const id = (name: string) => reader.graph(project.id, null).nodes.find((n) => n.name === name)!.id;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'codedra-handoff-'));
  root = path.join(dir, 'app');
  cpSync(path.join(FIXTURES, 'express-app'), root, { recursive: true });
  store = new Store(path.join(dir, 'codedra.db'));
  project = store.getOrCreateProject(root, 'express-app');
  await scanInto(store, project.id, root, ['express']);
  reader = new MapReader(store.sql);
  // A described function and a brief, as after the LLM passes.
  store.sql.run("UPDATE nodes SET description = 'Charges the card through Stripe.', description_status = 'done' WHERE name = 'PaymentService.charge'");
  store.sql.run(
    `UPDATE nodes SET description = 'Creates an order: totals it, charges the card, saves it, then queues the confirmation email.',
       description_status = 'done', inputs_desc_json = '[{"name":"items","meaning":"what the customer is buying"}]' WHERE name = 'OrderService.createOrder'`,
  );
  mkdirSync(path.join(root, '.codedra'));
  writeFileSync(path.join(root, '.codedra/.gitignore'), 'cache/\n');
  writeFileSync(
    path.join(root, '.codedra/app-brief.md'),
    '# App brief: shop\n\n<!-- Written by Codedra -->\n\n## What it is\nA shop backend.\n\n## Domain terms\n- **charge**: a card payment\n\n## Open questions\n- Who knows\n',
  );
});

afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the context package', () => {
  it('for a box: the request, its code, the code it calls, its callers, its flows and the brief', async () => {
    const pkg = await buildHandoff(reader, root, id('OrderService.createOrder'), 'Refund the card if saving the order fails');
    const md = pkg.markdown;
    expect(pkg.targetType).toBe('node');
    expect(md).toMatch(/^# Change request: Refund the card if saving the order fails/);
    expect(md).toContain('**OrderService.createOrder** (method) in `src/services/orderService.ts:19-26`');
    expect(md).toContain('Creates an order: totals it, charges the card');
    expect(md).toContain('- `items` (OrderItem[]): what the customer is buying');
    // Its own code, and the code of what it calls directly (databases and services listed, not code).
    expect(md).toContain('```ts\n  async createOrder(userId: string');
    expect(md).toContain('### PaymentService.charge: `src/services/paymentService.ts:7-14`\nCharges the card through Stripe.');
    expect(md).toContain('### OrderRepository.save:');
    expect(md).toContain('### OrderService.calculateTotals:');
    expect(md).toMatch(/- \*\*bull\*\* \(external service\): `emailQueue\.add/);
    // Who calls it, and the flow it's part of with this box marked.
    expect(md).toMatch(/## Called by\n\n- \*\*POST \/ handler\*\* `src\/routes\/orders\.ts:11`/);
    expect(md).toContain('### POST /api/orders');
    expect(md).toContain('**OrderService.createOrder** `src/services/orderService.ts:19` ← **this one**');
    expect(md).toContain('runs later, not awaited');
    // Only the useful brief sections.
    expect(md).toContain('**What it is**\nA shop backend.');
    expect(md).toContain('**Domain terms**');
    expect(md).not.toContain('Open questions');
    expect(md).not.toContain('Written by Codedra -->');
  });

  it('for a route: its whole flow and its handler’s code', async () => {
    const pkg = await buildHandoff(reader, root, id('POST /api/orders'), 'Return 422 when the basket is empty');
    const md = pkg.markdown;
    expect(pkg).toMatchObject({ targetType: 'flow', title: 'POST /api/orders' });
    expect(md).toContain('The route **POST /api/orders**, registered in `src/routes/orders.ts:10`.');
    expect(md).toMatch(/1\. \*\*requestLogger\*\* \[middleware\]/);
    expect(md).toMatch(/\n  \d+\. \*\*verifyToken\*\*/);
    expect(md).toContain('[database]');
    expect(md).toContain('### POST / handler: `src/routes/orders.ts:10-13`');
    expect(md).not.toContain('## Called by');
  });

  it('refuses a box that no longer exists', async () => {
    await expect(buildHandoff(reader, root, 'gone', 'x')).rejects.toThrow('no longer on the map');
  });
});

describe('saving a hand-off', () => {
  it('writes the package, keeps hand-offs out of git, and records it', async () => {
    const target = id('PaymentService.charge');
    const pkg = await buildHandoff(reader, root, target, 'Support refunds in euros!');
    const file = await saveHandoff(store.sql, project.id, root, target, 'Support refunds in euros!', pkg, 'claude_code');
    expect(file).toMatch(/^\.codedra\/handoffs\/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-support-refunds-in-euros\.md$/);
    expect(readFileSync(path.join(root, file), 'utf8')).toBe(pkg.markdown);
    expect(readFileSync(path.join(root, '.codedra/.gitignore'), 'utf8')).toBe('cache/\nhandoffs/\n');
    const row = store.sql.get('SELECT target_type, target_id, prompt, file_path, destination FROM handoffs') as Record<string, unknown>;
    expect(row).toEqual({ target_type: 'node', target_id: target, prompt: 'Support refunds in euros!', file_path: file, destination: 'claude_code' });
  });

  it('makes slugs and prompts that are safe to put in any shell', () => {
    expect(slug('Refund the card if saving fails! (urgent)')).toBe('refund-the-card-if-saving-fails-urgent');
    expect(slug('$(rm -rf /); `x` "y"')).toBe('rm-rf-x-y');
    expect(slug('???')).toBe('change');
    const prompt = agentPrompt('.codedra/handoffs/2026-12-01T10-00-00-fix.md');
    expect(prompt).toContain('.codedra/handoffs/2026-12-01T10-00-00-fix.md');
    expect(prompt).not.toMatch(/["'`$\\]/);
  });
});
