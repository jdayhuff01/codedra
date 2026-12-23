// The git repository the open folder is in: what the agent needs before it writes anything, and the commit the
// map compares against.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { GitError, gitText, runGit } from './git';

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

export interface Repository {
  /** The repository's top folder. */
  top: string;
  /** The open folder's path inside it, with forward slashes ('' when it is the top folder). */
  subdir: string;
  /** Where HEAD and the branches are kept, to watch for commits, pushes and checkouts. */
  gitDirs: string[];
}

export interface Baseline {
  /** What to call it: the branch on the remote, such as `origin/main`. */
  label: string;
  commit: string;
}

/** Opens the repository that holds `root`. Throws if there is none, or it has no commits. */
export async function openRepository(root: string): Promise<Repository> {
  let top: string;
  try {
    top = await gitText(['rev-parse', '--show-toplevel'], { cwd: root });
  } catch {
    throw new NotARepositoryError(root);
  }
  const head = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root, allowFail: true });
  if (head.code !== 0) throw new NoCommitsError();
  const dirs = await gitText(['rev-parse', '--git-dir', '--git-common-dir'], { cwd: root });
  const realTop = await fs.realpath(top);
  return {
    top: realTop,
    subdir: path.relative(realTop, await fs.realpath(root)).split(path.sep).join('/'),
    gitDirs: [...new Set(dirs.split('\n').map((d) => path.resolve(root, d.trim())))],
  };
}

/**
 * The last commit the current branch shares with its copy on the remote, so that commits others pushed don't
 * look like the user's removals. A branch with no upstream is compared with the remote's default branch, and a
 * repository with no remote with its last commit. Reads what was last fetched: nothing goes over the network.
 */
export async function findBaseline(root: string): Promise<Baseline> {
  for (const ref of ['@{upstream}', 'origin/HEAD']) {
    const name = await runGit(['rev-parse', '--abbrev-ref', '--verify', '--quiet', ref], { cwd: root, allowFail: true });
    const label = name.stdout.toString('utf8').trim();
    if (name.code !== 0 || !label) continue;
    const base = await runGit(['merge-base', 'HEAD', label], { cwd: root, allowFail: true });
    if (base.code === 0) return { label, commit: base.stdout.toString('utf8').trim() };
  }
  return { label: 'your last commit', commit: await gitText(['rev-parse', 'HEAD'], { cwd: root }) };
}

/** `git init` and a first commit of everything not ignored, for the Agent screen's "make this a repository" button. */
export async function initRepository(root: string): Promise<void> {
  await runGit(['init'], { cwd: root });
  await runGit(['add', '-A'], { cwd: root });
  try {
    await runGit(['commit', '-m', 'Initial commit', '--allow-empty'], { cwd: root });
  } catch (err) {
    if (err instanceof GitError) {
      throw new Error(
        `Could not make the first commit. If git asks who you are, run: git config --global user.name "Your Name" and git config --global user.email you@example.com. (${err.stderr.trim()})`,
      );
    }
    throw err;
  }
}
