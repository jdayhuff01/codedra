// Calls through objects: an interface's property types, and a parameter resolved from what its
// callers pass. Each case is a small project written to a temp folder and mapped by the parser.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { indexWorkspace } from '../src/host/indexer/fileIndexer';
import { buildParserMap, type ParserMap } from '../src/host/scan/parserMap';
import { loadParsers } from './helpers';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function mapOf(files: Record<string, string>): Promise<ParserMap> {
  const root = mkdtempSync(path.join(tmpdir(), 'flowmap-objects-'));
  dirs.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
  const index = await indexWorkspace({ root });
  return buildParserMap({ root, files: index.files.filter((f) => f.status === 'pending').map((f) => f.path), parsers: await loadParsers(), frameworks: [] });
}

/** `caller -> callee` for every call arrow, by node name. */
const calls = (map: ParserMap) =>
  map.graph.edges.filter((e) => e.kind === 'call').map((e) => `${map.graph.nodes.get(e.from)?.name} -> ${map.graph.nodes.get(e.to)?.name}`);

describe('through an interface', () => {
  let map: ParserMap;
  beforeAll(async () => {
    map = await mapOf({
      'src/services.ts': `
        import type { Scanner } from './scanner';
        export interface Services { scanner: Scanner; name: string }
        export interface More extends Services { extra: number }
      `,
      'src/scanner.ts': `
        export class Scanner {
          start() { return 1; }
        }
      `,
      'src/app.ts': `
        import type { More, Services } from './services';
        let current: Services | null = null;
        function services(): Services | null { return current; }
        function more(): More { return current as More; }
        export function run() {
          const s = services();
          s!.scanner.start();
        }
        export function viaBase() {
          more().scanner.start();
        }
      `,
    });
  });

  it('follows a function’s declared return type to an interface, and the property’s type to the class', () => {
    expect(calls(map)).toContain('run -> Scanner.start');
  });

  it('looks up properties an interface inherits with extends', () => {
    expect(calls(map)).toContain('viaBase -> Scanner.start');
  });
});

describe('a parameter, from what its callers pass', () => {
  it('an interface-typed parameter takes the object its only caller passes', async () => {
    const map = await mapOf({
      'src/router.ts': `
        export interface Ui { refresh(): void }
        export function makeRouter(ui: Ui) {
          return { update: () => ui.refresh() };
        }
      `,
      'src/main.ts': `
        import { makeRouter } from './router';
        export function activate() {
          const ui = { refresh: () => reload() };
          makeRouter(ui);
        }
        function reload() { return 1; }
      `,
    });
    // The inline `update` callback calls nothing else of its own, so its call shows on makeRouter.
    expect(calls(map)).toContain('makeRouter -> activate.ui.refresh');
  });

  it('an untyped parameter does too, and a constructor parameter is taken from `new`', async () => {
    const map = await mapOf({
      'src/a.js': `
        export class Repo { save() { return 1; } }
        export class Service {
          constructor(repo) { this.repo = repo; }
          create() { return this.repo.save(); }
        }
        export function helper(repo) { return repo.save(); }
        export function main() {
          const repo = new Repo();
          new Service(repo).create();
          helper(repo);
        }
      `,
    });
    expect(calls(map)).toEqual(expect.arrayContaining(['helper -> Repo.save', 'Service.create -> Repo.save']));
  });

  it('stays unresolved when callers pass different things', async () => {
    const map = await mapOf({
      'src/a.ts': `
        export interface Notifier { send(): void }
        export function notify(n: Notifier) { n.send(); }
        export function main() {
          notify({ send: () => email() });
          const sms = { send: () => text() };
          notify(sms);
        }
        function email() { return 1; }
        function text() { return 2; }
      `,
    });
    expect(calls(map).filter((c) => c.startsWith('notify ->'))).toEqual([]);
  });

  it('never overrides a declared type, and never carries a library value across a call', async () => {
    const map = await mapOf({
      'package.json': JSON.stringify({ dependencies: { stripe: '1.0.0' } }),
      'src/a.ts': `
        import Stripe from 'stripe';
        const stripe = new Stripe('key');
        export async function pay() {
          const charge = await stripe.charges.create({});
          label(charge.id);
          tidy(charge.id);
        }
        // Declared as text: stays text, even though the caller's value came from Stripe.
        function label(id: string) { return id.toUpperCase(); }
        // Untyped: library values aren't passed along either.
        function tidy(id) { return id.trim(); }
      `,
    });
    const external = map.graph.edges.filter((e) => e.to.startsWith('ext:')).map((e) => map.graph.nodes.get(e.from)?.name);
    expect(external).toContain('pay');
    expect(external).not.toContain('label');
    expect(external).not.toContain('tidy');
  });
});
