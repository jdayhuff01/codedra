// Builds the parser map (build step 2, spec §4 "Full scan order" up to "build flows"):
// parse → resolve calls → detect routes → prune empty helpers → analyze graph → build flows.
// No VS Code APIs here, so tests and the CLI can run it directly.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { FrontendApp } from '../frontend/apps';
import { backendFilesOf, frontendFiles, linkFrontend, type FrontendMap } from '../frontend/linker';
import { addEntryPoints, findMessageSends, parseExtensionManifest, type ExtensionManifest } from '../messages/entryPoints';
import { analyzeGraph, type GraphAnalysis } from '../graph/analyzer';
import { buildFlows, type FlowStep } from '../graph/flows';
import { assignSeq, emptyGraph, fileNodeKey, type ParserGraph } from '../graph/model';
import { parseSource } from '../parser/symbolParser';
import type { Parsers } from '../parser/treeSitter';
import type { ParsedFile } from '../parser/types';
import { CallResolver, type DefinitionLookup } from '../resolve/callResolver';
import { ModuleResolver, parseTsPaths, type TsPathConfig } from '../resolve/modules';
import { ProjectIndex } from '../resolve/project';
import { addGodotEntryPoints } from '../resolve/godot';
import { RouteDetector } from '../resolve/routes';
import { emptySchema, type DbSchema } from '../schema/model';
import { addSchemaNodes, buildSchema } from '../schema/schema';

export type ParserStage = 'parsing' | 'resolving' | 'routes' | 'frontend' | 'analyzing';

export interface ParserMapOptions {
  root: string;
  /** Relative paths of the files to parse (the indexer's `pending` files). */
  files: readonly string[];
  parsers: Parsers;
  /** Supported frameworks detected in the workspace (decides which route rules run). */
  frameworks: readonly string[];
  definitionLookup?: DefinitionLookup;
  signal?: AbortSignal;
  onProgress?: (stage: ParserStage, done: number, total: number) => void;
  /** Content hash of each file (from the indexer). With `cache`, unchanged files aren't re-parsed. */
  hashes?: ReadonlyMap<string, string | null>;
  cache?: ParseCache;
  /** React / React Native apps in the workspace (spec §4e step 1). */
  frontendApps?: readonly FrontendApp[];
}

/** Parsed files by path, with the content hash they were parsed from. Kept for the life of the workspace. */
export type ParseCache = Map<string, { hash: string; file: ParsedFile }>;

export interface ParserMap {
  graph: ParserGraph;
  analysis: GraphAnalysis;
  flows: Map<string, FlowStep[]>;
  parsed: ParsedFile[];
  parseErrors: { path: string; error: string }[];
  resolvedByDefinitionProvider: number;
  /** Screens' and components' backend calls (spec §4e step 7). */
  frontend: FrontendMap;
  /** The database schema read from ORM models and `.prisma` files (Database Schema plan). */
  schema: DbSchema;
  /** Schema files read without tree-sitter (`.prisma`). Count as parsed. */
  schemaFiles: string[];
}

export class ScanCancelledError extends Error {
  constructor() {
    super('Cancelled');
  }
}

