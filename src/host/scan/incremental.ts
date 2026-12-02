// IncrementalUpdater (spec §5): keeps the map current while the user (or an agent) edits code.
// On save: file changes are batched (~1.5 s after the last one), only changed files are re-parsed (the
// rest come from the parse cache), NodeMatcher keeps IDs stable, and the map updates straight away.
// No LLM: changed functions are marked stale. When the user clicks Update, the LLM passes run on
// what's out of date only: new functions are described, changed ones go through the impact review,
// and only what the review flags is rewritten.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { EventMap, EventType, ScanStage } from '../../shared/protocol';
import { indexWorkspace } from '../indexer/fileIndexer';
import { detectFrontendApps } from '../frontend/apps';
import { detectFrameworks } from '../indexer/frameworks';
import { BRIEF_PATH } from '../llm/briefAgent';
import { LlmCancelledError } from '../llm/client';
import type { Parsers } from '../parser/treeSitter';
import type { DefinitionLookup } from '../resolve/callResolver';
import type { LlmStore } from '../store/llmStore';
import type { MapReader } from '../store/mapReader';
import { now, type ProjectRow, type Store } from '../store/store';
import { runLlmPasses, type LlmPassResult, type LlmSetup } from './llmPasses';
import { buildParserMap, type ParseCache } from './parserMap';

export const DEBOUNCE_MS = 1500;

export interface UpdaterOptions {
  store: Store;
  llmStore: LlmStore;
  reader: MapReader;
  project: ProjectRow;
  cache: ParseCache;
  emit: <T extends EventType>(type: T, payload: EventMap[T]) => void;
  loadParsers: () => Promise<Parsers>;
  maxFileSizeBytes: () => number;
  /** The excludes the last full scan used. */
  excludes: () => string[];
  llmSetup: () => Promise<LlmSetup | null>;
  approvalLimit: () => number | null;
  confirm: (count: number) => Promise<boolean>;
  /** A full scan is running: it will pick up the changes itself. */
  fullScanRunning: () => boolean;
  definitionLookup?: () => DefinitionLookup;
  onState?: (state: 'updating' | 'idle') => void;
  /** An update started by a file change failed. */
  onError?: (err: unknown) => void;
  /** Progress of the LLM stages of an Update. */
  onProgress?: (stage: ScanStage, done: number, total: number) => void;
  debounceMs?: number;
}

export interface UpdateResult {
  filesChanged: number;
  nodesAdded: number;
  nodesChanged: number;
  nodesRemoved: number;
  llm: LlmPassResult | null;
}

export class IncrementalUpdater {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<UpdateResult | null> | null = null;
  private again = false;
  private controller: AbortController | null = null;
  private disposed = false;

  constructor(private readonly o: UpdaterOptions) {}

