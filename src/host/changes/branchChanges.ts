// What differs between the user's files and their branch on the remote (usually GitHub), whoever wrote it:
// the changed files, and what they do to the code map. Uncommitted and unpushed work both count.
//
// The map side parses two copies with the Phase 1 parser: the files as they are, and the baseline commit,
// written out once into the extension's storage. No LLM, and the user's branch and index are never touched.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ChangedFileInfo, ChangeOverlay, EventMap, EventType, MapDiff } from '../../shared/protocol';
import { CODEDRA_IGNORE_PATH } from '../indexer/fileIndexer';
import type { Parsers } from '../parser/treeSitter';
import type { ParseCache, ParserMap } from '../scan/parserMap';
import type { Store } from '../store/store';
import { runGit } from './git';
import { buildMapDiff, parseTree, summarizeDiff } from './mapDiff';
import { findBaseline, NoCommitsError, NotARepositoryError, openRepository, type Repository } from './repository';

const DEBOUNCE_MS = 500;
const EMPTY_DIFF: MapDiff = { added: [], changed: [], removed: [], arrowsAdded: [], arrowsRemoved: [], impact: [] };

export interface BranchChangesOptions {
  store: Store;
  projectId: string;
  /** The open folder. */
  root: string;
  /** Where the baseline copy is kept: the extension's storage for this workspace. */
  storageDir: string;
  emit: <T extends EventType>(type: T, payload: EventMap[T]) => void;
  parser: {
    load(): Promise<Parsers>;
    exclude?(): string[];
    maxFileSizeBytes?(): number;
  };
}

export class BranchChanges {
  private current: ChangeOverlay | null = null;
  /** The parse of the user's files the current overlay was made from. */
  private map: ParserMap | null = null;
  private focusSeq = 0;
  private queue: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private base: { key: string; map: ParserMap } | null = null;
  private readonly headCache: ParseCache = new Map();
  private readonly baseCache: ParseCache = new Map();

  constructor(private readonly o: BranchChangesOptions) {}

  /** Null when nothing differs, or the folder isn't a git repository. */
  overlay(): ChangeOverlay | null {
    return this.current;
  }

  headMap(): ParserMap | null {
    return this.map;
  }

