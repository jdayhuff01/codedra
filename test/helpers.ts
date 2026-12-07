import * as path from 'node:path';
import { detectFrontendApps } from '../src/host/frontend/apps';
import { indexWorkspace } from '../src/host/indexer/fileIndexer';
import { Parsers } from '../src/host/parser/treeSitter';
import { buildParserMap } from '../src/host/scan/parserMap';
import type { ApplyMapResult, Store } from '../src/host/store/store';

let parsers: Promise<Parsers> | null = null;

/** Loads tree-sitter and the vendored grammars once per test run. */
export function loadParsers(): Promise<Parsers> {
  parsers ??= Parsers.load(path.join(__dirname, '..', 'grammars'));
  return parsers;
}

export const FIXTURES = path.join(__dirname, '..', 'fixtures');

/** Indexes, parses and writes a folder's map into a store, the way ScanService does. */
export async function scanInto(store: Store, projectId: string, root: string, frameworks: string[]): Promise<ApplyMapResult> {
  const index = await indexWorkspace({ root });
  const { removedIds } = store.syncFiles(projectId, index.files, { keepRemoved: true });
  const frontendApps = await detectFrontendApps(root, index.manifests);
  store.setFrontendApps(projectId, frontendApps);
  const map = await buildParserMap({
    root,
    files: index.files.filter((f) => f.status === 'pending').map((f) => f.path),
    parsers: await loadParsers(),
    frameworks,
    frontendApps,
  });
  const result = store.applyParserMap(projectId, {
    graph: map.graph,
    sccOf: map.analysis.sccOf,
    flows: map.flows,
    parsedPaths: [...map.parsed.map((f) => f.path), ...map.schemaFiles],
    parseErrors: map.parseErrors,
    frontend: map.frontend.calls,
    listens: map.frontend.listens,
    schema: map.schema,
  });
  store.deleteFiles(removedIds);
  return result;
}
