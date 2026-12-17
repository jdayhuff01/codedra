// Worktrees (Phase 2 spec §1): the agent works on a copy of the user's repository in a separate git
// worktree, and the finished change is merged back into the user's files as uncommitted edits.
//
// Nothing here touches the user's branch, HEAD or staging area. The one place this differs from the
// first draft of the spec: Apply merges file by file with `git merge-file` instead of `git apply --3way`,
// because `git apply --3way` stages the result and refuses to run when the user has uncommitted edits
// to a file the change touches, which is the normal case (the change starts from their uncommitted state).
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CODEDRA_IDENTITY, GitError, gitText, runGit } from './git';

export class NotARepositoryError extends Error {
  constructor(readonly root: string) {
    super('This folder is not a git repository.');
    this.name = 'NotARepositoryError';
  }
}

export class NoCommitsError extends Error {
  constructor() {
    super('This git repository has no commits yet. Make a first commit, then try again.');
    this.name = 'NoCommitsError';
  }
}

export interface WorktreeInfo {
  changeId: string;
  /** The snapshot commit the change started from (`changes.base_commit`). */
  baseCommit: string;
  /** The worktree's root (the repository root, as checked out). */
  path: string;
  /** The folder the user has open, inside the worktree. Same as `path` unless the workspace is a subfolder of the repo. */
  workspacePath: string;
}

export interface ChangedFile {
  /** Relative to the repository root, with forward slashes. */
  path: string;
  status: 'added' | 'modified' | 'deleted';
  added: number;
  removed: number;
  binary: boolean;
}

export interface ChangeSummary {
  files: ChangedFile[];
  linesAdded: number;
  linesRemoved: number;
}

export type ConflictReason =
  /** Both the user and the agent changed the same lines. */
  | 'both_changed'
  /** The agent deleted a file the user has since edited. */
  | 'deleted_by_agent'
  /** The user deleted a file the agent edited. */
  | 'deleted_by_you'
  /** A binary file both sides changed. */
  | 'binary';

export interface ApplyConflict {
  path: string;
  reason: ConflictReason;
}

export interface ApplyResult {
  /** `conflicts`: nothing was written; ask the user, then call again with `allowConflicts`. */
  status: 'applied' | 'conflicts';
  /** Files written or deleted in the user's working tree. */
  applied: string[];
  conflicts: ApplyConflict[];
  /** Applied with conflict markers in `conflicts` files. */
  withConflicts: boolean;
}

interface PlanItem {
  path: string;
  action: 'write' | 'delete' | 'skip';
  content?: Buffer;
  executable?: boolean;
  conflict?: ApplyConflict;
  /** For a conflict: whether `content` (with markers) may be written when the user accepts conflicts. */
  writeOnConflict?: boolean;
}

/** Folders that hold installed dependencies, linked into the worktree so tests and builds run. */
const DEPENDENCY_DIRS = ['node_modules', '.venv', 'venv'];
const ENV_FILE = /^\.env(\..+)?$/;
const MANIFESTS = new Set(['package.json', 'pyproject.toml', 'requirements.txt', 'Pipfile', 'setup.py']);
const MAX_APP_FOLDERS = 200;
const ID = /^[A-Za-z0-9_-]+$/;

const normalize = (p: string): string => {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};
const isInside = (parent: string, child: string): boolean => {
  const rel = path.relative(normalize(parent), normalize(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};
const posix = (p: string): string => p.split(path.sep).join('/');

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function readOrNull(p: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'EISDIR') return null;
    throw err;
  }
}

const isBinary = (buf: Buffer): boolean => buf.subarray(0, 8000).includes(0);

export class Worktrees {
  private constructor(
    /** The git repository's top folder. */
    readonly repoRoot: string,
    /** The open folder's path inside the repository ('' when it is the top folder). */
    readonly subdir: string,
    /** The extension's storage folder for this workspace: worktrees live under it. */
    readonly storageDir: string,
  ) {}

