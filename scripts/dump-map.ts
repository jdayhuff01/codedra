// Prints the parser map of a folder, for checking it by hand (build step 2).
// Usage: npm run map -- <folder> [--flows] [--json out.json]
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { detectFrontendApps } from '../src/host/frontend/apps';
import type { FrontendMap } from '../src/host/frontend/linker';
import type { GraphNode } from '../src/host/graph/model';
import { indexWorkspace } from '../src/host/indexer/fileIndexer';
import { detectFrameworks } from '../src/host/indexer/frameworks';
import { Parsers } from '../src/host/parser/treeSitter';
import { buildParserMap, type ParserMap } from '../src/host/scan/parserMap';

async function main() {
  const args = process.argv.slice(2);
  const root = path.resolve(args.find((a) => !a.startsWith('--')) ?? '.');
  const showFlows = args.includes('--flows');
  const jsonOut = args.includes('--json') ? args[args.indexOf('--json') + 1] : null;

  const started = Date.now();
  const index = await indexWorkspace({ root });
  const frameworks = await detectFrameworks(root, index.manifests);
  const parsers = await Parsers.load(path.join(__dirname, '..', 'grammars'));
  const files = index.files.filter((f) => f.status === 'pending').map((f) => f.path);
  const frontendApps = await detectFrontendApps(root, index.manifests);
  const map = await buildParserMap({ root, files, parsers, frameworks: frameworks.supported, frontendApps });
  const { graph, analysis, flows } = map;
  const ms = Date.now() - started;

  const nodes = [...graph.nodes.values()];
  const count = (kind: string) => nodes.filter((n) => n.kind === kind).length;
  const short = (key: string) => (key.includes('#') ? key.slice(key.indexOf('#') + 1) : key);
  const fileOf = (key: string) => (key.includes('#') ? key.slice(0, key.indexOf('#')) : '');

  console.log(`\n${root}`);
  console.log(`frameworks: ${frameworks.supported.join(', ') || 'none'}${frameworks.unsupported.length ? ` (not supported: ${frameworks.unsupported.join(', ')})` : ''}`);
  console.log(`files parsed: ${map.parsed.length}, errors: ${map.parseErrors.length}, ${ms} ms`);
  console.log(
    `nodes: ${nodes.length} (routes ${count('route')}, middleware ${count('middleware')}, dependencies ${count('dependency')}, ` +
      `functions ${count('function') + count('method')}, db ${count('db')}, external ${count('external')})`,
  );
  console.log(`edges: ${graph.edges.length}, unresolved calls: ${graph.unresolved.length}, cycles: ${analysis.components.size}`);
  for (const e of map.parseErrors) console.log(`  parse error: ${e.path}: ${e.error}`);

  console.log('\nROUTES');
  const routes = nodes.filter((n) => n.kind === 'route').sort((a, b) => (a.routePath ?? '').localeCompare(b.routePath ?? '') || (a.httpMethod ?? '').localeCompare(b.httpMethod ?? ''));
  for (const r of routes) {
    const chain = graph.edges.filter((e) => e.from === r.symbolKey).sort((a, b) => a.seq - b.seq);
    const steps = flows.get(r.symbolKey)?.length ?? 0;
    console.log(`  ${(r.httpMethod ?? '').padEnd(6)} ${r.routePath}${r.routePathResolved ? '' : '  (prefix not resolved)'}  [${steps} steps]`);
    console.log(`         ${chain.map((e) => `${e.kind === 'handler' ? '' : `${e.kind}:`}${short(e.to)}`).join(' → ')}`);
  }

  if (showFlows) {
    console.log('\nFLOWS');
    for (const r of routes) {
      console.log(`  ${r.name}`);
      for (const s of flows.get(r.symbolKey) ?? []) {
        const e = s.edge;
        const flags = [e.isBackEdge ? 'back edge' : '', e.fireAndForget ? 'fire and forget' : ''].filter(Boolean).join(', ');
        console.log(`    ${'  '.repeat(s.depth)}${short(e.to)}${flags ? `  (${flags})` : ''}`);
      }
    }
  }

  if (map.frontend.apps.length) printFrontend(map, nodes, routes);

  printSchema(map);

  const schemaKeys = new Set([...map.schema.tables.map((t) => t.key), ...map.schema.databases.map((d) => d.key)]);
  const services = nodes.filter((n) => (n.kind === 'db' || n.kind === 'external') && !schemaKeys.has(n.symbolKey)).map((n) => n.symbolKey).sort();
  console.log(`\nOTHER DATABASE CLIENTS AND SERVICES\n  ${services.join('\n  ') || '(none)'}`);

  if (analysis.components.size) {
    console.log('\nCYCLES');
    for (const members of analysis.components.values()) console.log(`  ${members.map(short).join(' ↔ ')}  (${fileOf(members[0])})`);
  }

  const unreachable = nodes.filter((n) => (n.kind === 'function' || n.kind === 'method') && !graph.edges.some((e) => e.to === n.symbolKey && e.kind !== 'navigates'));
  console.log(`\nNOT CALLED FROM ANYWHERE IN THE MAP: ${unreachable.length} functions`);

  if (graph.unresolved.length) {
    console.log('\nUNRESOLVED');
    for (const u of graph.unresolved) console.log(`  ${u.reason.padEnd(22)} ${short(u.from)}:${u.callLine}  ${u.callText}`);
  }

  if (jsonOut) {
    writeFileSync(jsonOut, JSON.stringify({ nodes, edges: graph.edges, unresolved: graph.unresolved.map(({ site: _s, ...u }) => u) }, null, 2));
    console.log(`\nwrote ${jsonOut}`);
  }
  parsers.dispose();
}

