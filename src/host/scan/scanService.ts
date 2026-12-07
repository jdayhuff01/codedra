// Runs scans and the preflight check. Build step 2: index → parse → resolve calls → routes →
// match IDs → analyze graph → build flows. Later steps add the app brief and descriptions
// (spec §4 "Full scan order").
import { execFile } from 'node:child_process';
import type {
  EventMap,
  EventType,
  FolderStat,
  LanguageStat,
  PreflightResult,
  ScanInfo,
  ScanStage,
} from '../../shared/protocol';
import { PARSER_LANGUAGES } from '../../shared/languages';
import { IndexCancelledError, indexWorkspace, type IndexResult } from '../indexer/fileIndexer';
import { detectFrontendApps } from '../frontend/apps';
import { detectFrameworks } from '../indexer/frameworks';
import type { Parsers } from '../parser/treeSitter';
import type { DefinitionLookup } from '../resolve/callResolver';
import { now, type ProjectRow, type Store } from '../store/store';
import { LlmCancelledError } from '../llm/client';
import type { LlmStore } from '../store/llmStore';
import type { MapReader } from '../store/mapReader';
import { runLlmPasses, type LlmSetup } from './llmPasses';
import { buildParserMap, ScanCancelledError, type ParseCache } from './parserMap';

export type Emit = <T extends EventType>(type: T, payload: EventMap[T]) => void;

export interface ScanServiceOptions {
  store: Store;
  project: ProjectRow;
  emit: Emit;
  maxFileSizeBytes: () => number;
  /** Loads tree-sitter and the grammars (once). */
  loadParsers: () => Promise<Parsers>;
  /** VS Code's definition provider, for calls the parser couldn't resolve (spec §4b step 5). */
  definitionLookup?: () => DefinitionLookup;
  llmStore: LlmStore;
  reader: MapReader;
  /** The API transport and models, or null when no API key is set (the LLM stages are skipped). */
  llmSetup: () => Promise<LlmSetup | null>;
  /** Shared with the IncrementalUpdater, so the first edit after a scan re-parses only that file. */
  cache?: ParseCache;
}

const PROGRESS_INTERVAL_MS = 250; // About 4 updates per second (spec §3c).

export class ScanService {
  private running: { scanId: string; controller: AbortController } | null = null;

  constructor(private readonly options: ScanServiceOptions) {}

  get activeScanId(): string | null {
    return this.running?.scanId ?? null;
  }

  async preflight(exclude: readonly string[]): Promise<PreflightResult> {
    const { project } = this.options;
    const index = await indexWorkspace({
      root: project.rootPath,
      exclude,
      maxFileSizeBytes: this.options.maxFileSizeBytes(),
    });
    const frameworks = await detectFrameworks(project.rootPath, index.manifests);
    return summarise(index, frameworks);
  }

  /** Starts a full scan in the background and returns its ID. Progress arrives as events. */
  start(exclude: readonly string[]): string {
    if (this.running) throw new Error('A scan is already running.');
    const { store, project } = this.options;
    store.failInterruptedScans(project.id);
    const scan = store.createScan(project.id, 'full', null);
    const controller = new AbortController();
    this.running = { scanId: scan.id, controller };
    void this.run(scan.id, exclude, controller.signal).finally(() => {
      this.running = null;
    });
    return scan.id;
  }

  cancel(scanId: string): void {
    if (this.running?.scanId === scanId) this.running.controller.abort();
  }

