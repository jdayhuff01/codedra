// Prints the parser map of a folder, for checking it by hand (build step 2).
// Usage: npm run map -- <folder> [--flows] [--json out.json]
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { indexWorkspace } from '../src/host/indexer/fileIndexer';
import { detectFrameworks } from '../src/host/indexer/frameworks';
import { Parsers } from '../src/host/parser/treeSitter';
import { buildParserMap } from '../src/host/scan/parserMap';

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
  const map = await buildParserMap({ root, files, parsers, frameworks: frameworks.supported });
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

  const services = nodes.filter((n) => n.kind === 'db' || n.kind === 'external').map((n) => n.symbolKey).sort();
  console.log(`\nDATABASE AND SERVICES\n  ${services.join('\n  ') || '(none)'}`);

  if (analysis.components.size) {
    console.log('\nCYCLES');
    for (const members of analysis.components.values()) console.log(`  ${members.map(short).join(' ↔ ')}  (${fileOf(members[0])})`);
  }

  const unreachable = nodes.filter((n) => (n.kind === 'function' || n.kind === 'method') && !graph.edges.some((e) => e.to === n.symbolKey));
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

void main();