  /** Something may have changed: refreshes shortly after the last call. */
  notify(): void {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh();
    }, DEBOUNCE_MS);
  }

  /** Works the changes out again and tells the views. Calls run one after another. */
  refresh(): Promise<void> {
    this.queue = this.queue.then(async () => {
      if (this.disposed) return;
      try {
        const next = await this.compute();
        if (this.disposed) return;
        this.current = next;
        this.o.emit('change.overlay', next);
      } catch (err) {
        console.warn('Codedra: could not compare your files with the branch on GitHub', err);
      }
    });
    return this.queue;
  }

  /** The user asked to see the changes on the map. */
  show(): void {
    if (!this.current) throw new Error('There are no changes to show.');
    this.current = { ...this.current, focusSeq: ++this.focusSeq };
    this.o.emit('change.overlay', this.current);
  }

  /** A changed file before and after: its text on the remote branch, and where the user's copy is. */
  async file(filePath: string): Promise<{ base: string; before: string; after: string | null }> {
    const file = this.current?.files.find((f) => f.path === filePath);
    if (!file) throw new Error(`${filePath} has no changes.`);
    const { label, commit } = await findBaseline(this.o.root);
    const before = file.status === 'added' ? '' : (await runGit(['show', `${commit}:./${file.path}`], { cwd: this.o.root })).stdout.toString('utf8');
    return { base: label, before, after: file.status === 'deleted' ? null : path.join(this.o.root, file.path) };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    await this.queue;
  }

  private async compute(): Promise<ChangeOverlay | null> {
    let repo: Repository;
    try {
      repo = await openRepository(this.o.root);
    } catch (err) {
      if (err instanceof NotARepositoryError || err instanceof NoCommitsError) return null;
      throw err;
    }
    const baseline = await findBaseline(this.o.root);
    const files = await this.changedFiles(baseline.commit);
    if (files.length === 0) {
      this.map = null;
      return null;
    }

    let diff = EMPTY_DIFF;
    const { store, projectId, parser } = this.o;
    if (!this.disposed && store.countNodes(projectId) > 0) {
      const base = await this.baseMap(repo, baseline.commit);
      this.map = await this.parse(this.o.root, this.headCache, await parser.load());
      if (this.disposed) return null;
      diff = buildMapDiff({ store, projectId, base, head: this.map, changed: new Set(files.map((f) => f.path)) });
    }
    return {
      base: baseline.label,
      files,
      linesAdded: files.reduce((n, f) => n + f.added, 0),
      linesRemoved: files.reduce((n, f) => n + f.removed, 0),
      mapSummary: summarizeDiff(diff),
      diff,
      focusSeq: this.focusSeq,
    };
  }

  /** Tracked files that differ from the commit, and new files git doesn't ignore. Paths are from the open folder. */
  private async changedFiles(commit: string): Promise<ChangedFileInfo[]> {
    const cwd = this.o.root;
    const out = async (args: string[]) => (await runGit(args, { cwd })).stdout.toString('utf8').split('\0');
    const diff = ['diff', '--relative', '--no-renames', '--no-ext-diff', '-z'];

    const counts = new Map<string, { added: number; removed: number }>();
    for (const entry of await out([...diff, '--numstat', commit])) {
      const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(entry);
      if (m) counts.set(m[3], { added: Number(m[1]) || 0, removed: Number(m[2]) || 0 });
    }
    const files: ChangedFileInfo[] = [];
    const status = await out([...diff, '--name-status', commit]);
    for (let i = 0; i + 1 < status.length; i += 2) {
      const file = status[i + 1];
      const kind = status[i][0] === 'A' ? 'added' : status[i][0] === 'D' ? 'deleted' : 'modified';
      files.push({ path: file, status: kind, ...(counts.get(file) ?? { added: 0, removed: 0 }) });
    }
    for (const file of await out(['ls-files', '-z', '--others', '--exclude-standard'])) {
      if (file) files.push({ path: file, status: 'added', added: await countLines(path.join(cwd, file)), removed: 0 });
    }
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** The parser map of the baseline commit. Kept until the commit or what's left off the map changes. */
  private async baseMap(repo: Repository, commit: string): Promise<ParserMap> {
    const ignore = await fs.readFile(path.join(this.o.root, CODEDRA_IGNORE_PATH), 'utf8').catch(() => null);
    const key = JSON.stringify([commit, this.o.parser.exclude?.() ?? [], ignore]);
    if (this.base?.key === key) return this.base.map;

    const dir = path.join(this.o.storageDir, 'baseline');
    const index = path.join(this.o.storageDir, 'baseline.index');
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(path.join(dir, repo.subdir), { recursive: true });
    // A temporary index, so the user's is never touched.
    const env = { GIT_INDEX_FILE: index, GIT_LFS_SKIP_SMUDGE: '1' };
    try {
      await runGit(['read-tree', commit], { cwd: repo.top, env });
      // The copy sits deep in the extension's storage: without long paths, Windows refuses the longer
      // files, such as a committed Godot shader cache, and there is nothing to compare with.
      await runGit(['-c', 'core.longpaths=true', 'checkout-index', '-a', '-f', `--prefix=${dir.split(path.sep).join('/')}/`], { cwd: repo.top, env });
    } finally {
      await fs.rm(index, { force: true });
    }
    // Both copies leave out the same files, even when the ignore file isn't committed.
    const root = path.join(dir, repo.subdir);
    if (ignore !== null) {
      await fs.mkdir(path.dirname(path.join(root, CODEDRA_IGNORE_PATH)), { recursive: true });
      await fs.writeFile(path.join(root, CODEDRA_IGNORE_PATH), ignore);
    }
    const map = await this.parse(root, this.baseCache, await this.o.parser.load());
    this.base = { key, map };
    return map;
  }

  private parse(root: string, cache: ParseCache, parsers: Parsers): Promise<ParserMap> {
    const { exclude, maxFileSizeBytes } = this.o.parser;
    return parseTree({ root, parsers, cache, exclude: exclude?.(), maxFileSizeBytes: maxFileSizeBytes?.() });
  }
}

/** Lines in a new file; 0 for a binary one. */
async function countLines(file: string): Promise<number> {
  try {
    const content = await fs.readFile(file);
    if (content.subarray(0, 8000).includes(0) || content.length === 0) return 0;
    const lines = content.toString('utf8').split('\n').length;
    return content[content.length - 1] === 10 ? lines - 1 : lines;
  } catch {
    return 0;
  }
}