/** Databases and tables read from the models, with columns, relations, and who reads and writes each. */
function printSchema(map: ParserMap) {
  const { schema, graph } = map;
  if (!schema.databases.length) {
    console.log('\nSCHEMA\n  (no models found)');
    return;
  }
  const short = (key: string) => (key.includes('#') ? key.slice(key.indexOf('#') + 1) : key);
  for (const db of schema.databases) {
    const tables = schema.tables.filter((t) => t.database === db.key);
    console.log(`\nSCHEMA ${graph.nodes.get(db.key)?.name ?? db.key}  [${db.key}, ${db.orm}, ${tables.length} tables]  ${db.files.join(', ')}`);
    for (const t of tables) {
      const uses = graph.edges.filter((e) => e.to === t.key);
      const access = uses.length ? uses.map((e) => `${short(e.from)} ${e.access ?? '?'}`).join(', ') : 'UNUSED';
      console.log(`  ${t.model} → ${t.tableName}  (${t.file}:${t.startLine})  used by: ${access}`);
      for (const c of t.columns) {
        const marks = [
          c.primaryKey ? 'pk' : '',
          c.foreignKey ? `fk ${c.foreignKey.table}${c.foreignKey.column ? `.${c.foreignKey.column}` : ''}${c.foreignKey.onDelete ? ` ${c.foreignKey.onDelete}` : ''}` : '',
          c.nullable && !c.primaryKey ? 'optional' : '',
          c.unique ? 'unique' : '',
          c.default ? `default ${c.default}` : '',
          c.from ? `from ${c.from}` : '',
        ].filter(Boolean);
        console.log(`      ${c.name.padEnd(20)} ${(c.type ?? '').padEnd(14)} ${marks.join(', ')}`);
      }
      for (const r of t.relations) {
        console.log(`      ~ ${r.name} → ${r.cardinality ?? '?'} ${r.target}${r.targetKey ? '' : ' (NOT FOUND)'}${r.custom ? ' (linked in code, no FK)' : ''}${r.through ? ` through ${r.through}` : ''}`);
      }
      for (const c of t.constraints) console.log(`      # ${c}`);
    }
  }
}

