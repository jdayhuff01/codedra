// DigestBuilder (spec §4): what the parser already knows, as text for the brief agent to start from.
// No LLM.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { LlmStore } from '../store/llmStore';
import type { MapReader } from '../store/mapReader';
import type { Store } from '../store/store';

export interface Digest {
  /** Project, frameworks, folders, dependencies, counts, databases and services. */
  summary: string;
  /** Every route with its handler and chain. */
  routeTable: string;
}

export async function buildDigest(store: Store, llmStore: LlmStore, reader: MapReader, projectId: string, root: string): Promise<Digest> {
  const project = store.findProject(root);
  const overview = store.getOverview(projectId);
  const files = llmStore.files(projectId);
  const graph = reader.graph(projectId, null);
  const t = overview.totals;

  const folders = new Map<string, number>();
  for (const f of files) {
    const parts = f.path.split('/');
    const key = parts.length > 2 ? `${parts[0]}/${parts[1]}/` : parts.length === 2 ? `${parts[0]}/` : '(root)';
    folders.set(key, (folders.get(key) ?? 0) + 1);
  }
  const languages = new Map<string, number>();
  for (const f of files) languages.set(f.language, (languages.get(f.language) ?? 0) + 1);

  const services = graph.nodes.filter((n) => n.kind === 'db' || n.kind === 'external').map((n) => `${n.kind === 'db' ? 'database' : 'service'}: ${n.name}`);
  const busiest = [...countBy(graph.nodes.filter((n) => n.filePath && n.kind !== 'route'), (n) => n.filePath!)]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([file, n]) => `${file} (${n} functions)`);

  const summary = [
    `Project: ${project?.name ?? path.basename(root)}`,
    `Frameworks: ${project?.detectedFrameworks.join(', ') || 'none detected'}`,
    `Languages: ${[...languages].map(([l, n]) => `${l} (${n} files)`).join(', ')}`,
    `Map: ${t.routes} routes, ${t.functions + t.middleware + t.dependencies} functions, ${t.edges} calls, ${t.unresolved} calls not resolved, ${t.cycles} cycles`,
    '',
    'Folders (files per folder):',
    ...[...folders].sort(([a], [b]) => a.localeCompare(b)).slice(0, 60).map(([f, n]) => `  ${f} ${n}`),
    '',
    'Files with the most functions:',
    ...busiest.map((b) => `  ${b}`),
    '',
    'Databases and external services found in the code:',
    ...(services.length ? services.map((s) => `  ${s}`) : ['  (none found)']),
    '',
    'Dependencies:',
    ...(await dependencyLines(root, files.map((f) => f.path))),
  ].join('\n');

  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const routeLines: string[] = [];
  for (const r of overview.routes) {
    const chain = graph.edges
      .filter((e) => e.from === r.id)
      .sort((a, b) => a.seq - b.seq)
      .map((e) => `${e.kind === 'handler' ? '' : `${e.kind}:`}${byId.get(e.to)?.name ?? '?'}`);
    routeLines.push(`${r.method} ${r.path}${r.resolved ? '' : ' (part of the path unknown)'}  [${r.filePath ?? '?'}]  ${chain.join(' → ')}`);
  }
  let routeTable = routeLines.length ? routeLines.join('\n') : 'No routes were found (the framework may not be supported yet).';
  // Frontend screens (spec §4e step 9): what the user can open, and what each asks the backend for.
  if (overview.screens.length) {
    const screenLines = overview.screens.map((s) => {
      const calls = reader.node(s.id)?.frontend?.calls ?? [];
      const targets = [...new Set(calls.map((c) => c.routeName ?? c.externalName ?? `${c.method ?? ''} ${c.path ?? '?'} (no route)`))];
      return `${s.name}  [${s.filePath ?? '?'}]  calls: ${targets.join(', ') || 'nothing'}`;
    });
    routeTable += `\n\nFrontend screens:\n${screenLines.join('\n')}`;
  }
  return { summary, routeTable };
}

/** Dependency names from package.json and Python requirement files. */
async function dependencyLines(root: string, files: string[]): Promise<string[]> {
  const manifests = files.filter((f) => /(^|\/)(package\.json|requirements[\w.-]*\.txt|pyproject\.toml)$/.test(f)).slice(0, 6);
  const lines: string[] = [];
  for (const m of manifests) {
    try {
      const text = await fs.readFile(path.join(root, m), 'utf8');
      let deps: string[] = [];
      if (m.endsWith('package.json')) {
        const pkg = JSON.parse(text) as { dependencies?: Record<string, string> };
        deps = Object.keys(pkg.dependencies ?? {});
      } else {
        deps = text
          .split(/\r?\n/)
          .map((l) => /^\s*"?([A-Za-z0-9_.-]+)/.exec(l)?.[1] ?? '')
          .filter((d) => d && !d.startsWith('#') && !/^(name|version|description|requires|dependencies|build|tool|project)$/.test(d));
      }
      lines.push(`  ${m}: ${deps.slice(0, 40).join(', ') || '(none)'}`);
    } catch {
      // unreadable manifest: skip
    }
  }
  return lines.length ? lines : ['  (no manifests found)'];
}

function countBy<T>(items: T[], key: (t: T) => string): Map<string, number> {
  const out = new Map<string, number>();
  for (const item of items) out.set(key(item), (out.get(key(item)) ?? 0) + 1);
  return out;
}