  /** Opens the repository that holds `workspaceRoot`. Throws if there is none, or it has no commits. */
  static async open(workspaceRoot: string, storageDir: string): Promise<Worktrees> {
    const top = await Worktrees.topLevel(workspaceRoot);
    if (!top) throw new NotARepositoryError(workspaceRoot);
    const head = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: top, allowFail: true });
    if (head.code !== 0) throw new NoCommitsError();
    const repoRoot = await fs.realpath(top);
    const workspace = await fs.realpath(workspaceRoot);
    const subdir = posix(path.relative(repoRoot, workspace));
    return new Worktrees(repoRoot, subdir, path.resolve(storageDir));
  }

  static async isRepository(workspaceRoot: string): Promise<boolean> {
    return (await Worktrees.topLevel(workspaceRoot)) !== null;
  }

  /** `git init` and a first commit of everything not ignored, for the Agent screen's "make this a repository" button. */
  static async initRepository(workspaceRoot: string): Promise<void> {
    await runGit(['init'], { cwd: workspaceRoot });
    await runGit(['add', '-A'], { cwd: workspaceRoot });
    try {
      await runGit(['commit', '-m', 'Initial commit', '--allow-empty'], { cwd: workspaceRoot });
    } catch (err) {
      if (err instanceof GitError) {
        throw new Error(
          `Could not make the first commit. If git asks who you are, run: git config --global user.name "Your Name" and git config --global user.email you@example.com. (${err.stderr.trim()})`,
        );
      }
      throw err;
    }
  }

  private static async topLevel(dir: string): Promise<string | null> {
    try {
      const r = await runGit(['rev-parse', '--show-toplevel'], { cwd: dir, allowFail: true });
      return r.code === 0 ? r.stdout.toString('utf8').trim() : null;
    } catch {
      return null;
    }
  }

  // ---- locations ----

  private worktreesDir(): string {
    return path.join(this.storageDir, 'worktrees');
  }

  worktreePath(changeId: string): string {
    return path.join(this.worktreesDir(), checkId(changeId));
  }

  private linksFile(changeId: string): string {
    return path.join(this.worktreesDir(), `${checkId(changeId)}.links.json`);
  }

  private refName(changeId: string): string {
    return `refs/codedra/${checkId(changeId)}`;
  }

  /** Rebuilds the handle for a change that was created earlier (for example after VS Code restarted). */
  async info(changeId: string, baseCommit: string): Promise<WorktreeInfo> {
    const wt = this.worktreePath(changeId);
    return { changeId, baseCommit, path: wt, workspacePath: this.subdir ? path.join(wt, this.subdir) : wt };
  }

  // ---- starting a change (§1a) ----

  /**
   * Snapshots what the user is looking at (HEAD plus uncommitted changes to tracked files plus untracked,
   * non-ignored files) into a commit that is on no branch, then checks it out as a worktree.
   */
  async create(changeId: string): Promise<WorktreeInfo> {
    const baseCommit = await this.snapshot(changeId);
    const wt = this.worktreePath(changeId);
    try {
      await fs.mkdir(this.worktreesDir(), { recursive: true });
      // Hooks are switched off: the user's post-checkout hook should not run for a folder they never see.
      const noHooks = path.join(this.storageDir, 'no-hooks');
      await fs.mkdir(noHooks, { recursive: true });
      await runGit(['-c', `core.hooksPath=${noHooks}`, 'worktree', 'add', '--detach', wt, baseCommit], { cwd: this.repoRoot });
      await this.linkDependencies(changeId, wt);
    } catch (err) {
      await this.remove(changeId).catch(() => undefined);
      throw err;
    }
    return this.info(changeId, baseCommit);
  }

  /** The snapshot commit (§1a step 1). Uses a temporary index file, so the user's index is never touched. */
  private async snapshot(changeId: string): Promise<string> {
    const tmpDir = path.join(this.storageDir, 'tmp');
    await fs.mkdir(tmpDir, { recursive: true });
    const indexFile = path.join(tmpDir, `index-${checkId(changeId)}`);
    const env = { GIT_INDEX_FILE: indexFile, ...CODEDRA_IDENTITY };
    try {
      await runGit(['read-tree', 'HEAD'], { cwd: this.repoRoot, env });
      await runGit(['add', '-A'], { cwd: this.repoRoot, env });
      const tree = await gitText(['write-tree'], { cwd: this.repoRoot, env });
      const head = await gitText(['rev-parse', 'HEAD'], { cwd: this.repoRoot });
      const commit = await gitText(['commit-tree', tree, '-p', head, '-m', 'Codedra snapshot'], { cwd: this.repoRoot, env });
      // A ref keeps the snapshot from being garbage-collected while the change is open.
      await runGit(['update-ref', this.refName(changeId), commit], { cwd: this.repoRoot });
      return commit;
    } finally {
      await fs.rm(indexFile, { force: true });
    }
  }

  /**
   * Links the user's dependency folders and `.env*` files into the worktree (§1a step 3). A fresh worktree
   * has none of them, so tests and builds would fail. Returns what was linked, relative to the repo root.
   */
  private async linkDependencies(changeId: string, wt: string): Promise<string[]> {
    const listed = await runGit(['ls-files', '-z'], { cwd: wt });
    const folders = new Set<string>(['']);
    for (const file of listed.stdout.toString('utf8').split('\0')) {
      if (!file || !MANIFESTS.has(path.posix.basename(file))) continue;
      folders.add(path.posix.dirname(file) === '.' ? '' : path.posix.dirname(file));
      if (folders.size >= MAX_APP_FOLDERS) break;
    }

    const linked: string[] = [];
    for (const folder of folders) {
      const from = path.join(this.repoRoot, folder);
      const to = path.join(wt, folder);
      for (const name of DEPENDENCY_DIRS) {
        const src = path.join(from, name);
        const dest = path.join(to, name);
        if (!(await isDirectory(src)) || (await exists(dest))) continue;
        await fs.symlink(src, dest, process.platform === 'win32' ? 'junction' : 'dir');
        linked.push(posix(path.join(folder, name)));
      }
      let names: string[] = [];
      try {
        names = await fs.readdir(from);
      } catch {
        continue;
      }
      for (const name of names.filter((n) => ENV_FILE.test(n))) {
        const src = path.join(from, name);
        const dest = path.join(to, name);
        if ((await isDirectory(src)) || (await exists(dest))) continue;
        await linkFile(src, dest);
        linked.push(posix(path.join(folder, name)));
      }
    }
    await fs.writeFile(this.linksFile(changeId), JSON.stringify(linked));
    return linked;
  }

  /** What `linkDependencies` linked for a change, relative to the repo root. */
  async linkedPaths(changeId: string): Promise<string[]> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.linksFile(changeId), 'utf8'));
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }

  // ---- what changed (§1b step 1, §6c) ----

  /**
   * Stages everything in the worktree (its own index, never the user's), except the linked folders, so new
   * files are included. A symlink isn't matched by a `node_modules/` ignore rule, so the links are excluded here.
   */
  private async stage(info: WorktreeInfo): Promise<void> {
    const links = await this.linkedPaths(info.changeId);
    // Git refuses an exclude rule for a path that is already ignored, so only the links it doesn't ignore are excluded.
    let notIgnored = links;
    if (links.length > 0) {
      const checked = await runGit(['check-ignore', '-z', '--stdin'], { cwd: info.path, input: links.join('\0') + '\0', allowFail: true });
      const ignored = new Set(checked.stdout.toString('utf8').split('\0').filter(Boolean));
      notIgnored = links.filter((l) => !ignored.has(l));
    }
    const specs = ['.', ...notIgnored.map((l) => `:(exclude,literal)${l}`)];
    await runGit(['add', '-A', '--', ...specs], { cwd: info.path });
  }

  /** Files changed since the snapshot, with line counts. */
  async summarize(info: WorktreeInfo): Promise<ChangeSummary> {
    await this.stage(info);
    const diffArgs = ['diff', '--cached', '--no-renames', '--no-ext-diff', '-z'];
    const status = await runGit([...diffArgs, '--name-status', info.baseCommit], { cwd: info.path });
    const numstat = await runGit([...diffArgs, '--numstat', info.baseCommit], { cwd: info.path });

    const counts = new Map<string, { added: number; removed: number; binary: boolean }>();
    for (const entry of numstat.stdout.toString('utf8').split('\0')) {
      const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(entry);
      if (!m) continue;
      const binary = m[1] === '-';
      counts.set(m[3], { added: binary ? 0 : Number(m[1]), removed: binary ? 0 : Number(m[2]), binary });
    }
    const files = parseNameStatus(status.stdout).map(({ code, file }): ChangedFile => {
      const c = counts.get(file) ?? { added: 0, removed: 0, binary: false };
      return { path: file, status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified', ...c };
    });
    return {
      files,
      linesAdded: files.reduce((n, f) => n + f.added, 0),
      linesRemoved: files.reduce((n, f) => n + f.removed, 0),
    };
  }

  /** A file as it was when the change started. `file` is relative to the repository root. */
  async baseText(info: WorktreeInfo, file: string): Promise<string> {
    return (await runGit(['show', `${info.baseCommit}:${file}`], { cwd: info.path })).stdout.toString('utf8');
  }

  /** The change as one patch (`git diff --binary` against the snapshot), for export or display. */
  async patch(info: WorktreeInfo): Promise<Buffer> {
    await this.stage(info);
    const r = await runGit(
      ['diff', '--cached', '--binary', '--no-renames', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', info.baseCommit],
      { cwd: info.path },
    );
    return r.stdout;
  }

  // ---- applying (§1b) ----

  /** Dry run of Apply: which files would conflict with what the user changed in the meantime. */
  async check(info: WorktreeInfo): Promise<ApplyConflict[]> {
    return (await this.plan(info)).filter((i) => i.conflict).map((i) => i.conflict!);
  }

  /**
   * Merges the change into the user's working tree as uncommitted edits, then removes the worktree.
   * With conflicts and no `allowConflicts`, nothing is written. With it, files both sides changed get
   * conflict markers; deletions and binary files that conflict are left as the user has them.
   */
  async apply(info: WorktreeInfo, options: { allowConflicts?: boolean } = {}): Promise<ApplyResult> {
    const plan = await this.plan(info);
    const conflicts = plan.filter((i) => i.conflict).map((i) => i.conflict!);
    if (conflicts.length > 0 && !options.allowConflicts) {
      return { status: 'conflicts', applied: [], conflicts, withConflicts: false };
    }

    const applied: string[] = [];
    for (const item of plan) {
      if (item.conflict && !item.writeOnConflict) continue;
      const target = this.userPath(item.path);
      if (item.action === 'write' && item.content) {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, item.content);
        if (item.executable && process.platform !== 'win32') await fs.chmod(target, 0o755);
        applied.push(item.path);
      } else if (item.action === 'delete') {
        await fs.rm(target, { force: true });
        applied.push(item.path);
      }
    }
    await this.remove(info.changeId);
    return { status: 'applied', applied, conflicts, withConflicts: conflicts.length > 0 };
  }

  private userPath(rel: string): string {
    const target = path.resolve(this.repoRoot, rel);
    if (!isInside(this.repoRoot, target) || rel.split('/').includes('.git')) throw new Error(`Refusing to write outside the repository: ${rel}`);
    return target;
  }

  /** Works out, file by file, what Apply would do. Writes nothing. */
  private async plan(info: WorktreeInfo): Promise<PlanItem[]> {
    const summary = await this.summarize(info);
    const items: PlanItem[] = [];
    for (const file of summary.files) {
      const ours = await readOrNull(this.userPath(file.path));
      const theirs = file.status === 'deleted' ? null : await readOrNull(path.join(info.path, file.path));
      const executable = theirs ? await isExecutable(path.join(info.path, file.path)) : false;
      const base = file.status === 'added' ? null : await this.baseContent(info.baseCommit, file.path);

      if (file.status === 'added') {
        if (!ours) items.push({ path: file.path, action: 'write', content: theirs!, executable });
        else if (ours.equals(theirs!)) items.push({ path: file.path, action: 'skip' });
        else items.push(await this.merged(file.path, ours, Buffer.alloc(0), theirs!, executable));
      } else if (file.status === 'deleted') {
        if (!ours) items.push({ path: file.path, action: 'skip' });
        else if (base && ours.equals(base)) items.push({ path: file.path, action: 'delete' });
        else items.push({ path: file.path, action: 'skip', conflict: { path: file.path, reason: 'deleted_by_agent' } });
      } else if (!ours) {
        items.push({ path: file.path, action: 'skip', conflict: { path: file.path, reason: 'deleted_by_you' } });
      } else if (base && ours.equals(base)) {
        items.push({ path: file.path, action: 'write', content: theirs!, executable });
      } else if (ours.equals(theirs!)) {
        items.push({ path: file.path, action: 'skip' });
      } else if (!base || isBinary(ours) || isBinary(theirs!) || isBinary(base)) {
        items.push({ path: file.path, action: 'skip', conflict: { path: file.path, reason: 'binary' } });
      } else {
        items.push(await this.merged(file.path, ours, base, theirs!, executable));
      }
    }
    return items;
  }

  /** The file as it was in the snapshot, in the form it has on disk (line endings as a checkout writes them). */
  private async baseContent(baseCommit: string, file: string): Promise<Buffer | null> {
    const filtered = await runGit(['cat-file', '--filters', `${baseCommit}:${file}`], { cwd: this.repoRoot, allowFail: true });
    if (filtered.code === 0) return filtered.stdout;
    const raw = await runGit(['cat-file', 'blob', `${baseCommit}:${file}`], { cwd: this.repoRoot, allowFail: true });
    return raw.code === 0 ? raw.stdout : null;
  }

  /** Three-way merge of one file with `git merge-file`. */
  private async merged(file: string, ours: Buffer, base: Buffer, theirs: Buffer, executable: boolean): Promise<PlanItem> {
    if (isBinary(ours) || isBinary(theirs)) return { path: file, action: 'skip', conflict: { path: file, reason: 'binary' } };
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codedra-merge-'));
    try {
      const [o, b, t] = ['ours', 'base', 'theirs'].map((n) => path.join(dir, n));
      await Promise.all([fs.writeFile(o, ours), fs.writeFile(b, base), fs.writeFile(t, theirs)]);
      const r = await runGit(
        ['merge-file', '-p', '-L', 'your changes', '-L', 'original', '-L', 'Codedra change', o, b, t],
        { cwd: this.repoRoot, allowFail: true },
      );
      // Exit code: the number of conflicts (capped at 127); anything higher is an error.
      if (r.code < 0 || r.code >= 128) throw new GitError(['merge-file', file], r.code, r.stderr);
      const item: PlanItem = { path: file, action: 'write', content: r.stdout, executable };
      if (r.code > 0) {
        item.conflict = { path: file, reason: 'both_changed' };
        item.writeOnConflict = true;
      }
      return item;
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  // ---- discarding and cleaning up (§1c, §1d) ----

  /** Discards a change: removes the worktree and the snapshot ref. The user's files are untouched. */
  async discard(changeId: string): Promise<void> {
    await this.remove(changeId);
  }

  /**
   * Removes the worktree, the ref and the link record. The links go first and one at a time: a recursive
   * delete that followed a junction would delete the user's real `node_modules`.
   */
  private async remove(changeId: string): Promise<void> {
    const wt = this.worktreePath(changeId);
    if (await exists(wt)) {
      await unlinkSymlinks(wt);
      const r = await runGit(['worktree', 'remove', '--force', wt], { cwd: this.repoRoot, allowFail: true });
      if (r.code !== 0 && (await exists(wt))) await fs.rm(wt, { recursive: true, force: true });
    }
    await runGit(['worktree', 'prune'], { cwd: this.repoRoot, allowFail: true });
    await runGit(['update-ref', '-d', this.refName(changeId)], { cwd: this.repoRoot, allowFail: true });
    await fs.rm(this.linksFile(changeId), { force: true });
  }

  /**
   * On startup: removes Codedra worktrees and refs that belong to no open change, for example after VS Code
   * crashed (§1d). Returns the change IDs it cleaned up.
   */
  async cleanupLeftovers(openChangeIds: ReadonlySet<string>): Promise<string[]> {
    const found = new Set<string>();

    const list = await runGit(['worktree', 'list', '--porcelain'], { cwd: this.repoRoot, allowFail: true });
    for (const line of list.stdout.toString('utf8').split('\n')) {
      if (!line.startsWith('worktree ')) continue;
      const p = line.slice('worktree '.length).trim();
      if (isInside(this.worktreesDir(), p) && ID.test(path.basename(p))) found.add(path.basename(p));
    }
    try {
      for (const entry of await fs.readdir(this.worktreesDir(), { withFileTypes: true })) {
        if (entry.isDirectory() && ID.test(entry.name)) found.add(entry.name);
        else if (entry.name.endsWith('.links.json')) found.add(entry.name.slice(0, -'.links.json'.length));
      }
    } catch {
      // No worktrees folder yet.
    }
    const refs = await runGit(['for-each-ref', '--format=%(refname)', 'refs/codedra/'], { cwd: this.repoRoot, allowFail: true });
    for (const ref of refs.stdout.toString('utf8').split('\n')) {
      const id = ref.trim().slice('refs/codedra/'.length);
      if (ref.trim().startsWith('refs/codedra/') && ID.test(id)) found.add(id);
    }

    const removed: string[] = [];
    for (const id of found) {
      if (openChangeIds.has(id)) continue;
      await this.remove(id);
      removed.push(id);
    }
    await runGit(['worktree', 'prune'], { cwd: this.repoRoot, allowFail: true });
    return removed;
  }
}

/** A new change ID. */
export const newChangeId = (): string => randomUUID();

function checkId(id: string): string {
  if (!ID.test(id)) throw new Error(`Invalid change ID: ${id}`);
  return id;
}

function parseNameStatus(buf: Buffer): { code: string; file: string }[] {
  const parts = buf.toString('utf8').split('\0');
  const out: { code: string; file: string }[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i]) out.push({ code: parts[i][0], file: parts[i + 1] });
  }
  return out;
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function isExecutable(p: string): Promise<boolean> {
  if (process.platform === 'win32') return false;
  try {
    return ((await fs.stat(p)).mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** A file link: a symlink where that works, else a hard link, else a copy (Windows without developer mode). */
async function linkFile(src: string, dest: string): Promise<void> {
  const attempts: (() => Promise<void>)[] = [
    ...(process.platform === 'win32' ? [] : [() => fs.symlink(src, dest, 'file')]),
    () => fs.link(src, dest),
    () => fs.copyFile(src, dest),
  ];
  let last: unknown;
  for (const attempt of attempts) {
    try {
      await attempt();
      return;
    } catch (err) {
      last = err;
    }
  }
  throw last;
}

/**
 * Removes every symlink and junction under a folder, without following any of them. Throws if one can't
 * be removed, so the caller never goes on to a recursive delete with a link still in place.
 */
async function unlinkSymlinks(dir: string): Promise<void> {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        await fs.unlink(full);
      } catch {
        // Windows reports a junction as a directory for unlink; rmdir (never recursive) removes just the link.
        await fs.rmdir(full);
      }
    } else if (entry.isDirectory()) {
      if (entry.name === '.git') continue;
      await unlinkSymlinks(full);
    }
  }
}