/** Screens, their backend calls with triggers, and the three findings (spec §4e). */
function printFrontend(map: ParserMap, nodes: GraphNode[], routes: GraphNode[]) {
  const { graph, frontend } = map;
  const name = (key: string) => graph.nodes.get(key)?.name ?? key;
  const short = (key: string) => (key.includes('#') ? key.slice(key.indexOf('#') + 1) : key);
  console.log(`\nFRONTEND APPS\n${frontend.apps.map((a) => `  ${a.folder || '(root)'}: ${a.platform}, navigation: ${a.navigation ?? 'none'}`).join('\n')}`);

  const describeCall = (c: FrontendMap['calls'][number]) => {
    const target = c.route ? name(c.route) : c.external ? name(c.external) : c.match === 'none' ? `NO MATCHING ROUTE ${c.method} ${c.pattern}` : `UNRESOLVED ${c.method} ${c.pathWritten}`;
    const via = c.via.length ? `  via ${c.via.map((v) => (v.startsWith('app:') ? 'App-wide' : short(v))).join(' → ')}` : '';
    return `${target}${via}`;
  };
  const byBox = new Map<string, FrontendMap['calls']>();
  for (const c of frontend.calls) byBox.set(c.from, [...(byBox.get(c.from) ?? []), c]);
  const printBox = (key: string, indent: string) => {
    const calls = byBox.get(key) ?? [];
    const byTrigger = new Map<string, FrontendMap['calls']>();
    for (const c of calls) byTrigger.set(c.trigger.key, [...(byTrigger.get(c.trigger.key) ?? []), c]);
    for (const list of byTrigger.values()) {
      const t = list[0].trigger;
      console.log(`${indent}${t.kind === 'open' ? 'on open' : `"${t.label}"`}${t.kind === 'action' ? `  [${t.key}]` : ''}`);
      for (const c of list) console.log(`${indent}  → ${describeCall(c)}`);
    }
  };
  const rendersOf = (key: string) => graph.edges.filter((e) => e.from === key && e.kind === 'renders').map((e) => e.to);
  const opens = (key: string) => [...new Set(graph.edges.filter((e) => e.from === key && e.kind === 'navigates').map((e) => name(e.to)))];

  for (const app of nodes.filter((n) => n.kind === 'app')) {
    console.log(`\n${app.name.toUpperCase()}  (${app.signature})`);
    printBox(app.symbolKey, '  ');
    const shows = rendersOf(app.symbolKey);
    if (shows.length) console.log(`  shows: ${shows.map(name).join(', ')}`);
  }
  const screens = nodes.filter((n) => n.kind === 'screen').sort((a, b) => a.name.localeCompare(b.name));
  console.log(`\nSCREENS (${screens.length})`);
  for (const s of screens) {
    console.log(`  ${s.name}  ${s.screenSource === 'suggested' ? '(suggested) ' : ''}[${(s.screenNames ?? []).join(', ')}]  ${s.filePath}`);
    printBox(s.symbolKey, '    ');
    const shows = rendersOf(s.symbolKey);
    if (shows.length) console.log(`    shows: ${shows.map(name).join(', ')}`);
    const o = opens(s.symbolKey);
    if (o.length) console.log(`    opens: ${o.join(', ')}`);
  }
  const components = nodes.filter((n) => n.kind === 'component').sort((a, b) => a.name.localeCompare(b.name));
  console.log(`\nCOMPONENTS (${components.length})`);
  for (const c of components) {
    const usedBy = graph.edges.filter((e) => e.to === c.symbolKey && e.kind === 'renders').map((e) => name(e.from));
    console.log(`  ${c.name}${c.frontendReachable ? '' : '  (UNUSED)'}  used by: ${usedBy.join(', ') || 'nothing'}`);
    printBox(c.symbolKey, '    ');
  }

  console.log('\nFINDINGS');
  const none = frontend.calls.filter((c) => c.match === 'none');
  console.log(`  calls with no matching route: ${none.length}`);
  for (const c of none) console.log(`    ${name(c.from)}: ${c.method} ${c.pattern}  (${c.evidenceFile}:${c.evidenceLine})`);
  const called = new Set(frontend.calls.map((c) => c.route).filter(Boolean));
  const notCalled = routes.filter((r) => !called.has(r.symbolKey) && r.httpMethod !== 'CMD');
  console.log(`  routes not called by the app: ${notCalled.length}`);
  for (const r of notCalled) console.log(`    ${r.name}`);
  const unusedNodes = nodes.filter((n) => (n.kind === 'component' || n.kind === 'ui_helper') && !n.frontendReachable);
  const unusedFiles = [...new Set(nodes.filter((n) => n.frontendApp !== undefined && n.filePath).map((n) => n.filePath!))]
    .filter((f) => nodes.filter((n) => n.filePath === f).every((n) => !n.frontendReachable));
  console.log(`  unused frontend code: ${unusedNodes.length} boxes; files with nothing reachable: ${unusedFiles.length}`);
  for (const f of unusedFiles) console.log(`    ${f}`);
  console.log(`  navigation calls dropped (target unknown): ${frontend.droppedNavigations}`);
}

void main();
