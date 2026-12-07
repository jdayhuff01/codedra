// Re-scanning keeps node and edge IDs stable (spec §1a): unchanged code, renames, moves and edits.
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { indexWorkspace } from '../src/host/indexer/fileIndexer';
import { buildParserMap } from '../src/host/scan/parserMap';
import { Store, type ApplyMapResult } from '../src/host/store/store';
import { FIXTURES, loadParsers } from './helpers';

let dir: string;
let store: Store;
let projectId: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'flowmap-rescan-'));
  cpSync(path.join(FIXTURES, 'express-app'), path.join(dir, 'app'), { recursive: true });
  store = new Store(path.join(dir, 'flowmap.db'));
  projectId = store.getOrCreateProject(path.join(dir, 'app'), 'app').id;
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function scan(): Promise<ApplyMapResult> {
  const root = path.join(dir, 'app');
  const index = await indexWorkspace({ root });
  const { removedIds } = store.syncFiles(projectId, index.files, { keepRemoved: true });
  const map = await buildParserMap({
    root,
    files: index.files.filter((f) => f.status === 'pending').map((f) => f.path),
    parsers: await loadParsers(),
    frameworks: ['express'],
  });
  const result = store.applyParserMap(projectId, {
    graph: map.graph,
    sccOf: map.analysis.sccOf,
    flows: map.flows,
    parsedPaths: [...map.parsed.map((f) => f.path), ...map.schemaFiles],
    parseErrors: map.parseErrors,
  });
  store.deleteFiles(removedIds);
  return result;
}

function ids(): Map<string, string> {
  const db = (store as unknown as { db: { all(sql: string, p: unknown[]): { id: string; symbol_key: string }[] } }).db;
  return new Map(db.all('SELECT id, symbol_key FROM nodes WHERE project_id = ?', [projectId]).map((r) => [r.symbol_key, r.id]));
}

function run(sql: string, params: unknown[]) {
  (store as unknown as { db: { run(sql: string, p: unknown[]): void } }).db.run(sql, params);
}

function get<T>(sql: string, params: unknown[]): T {
  return (store as unknown as { db: { get(sql: string, p: unknown[]): T } }).db.get(sql, params);
}

function edit(file: string, from: string | RegExp, to: string) {
  const p = path.join(dir, 'app', file);
  writeFileSync(p, readFileSync(p, 'utf8').replace(from, to));
}

describe('re-scanning', () => {
  it('writes the map and its flows', async () => {
    const result = await scan();
    expect(result.nodesAdded).toBe(result.nodesTotal);
    const overview = store.getOverview(projectId);
    expect(overview.totals.routes).toBe(8);
    expect(overview.totals.cycles).toBe(2);
    expect(overview.totals.unresolved).toBe(1);
    expect(overview.routes.find((r) => r.path === '/api/orders' && r.method === 'POST')?.stepCount).toBe(12);
  });

  it('changes nothing when the code is unchanged', async () => {
    await scan();
    const before = ids();
    const edgesBefore = get<{ n: number }>('SELECT COUNT(*) AS n FROM edges', []).n;
    const result = await scan();
    expect(result).toMatchObject({ nodesAdded: 0, nodesRemoved: 0, nodesChanged: 0 });
    expect(ids()).toEqual(before);
    expect(get<{ n: number }>('SELECT COUNT(*) AS n FROM edges', []).n).toBe(edgesBefore);
  });

  it('keeps the ID of a renamed method and a moved file, and marks edited descriptions stale', async () => {
    await scan();
    const before = ids();
    run("UPDATE nodes SET description = 'Charges the card', description_status = 'done' WHERE symbol_key = ?", [
      'src/services/paymentService.ts#PaymentService.charge',
    ]);

    // Rename: calculateTotals → computeTotals (definition and call).
    edit('src/services/orderService.ts', /calculateTotals/g, 'computeTotals');
    // Move: lib/mailer.ts → lib/email/mailer.ts, updating the import.
    mkdirSync(path.join(dir, 'app/src/lib/email'));
    renameSync(path.join(dir, 'app/src/lib/mailer.ts'), path.join(dir, 'app/src/lib/email/mailer.ts'));
    edit('src/jobs/emailQueue.ts', "'../lib/mailer'", "'../lib/email/mailer'");
    // Edit: change what charge() does.
    edit('src/services/paymentService.ts', "currency: 'usd'", "currency: 'eur'");

    const result = await scan();
    const after = ids();
    expect(after.get('src/services/orderService.ts#OrderService.computeTotals')).toBe(before.get('src/services/orderService.ts#OrderService.calculateTotals'));
    expect(after.get('src/lib/email/mailer.ts#sendEmail')).toBe(before.get('src/lib/mailer.ts#sendEmail'));
    expect(after.has('src/lib/mailer.ts#sendEmail')).toBe(false);
    expect(result.nodesRemoved).toBe(0);
    expect(result.descriptionsStale).toBe(1);
    expect(
      get<{ description_status: string; stale_reason: string; description: string }>(
        'SELECT description_status, stale_reason, description FROM nodes WHERE symbol_key = ?',
        ['src/services/paymentService.ts#PaymentService.charge'],
      ),
    ).toEqual({ description_status: 'stale', stale_reason: 'code_changed', description: 'Charges the card' });
  });

  it('deletes removed functions with their edges', async () => {
    await scan();
    edit('src/routes/categories.ts', "categoriesRouter.get('/tree', getCategoryTree);", '');
    edit('src/routes/categories.ts', /async function getCategoryTree[\s\S]*$/, '');
    await scan();
    const after = ids();
    expect(after.has('src/routes/categories.ts#getCategoryTree')).toBe(false);
    expect(after.has('route:GET /api/categories/tree')).toBe(false);
    expect(get<{ n: number }>('SELECT COUNT(*) AS n FROM flows WHERE route_node_id NOT IN (SELECT id FROM nodes)', []).n).toBe(0);
  });
});