export async function buildParserMap(options: ParserMapOptions): Promise<ParserMap> {
  const { root, parsers, signal, onProgress } = options;
  const check = () => {
    if (signal?.aborted) throw new ScanCancelledError();
  };

  // Parse. Prisma schema files are read as text; everything else goes through tree-sitter.
  const parsed: ParsedFile[] = [];
  const parseErrors: ParserMap['parseErrors'] = [];
  const prismaFiles: { path: string; text: string }[] = [];
  for (const rel of options.files.filter(isPrismaFile)) {
    try {
      prismaFiles.push({ path: rel, text: await fs.readFile(path.join(root, rel), 'utf8') });
    } catch (err) {
      parseErrors.push({ path: rel, error: err instanceof Error ? err.message : String(err) });
    }
  }
  const files = options.files.filter((f) => !isPrismaFile(f));
  const { cache, hashes } = options;
  if (cache) {
    const wanted = new Set(files);
    for (const p of cache.keys()) if (!wanted.has(p)) cache.delete(p);
  }
  for (let i = 0; i < files.length; i++) {
    const rel = files[i];
    const hash = hashes?.get(rel) ?? null;
    const cached = cache?.get(rel);
    if (cached && hash && cached.hash === hash) {
      parsed.push(cached.file);
      continue;
    }
    try {
      const content = await fs.readFile(path.join(root, rel), 'utf8');
      const outcome = parseSource(parsers, rel, content);
      if (outcome.ok) {
        parsed.push(outcome.file);
        if (cache && hash) cache.set(rel, { hash, file: outcome.file });
      } else parseErrors.push({ path: rel, error: outcome.error });
    } catch (err) {
      parseErrors.push({ path: rel, error: err instanceof Error ? err.message : String(err) });
    }
    if (i % 20 === 19) {
      check();
      onProgress?.('parsing', i + 1, files.length);
      await yieldToEventLoop();
    }
  }
  onProgress?.('parsing', files.length, files.length);
  check();

  // Resolve calls.
  onProgress?.('resolving', 0, parsed.length);
  const apps = options.frontendApps ?? [];
  const tsConfigs = (await Promise.all(['', ...apps.map((a) => a.folder).filter(Boolean)].map((dir) => readTsPaths(root, dir))))
    .filter((c): c is TsPathConfig => c !== null);
  const modules = new ModuleResolver(new Set(parsed.map((f) => f.path)), tsConfigs);
  const index = new ProjectIndex(parsed, modules);
  const graph = emptyGraph();
  const resolver = new CallResolver(index);
  resolver.addFunctionNodes(graph);
  resolver.resolveAll(graph);
  let resolvedByDefinitionProvider = 0;
  if (options.definitionLookup && graph.unresolved.length) {
    resolvedByDefinitionProvider = await resolver.resolveWithDefinitions(graph, options.definitionLookup, 300, signal);
  }
  onProgress?.('resolving', parsed.length, parsed.length);
  check();

  // Database schema: tables, columns and relations from the ORM models. The per-model boxes the
  // resolver just made become table boxes.
  let schema = emptySchema();
  try {
    schema = buildSchema(index, prismaFiles);
    addSchemaNodes(graph, schema);
  } catch (err) {
    // A model Codedra can't read must never cost the rest of the map.
    parseErrors.push({ path: prismaFiles[0]?.path ?? '(schema)', error: `Schema: ${err instanceof Error ? err.message : String(err)}` });
  }

  // Routes, then the other entry points: message handlers and commands (Message Entry Points plan).
  onProgress?.('routes', 0, 1);
  new RouteDetector(index, options.frameworks).detect(graph);
  const sends = findMessageSends(index);
  const manifest = await readExtensionManifest(root);
  const panelFiles = new Set(apps.length ? frontendFiles(index, apps, backendFilesOf(graph)).map((f) => f.path) : []);
  const entryPoints = addEntryPoints(graph, index, sends, manifest, panelFiles);
  addGodotEntryPoints(graph, index);
  onProgress?.('routes', 1, 1);
  check();

  // Frontend screens and their calls to the backend.
  onProgress?.('frontend', 0, 1);
  const frontend = linkFrontend(graph, index, apps, { sends: sends.sends, routes: entryPoints.messages });
  onProgress?.('frontend', 1, 1);
  check();

  // Analyze.
  onProgress?.('analyzing', 0, 1);
  pruneIsolated(graph, parsed);
  assignSeq(graph);
  const analysis = analyzeGraph(graph);
  const flows = buildFlows(graph);
  onProgress?.('analyzing', 1, 1);

  return {
    graph,
    analysis,
    flows,
    parsed,
    parseErrors,
    resolvedByDefinitionProvider,
    frontend,
    schema,
    schemaFiles: prismaFiles.map((f) => f.path),
  };
}

const isPrismaFile = (p: string): boolean => p.toLowerCase().endsWith('.prisma');

/**
 * Drops `<module>` pseudo-functions, constructors and anonymous callbacks that call nothing in the
 * project, with the edges into them. Repeats, since removing a callback can leave its parent empty.
 */
export function pruneIsolated(graph: ParserGraph, parsed: readonly ParsedFile[]): void {
  const prunable = new Set<string>();
  for (const file of parsed) for (const fn of file.functions) if (fn.pruneIfIsolated) prunable.add(fileNodeKey(file.path, fn.key));
  let changed = true;
  while (changed) {
    changed = false;
    const hasOutgoing = new Set(graph.edges.map((e) => e.from));
    const hasUnresolved = new Set(graph.unresolved.map((u) => u.from));
    const hasIncomingRoute = new Set(graph.edges.filter((e) => e.kind !== 'call').map((e) => e.to));
    for (const key of prunable) {
      if (!graph.nodes.has(key) || hasOutgoing.has(key) || hasUnresolved.has(key) || hasIncomingRoute.has(key)) continue;
      graph.nodes.delete(key);
      changed = true;
    }
    if (changed) graph.edges = graph.edges.filter((e) => graph.nodes.has(e.from) && graph.nodes.has(e.to));
  }
}

/** The workspace's package.json, if it's a VS Code extension: its commands and their titles. */
async function readExtensionManifest(root: string): Promise<ExtensionManifest | null> {
  try {
    return parseExtensionManifest(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function readTsPaths(root: string, dir: string): Promise<TsPathConfig | null> {
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    try {
      const text = await fs.readFile(path.join(root, dir, name), 'utf8');
      const config = parseTsPaths(text, dir);
      if (config) return config;
    } catch {
      // not there
    }
  }
  return null;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