  private async run(scanId: string, exclude: readonly string[], signal: AbortSignal): Promise<void> {
    const { store, project, emit } = this.options;
    let stage: ScanStage = 'indexing';
    try {
      const gitCommit = await readGitHead(project.rootPath);
      if (gitCommit) store.setScanGitCommit(scanId, gitCommit);

      let lastEmit = 0;
      const index = await indexWorkspace({
        root: project.rootPath,
        exclude,
        maxFileSizeBytes: this.options.maxFileSizeBytes(),
        signal,
        onProgress: (found) => {
          const t = Date.now();
          if (t - lastEmit < PROGRESS_INTERVAL_MS) return;
          lastEmit = t;
          emit('scan.progress', { scanId, stage: 'indexing', done: found, total: 0, tokens: 0, costUsd: 0 });
        },
      });
      if (signal.aborted) throw new IndexCancelledError();

      const frameworks = await detectFrameworks(project.rootPath, index.manifests);
      const frontendApps = await detectFrontendApps(project.rootPath, index.manifests);
      store.setFrontendApps(project.id, frontendApps);
      // Removed files are deleted after matching, so functions in moved files keep their IDs.
      const { removedIds } = store.syncFiles(project.id, index.files, { keepRemoved: true });
      const languages = [...new Set(index.files.filter((f) => f.status === 'pending').map((f) => f.language))].sort();
      store.updateProjectDetection(project.id, languages, [...frameworks.supported, ...frameworks.unsupported]);

      const toParse = index.files.filter((f) => f.status === 'pending').map((f) => f.path);
      store.updateScan(scanId, { filesTotal: index.files.length, filesSkipped: index.files.length - toParse.length });
      emit('scan.progress', { scanId, stage: 'indexing', done: index.files.length, total: index.files.length, tokens: 0, costUsd: 0 });

      // Parser map.
      stage = 'parsing';
      store.updateScan(scanId, { stage });
      emit('scan.progress', { scanId, stage, done: 0, total: toParse.length, tokens: 0, costUsd: 0 });
      lastEmit = 0;
      const map = await buildParserMap({
        root: project.rootPath,
        files: toParse,
        hashes: new Map(index.files.map((f) => [f.path, f.contentHash])),
        cache: this.options.cache,
        parsers: await this.options.loadParsers(),
        frameworks: frameworks.supported,
        frontendApps,
        definitionLookup: this.options.definitionLookup?.(),
        signal,
        onProgress: (s, done, total) => {
          const t = Date.now();
          if (s !== stage) {
            stage = s;
            store.updateScan(scanId, { stage });
          } else if (t - lastEmit < PROGRESS_INTERVAL_MS && done < total) return;
          lastEmit = t;
          emit('scan.progress', { scanId, stage: s, done, total, tokens: 0, costUsd: 0 });
        },
      });
      if (signal.aborted) throw new ScanCancelledError();

      const result = store.applyParserMap(project.id, {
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
      store.updateScan(scanId, {
        filesParsed: map.parsed.length,
        nodesTotal: result.nodesTotal,
        edgesTotal: result.edgesTotal,
        callsUnresolved: result.unresolved,
      });
      // The parser map is saved: the map works from here on, whatever happens in the LLM stages.
      emit('map.updated', { changedNodeIds: [], removedNodeIds: [] });

      // LLM passes, if an API key is set.
      const setup = await this.options.llmSetup();
      if (setup) {
        const usage = () => this.options.llmStore.scanUsage(scanId);
        let lastLlmEmit = 0;
        await runLlmPasses({
          store,
          llmStore: this.options.llmStore,
          reader: this.options.reader,
          project,
          scanId,
          setup,
          signal,
          // Like Update: everything out of date, brief edits included; up-to-date descriptions cost nothing.
          scope: 'everything',
          onStage: (s) => {
            stage = s;
            store.updateScan(scanId, { stage });
            const u = usage();
            emit('scan.progress', { scanId, stage: s, done: 0, total: 0, tokens: u.tokens, costUsd: u.costUsd });
          },
          onProgress: (s, done, total) => {
            const t = Date.now();
            if (t - lastLlmEmit < PROGRESS_INTERVAL_MS && done < total) return;
            lastLlmEmit = t;
            const u = usage();
            emit('scan.progress', { scanId, stage: s, done, total, tokens: u.tokens, costUsd: u.costUsd });
          },
        });
        store.updateScan(scanId, { edgesTotal: store.countEdges(project.id), nodesTotal: store.countNodes(project.id) });
      }

      store.updateScan(scanId, { status: 'complete', stage: null, finishedAt: now() });
      emit('scan.completed', store.getScan(scanId) as ScanInfo);
    } catch (err) {
      const cancelled =
        err instanceof IndexCancelledError || err instanceof ScanCancelledError || err instanceof LlmCancelledError || signal.aborted;
      const message = cancelled ? 'Cancelled' : err instanceof Error ? err.message : String(err);
      store.updateScan(scanId, {
        status: cancelled ? 'cancelled' : 'failed',
        error: message,
        finishedAt: now(),
      });
      emit('scan.failed', { scanId, stage, error: message });
    }
  }
}

export function summarise(index: IndexResult, frameworks: PreflightResult['frameworks']): PreflightResult {
  const byLanguage = new Map<string, LanguageStat>();
  const byFolder = new Map<string, FolderStat>();
  let lines = 0;
  let supportedFiles = 0;

  for (const file of index.files) {
    lines += file.lineCount;
    if (file.status === 'pending') supportedFiles++;
    const lang = byLanguage.get(file.language) ?? {
      language: file.language,
      files: 0,
      lines: 0,
      supported: PARSER_LANGUAGES.has(file.language),
    };
    lang.files++;
    lang.lines += file.lineCount;
    byLanguage.set(file.language, lang);

    const slash = file.path.indexOf('/');
    if (slash > 0) {
      const name = file.path.slice(0, slash);
      const folder = byFolder.get(name) ?? { name, files: 0 };
      folder.files++;
      byFolder.set(name, folder);
    }
  }

  return {
    files: index.files.length,
    lines,
    languages: [...byLanguage.values()].sort((a, b) => b.lines - a.lines),
    frameworks,
    supportedFiles,
    skippedFiles: index.files.length - supportedFiles,
    topLevelFolders: [...byFolder.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}

function readGitHead(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['rev-parse', 'HEAD'], { cwd, timeout: 5000, windowsHide: true }, (err, stdout) => {
      resolve(err ? null : stdout.trim() || null);
    });
  });
}