  /** A source file was saved, created or deleted. Updates the structure ~1.5 s after the last change. */
  notify(): void {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.update().catch((err) => this.o.onError?.(err));
    }, this.o.debounceMs ?? DEBOUNCE_MS);
  }

  /**
   * Parser only: re-parses changed files and updates the map. Never calls the LLM: changed functions
   * are just marked stale until the user clicks Update. Returns null when no file changed.
   */
  async update(): Promise<UpdateResult | null> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    return this.start({ llm: false });
  }

  /**
   * The Update button (and Refresh Descriptions): brings the map up to date with the code first, then
   * runs the LLM on what's out of date only (new, changed and stale functions, flows, ungrouped routes).
   */
  async updateDescriptions(): Promise<UpdateResult | null> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    // Let a structure update in progress finish, then run (it includes any changes since).
    if (this.running) await this.running.catch(() => null);
    return this.start({ llm: true });
  }

  get busy(): boolean {
    return this.running !== null;
  }

  private start(options: { llm: boolean }): Promise<UpdateResult | null> {
    if (this.o.fullScanRunning() || this.o.store.countNodes(this.o.project.id) === 0) return Promise.resolve(null);
    this.running = this.run(options).finally(() => {
      this.running = null;
      if (this.again && !this.disposed) {
        this.again = false;
        this.notify();
      }
    });
    return this.running;
  }

  /**
   * The app brief file changed. If it differs from the brief the descriptions were written with, they
   * are all marked stale (spec §5) but nothing is rewritten until the user clicks Update.
   */
  async briefChanged(): Promise<number> {
    if (this.running || this.o.fullScanRunning()) return 0;
    const { llmStore, project } = this.o;
    let text: string;
    try {
      text = await fs.readFile(path.join(project.rootPath, BRIEF_PATH), 'utf8');
    } catch {
      return 0;
    }
    const hash = createHash('sha256').update(text).digest('hex');
    const previous = llmStore.briefHash(project.id);
    if (!previous || previous === hash) return 0;
    const count = llmStore.markAllStaleForBrief(project.id);
    llmStore.setBriefHash(project.id, hash);
    this.o.emit('map.updated', { changedNodeIds: [], removedNodeIds: [] });
    return count;
  }

  cancel(): void {
    this.controller?.abort();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.cancel();
  }

  private async run(options: { llm: boolean }): Promise<UpdateResult | null> {
    const { store, llmStore, project, emit } = this.o;
    const index = await indexWorkspace({ root: project.rootPath, exclude: this.o.excludes(), maxFileSizeBytes: this.o.maxFileSizeBytes() });
    const known = store.fileHashes(project.id);
    const present = new Set(index.files.map((f) => f.path));
    const changedFiles =
      index.files.filter((f) => known.get(f.path) !== f.contentHash).length + [...known.keys()].filter((p) => !present.has(p)).length;
    if (changedFiles === 0 && !options.llm) return null;

    this.o.onState?.('updating');
    const controller = new AbortController();
    this.controller = controller;
    const scan = store.createScan(project.id, 'incremental', null);
    const result: UpdateResult = { filesChanged: changedFiles, nodesAdded: 0, nodesChanged: 0, nodesRemoved: 0, llm: null };
    try {
      if (changedFiles > 0) {
        const { removedIds } = store.syncFiles(project.id, index.files, { keepRemoved: true });
        const frameworks = await detectFrameworks(project.rootPath, index.manifests);
        const frontendApps = await detectFrontendApps(project.rootPath, index.manifests);
        store.setFrontendApps(project.id, frontendApps);
        const pending = index.files.filter((f) => f.status === 'pending');
        const map = await buildParserMap({
          root: project.rootPath,
          files: pending.map((f) => f.path),
          hashes: new Map(pending.map((f) => [f.path, f.contentHash])),
          cache: this.o.cache,
          parsers: await this.o.loadParsers(),
          frameworks: frameworks.supported,
          frontendApps,
          definitionLookup: this.o.definitionLookup?.(),
          signal: controller.signal,
        });
        const applied = store.applyParserMap(project.id, {
          graph: map.graph,
          sccOf: map.analysis.sccOf,
          flows: map.flows,
          parsedPaths: map.parsed.map((f) => f.path),
          parseErrors: map.parseErrors,
          frontend: map.frontend.calls,
        });
        store.deleteFiles(removedIds);
        result.nodesAdded = applied.nodesAdded;
        result.nodesChanged = applied.nodesChanged;
        result.nodesRemoved = applied.nodesRemoved;
        store.updateScan(scan.id, {
          filesTotal: index.files.length,
          filesParsed: map.parsed.length,
          nodesTotal: applied.nodesTotal,
          edgesTotal: store.countEdges(project.id),
          callsUnresolved: applied.unresolved,
        });
        // The structure is current; changed functions are marked stale until the user clicks Update.
        emit('map.updated', { changedNodeIds: [...applied.addedIds, ...applied.changedIds], removedNodeIds: applied.removedIds });
      }

      const setup = options.llm ? await this.o.llmSetup() : null;
      if (setup) {
        // Only what's out of date: everything already described and unchanged costs nothing.
        result.llm = await runLlmPasses({
          store,
          llmStore,
          reader: this.o.reader,
          project,
          scanId: scan.id,
          setup,
          signal: controller.signal,
          scope: 'everything',
          approvalLimit: this.o.approvalLimit(),
          confirm: this.o.confirm,
          onStage: (stage) => store.updateScan(scan.id, { stage }),
          onProgress: (stage, done, total) => this.o.onProgress?.(stage, done, total),
        });
        emit('map.updated', { changedNodeIds: [], removedNodeIds: [] });
      }
      store.updateScan(scan.id, { status: 'complete', stage: null, finishedAt: now() });
      return result;
    } catch (err) {
      const cancelled = err instanceof LlmCancelledError || controller.signal.aborted;
      store.updateScan(scan.id, {
        status: cancelled ? 'cancelled' : 'failed',
        error: cancelled ? 'Cancelled' : err instanceof Error ? err.message : String(err),
        finishedAt: now(),
      });
      if (!cancelled) throw err;
      return result;
    } finally {
      this.controller = null;
      this.o.onState?.('idle');
    }
  }
}
