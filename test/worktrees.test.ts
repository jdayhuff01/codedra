import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newChangeId, NoCommitsError, NotARepositoryError, Worktrees, type WorktreeInfo } from '../src/host/agent/worktrees';

/** Phase 2 spec §1: snapshot commits, worktrees, dependency links, apply with conflict checks, discard, leftovers. */

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const write = (root: string, file: string, text: string | Buffer): void => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};
const read = (root: string, file: string): string => fs.readFileSync(path.join(root, file), 'utf8');
const lines = (...l: string[]): string => l.join('\n') + '\n';

let scratch: string;
let root: string;
let storage: string;
let wts: Worktrees;
const open: WorktreeInfo[] = [];

function makeRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'core.autocrlf', 'false');
}

beforeEach(async () => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codedra-wt-')));
  root = path.join(scratch, 'repo');
  storage = path.join(scratch, 'storage');
  makeRepo(root);
  write(root, '.gitignore', lines('node_modules/', '.env', '*.log'));
  write(root, 'package.json', '{"name":"app"}\n');
  write(root, 'app.txt', lines('one', 'two', 'three', 'four', 'five'));
  write(root, 'other.txt', lines('keep', 'me'));
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  // The user's own installed dependencies and secrets: ignored files that a worktree doesn't have.
  write(root, 'node_modules/dep/index.js', 'module.exports = 1;\n');
  write(root, '.env', 'SECRET=hunter2\n');
  wts = await Worktrees.open(root, storage);
});

afterEach(async () => {
  // Discard first, so removing the scratch folder never meets a junction into the user's node_modules.
  for (const info of open.splice(0)) await wts.discard(info.changeId).catch(() => undefined);
  fs.rmSync(scratch, { recursive: true, force: true });
});

async function start(): Promise<WorktreeInfo> {
  const info = await wts.create(newChangeId());
  open.push(info);
  return info;
}

describe('opening', () => {
  it('refuses a folder that is not a git repository, and one with no commits', async () => {
    const plain = path.join(scratch, 'plain');
    fs.mkdirSync(plain);
    await expect(Worktrees.open(plain, storage)).rejects.toBeInstanceOf(NotARepositoryError);
    expect(await Worktrees.isRepository(plain)).toBe(false);

    const empty = path.join(scratch, 'empty');
    makeRepo(empty);
    await expect(Worktrees.open(empty, storage)).rejects.toBeInstanceOf(NoCommitsError);
  });

  it('works for a workspace that is a subfolder of the repository', async () => {
    write(root, 'web/index.ts', 'export {};\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'web');
    const sub = await Worktrees.open(path.join(root, 'web'), storage);
    expect(sub.subdir).toBe('web');
    const info = await sub.create(newChangeId());
    try {
      expect(info.workspacePath).toBe(path.join(info.path, 'web'));
      expect(fs.existsSync(path.join(info.workspacePath, 'index.ts'))).toBe(true);
    } finally {
      await sub.discard(info.changeId);
    }
  });

  it('can make a first commit in a folder that is not a repository yet', async () => {
    const fresh = path.join(scratch, 'fresh');
    fs.mkdirSync(fresh);
    write(fresh, 'a.txt', 'a\n');
    const env = { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' };
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      await Worktrees.initRepository(fresh);
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    expect((await Worktrees.open(fresh, storage)).repoRoot).toBe(fs.realpathSync(fresh));
  });
});

describe('starting a change', () => {
  it("starts from the user's uncommitted work and leaves their repository exactly as it was", async () => {
    write(root, 'app.txt', lines('one', 'TWO-edited', 'three', 'four', 'five')); // uncommitted edit
    write(root, 'brand-new.txt', 'untracked\n'); // untracked, not ignored
    write(root, 'debug.log', 'ignored\n'); // ignored
    git(root, 'add', 'other.txt'); // something staged, to prove the index is left alone
    const before = {
      status: git(root, 'status', '--porcelain'),
      head: git(root, 'rev-parse', 'HEAD'),
      branches: git(root, 'branch', '--list'),
      staged: git(root, 'diff', '--cached', '--name-only'),
      stash: git(root, 'stash', 'list'),
    };

    const info = await start();

    expect(read(info.path, 'app.txt')).toContain('TWO-edited');
    expect(read(info.path, 'brand-new.txt')).toBe('untracked\n');
    expect(fs.existsSync(path.join(info.path, 'debug.log'))).toBe(false);
    expect(info.path.startsWith(path.join(storage, 'worktrees'))).toBe(true);

    expect(git(root, 'status', '--porcelain')).toBe(before.status);
    expect(git(root, 'rev-parse', 'HEAD')).toBe(before.head);
    expect(git(root, 'branch', '--list')).toBe(before.branches);
    expect(git(root, 'diff', '--cached', '--name-only')).toBe(before.staged);
    expect(git(root, 'stash', 'list')).toBe(before.stash);
    // The snapshot is on no branch, but a ref keeps it alive.
    expect(git(root, 'rev-parse', `refs/codedra/${info.changeId}`)).toBe(info.baseCommit);
    expect(git(root, 'branch', '--contains', info.baseCommit)).toBe('');
  });

  it('links node_modules and .env into the worktree, and does not count them as changes', async () => {
    const info = await start();
    expect(read(info.path, 'node_modules/dep/index.js')).toBe('module.exports = 1;\n');
    expect(read(info.path, '.env')).toBe('SECRET=hunter2\n');
    expect(await wts.linkedPaths(info.changeId)).toEqual(expect.arrayContaining(['node_modules', '.env']));

    expect((await wts.summarize(info)).files).toEqual([]);
    write(info.path, 'x.txt', 'new\n');
    expect((await wts.summarize(info)).files.map((f) => f.path)).toEqual(['x.txt']);
  });

  it('links dependency folders of each app folder, not just the root', async () => {
    write(root, 'web/package.json', '{}\n');
    write(root, 'web/node_modules/lib/a.js', 'a\n');
    write(root, 'api/requirements.txt', 'fastapi\n');
    write(root, 'api/.venv/bin/python', '#!\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'apps');
    const info = await start();
    expect(read(info.path, 'web/node_modules/lib/a.js')).toBe('a\n');
    expect(fs.existsSync(path.join(info.path, 'api/.venv/bin/python'))).toBe(true);
  });
});

describe('what changed', () => {
  it('counts files and lines, and builds a patch that includes binary files', async () => {
    const info = await start();
    write(info.path, 'app.txt', lines('one', 'two', 'three', 'four', 'FIVE', 'six'));
    write(info.path, 'added.txt', lines('a', 'b', 'c'));
    write(info.path, 'logo.bin', Buffer.from([0, 1, 2, 3, 0, 255]));
    fs.rmSync(path.join(info.path, 'other.txt'));

    const summary = await wts.summarize(info);
    const byPath = Object.fromEntries(summary.files.map((f) => [f.path, f]));
    expect(byPath['app.txt']).toMatchObject({ status: 'modified', added: 2, removed: 1 });
    expect(byPath['added.txt']).toMatchObject({ status: 'added', added: 3, removed: 0 });
    expect(byPath['other.txt']).toMatchObject({ status: 'deleted', removed: 2 });
    expect(byPath['logo.bin']).toMatchObject({ status: 'added', binary: true });
    expect(summary.linesAdded).toBe(5);
    expect(summary.linesRemoved).toBe(3);

    const patch = (await wts.patch(info)).toString('utf8');
    expect(patch).toContain('diff --git a/app.txt b/app.txt');
    expect(patch).toContain('GIT binary patch');
  });
});

describe('applying', () => {
  it('merges the change with what the user edited meanwhile, as uncommitted changes', async () => {
    const info = await start();
    // The agent edits one end of the file, adds a file and deletes one.
    write(info.path, 'app.txt', lines('ONE-agent', 'two', 'three', 'four', 'five'));
    write(info.path, 'src/new.ts', 'export const n = 1;\n');
    fs.rmSync(path.join(info.path, 'other.txt'));
    // Meanwhile the user edits the other end of the same file and makes an unrelated file.
    write(root, 'app.txt', lines('one', 'two', 'three', 'four', 'FIVE-user'));
    write(root, 'unrelated.txt', 'mine\n');
    const stagedBefore = git(root, 'diff', '--cached', '--name-only');

    expect(await wts.check(info)).toEqual([]);
    const result = await wts.apply(info);

    expect(result.status).toBe('applied');
    expect(result.withConflicts).toBe(false);
    expect(result.applied.sort()).toEqual(['app.txt', 'other.txt', 'src/new.ts']);
    expect(read(root, 'app.txt')).toBe(lines('ONE-agent', 'two', 'three', 'four', 'FIVE-user'));
    expect(read(root, 'src/new.ts')).toBe('export const n = 1;\n');
    expect(fs.existsSync(path.join(root, 'other.txt'))).toBe(false);
    expect(read(root, 'unrelated.txt')).toBe('mine\n');
    // Left uncommitted and unstaged: the user reviews it in Source Control.
    expect(git(root, 'diff', '--cached', '--name-only')).toBe(stagedBefore);
    expect(git(root, 'log', '--oneline').split('\n')).toHaveLength(1);
    // Cleaned up, and the user's dependencies are untouched.
    expect(fs.existsSync(info.path)).toBe(false);
    expect(git(root, 'for-each-ref', 'refs/codedra/')).toBe('');
    expect(read(root, 'node_modules/dep/index.js')).toBe('module.exports = 1;\n');
    expect(read(root, '.env')).toBe('SECRET=hunter2\n');
  });

  it('applies a change straight onto an unchanged file, even when the user has uncommitted edits elsewhere', async () => {
    write(root, 'app.txt', lines('one', 'two', 'three', 'four', 'five-user')); // before the snapshot
    const info = await start();
    write(info.path, 'app.txt', lines('one', 'two', 'three', 'four', 'five-user', 'six-agent'));
    expect((await wts.apply(info)).status).toBe('applied');
    expect(read(root, 'app.txt')).toBe(lines('one', 'two', 'three', 'four', 'five-user', 'six-agent'));
  });

  it('reports conflicts and writes nothing until the user accepts them, then leaves markers', async () => {
    const info = await start();
    write(info.path, 'app.txt', lines('one', 'two-agent', 'three', 'four', 'five'));
    write(info.path, 'fine.txt', 'fine\n');
    write(root, 'app.txt', lines('one', 'two-user', 'three', 'four', 'five'));

    expect(await wts.check(info)).toEqual([{ path: 'app.txt', reason: 'both_changed' }]);
    const refused = await wts.apply(info);
    expect(refused.status).toBe('conflicts');
    expect(refused.conflicts).toEqual([{ path: 'app.txt', reason: 'both_changed' }]);
    expect(read(root, 'app.txt')).toContain('two-user');
    expect(fs.existsSync(path.join(root, 'fine.txt'))).toBe(false);
    expect(fs.existsSync(info.path)).toBe(true); // still open

    const accepted = await wts.apply(info, { allowConflicts: true });
    expect(accepted.status).toBe('applied');
    expect(accepted.withConflicts).toBe(true);
    const merged = read(root, 'app.txt');
    expect(merged).toContain('<<<<<<< your changes');
    expect(merged).toContain('two-user');
    expect(merged).toContain('two-agent');
    expect(merged).toContain('>>>>>>> Codedra change');
    expect(read(root, 'fine.txt')).toBe('fine\n');
    expect(fs.existsSync(info.path)).toBe(false);
  });

  it('keeps the user\'s file when the agent deleted what they edited, and when they deleted what the agent edited', async () => {
    const info = await start();
    fs.rmSync(path.join(info.path, 'other.txt'));
    write(info.path, 'app.txt', lines('one', 'two', 'three', 'four', 'five-agent'));
    write(root, 'other.txt', lines('keep', 'me', 'and my edit'));
    fs.rmSync(path.join(root, 'app.txt'));

    const conflicts = await wts.check(info);
    expect(conflicts).toEqual(
      expect.arrayContaining([
        { path: 'other.txt', reason: 'deleted_by_agent' },
        { path: 'app.txt', reason: 'deleted_by_you' },
      ]),
    );
    await wts.apply(info, { allowConflicts: true });
    expect(read(root, 'other.txt')).toContain('and my edit');
    expect(fs.existsSync(path.join(root, 'app.txt'))).toBe(false);
  });

  it('keeps line endings: a CRLF working tree merges without false conflicts or mixed endings', async () => {
    write(root, '.gitattributes', '* text=auto\n*.crlf text eol=crlf\n');
    write(root, 'win.crlf', 'a\r\nb\r\nc\r\nd\r\ne\r\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'crlf');
    git(root, 'rm', '-q', '--cached', 'win.crlf');
    git(root, 'add', 'win.crlf'); // stored as LF; the working copy stays CRLF
    const info = await start();
    expect(read(info.path, 'win.crlf')).toBe('a\r\nb\r\nc\r\nd\r\ne\r\n');

    write(info.path, 'win.crlf', 'A-agent\r\nb\r\nc\r\nd\r\ne\r\n');
    write(root, 'win.crlf', 'a\r\nb\r\nc\r\nd\r\nE-user\r\n');
    expect(await wts.check(info)).toEqual([]);
    await wts.apply(info);
    const merged = read(root, 'win.crlf');
    expect(merged).toBe('A-agent\r\nb\r\nc\r\nd\r\nE-user\r\n');
    expect(merged.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('refuses to write outside the repository', async () => {
    const info = await start();
    write(info.path, 'ok.txt', 'ok\n');
    // A path like this can't come out of git, but Apply checks anyway.
    expect(() => (wts as unknown as { userPath(p: string): string }).userPath('../escape.txt')).toThrow(/outside/);
    expect(() => (wts as unknown as { userPath(p: string): string }).userPath('.git/hooks/pre-commit')).toThrow(/outside/);
  });
});

describe('discarding and leftovers', () => {
  it("removes the worktree and ref, and never touches the user's real node_modules or .env", async () => {
    const info = await start();
    write(info.path, 'app.txt', 'changed\n');
    await wts.discard(info.changeId);

    expect(fs.existsSync(info.path)).toBe(false);
    expect(git(root, 'for-each-ref', 'refs/codedra/')).toBe('');
    expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(info.changeId);
    expect(read(root, 'node_modules/dep/index.js')).toBe('module.exports = 1;\n');
    expect(read(root, '.env')).toBe('SECRET=hunter2\n');
    expect(read(root, 'app.txt')).toContain('one'); // the user's file is unchanged
  });

  it('removes worktrees and refs that belong to no open change, and keeps the open one', async () => {
    const keep = await start();
    const stray = await start();
    // A crash can leave a worktree folder that git no longer lists.
    const orphan = newChangeId();
    fs.mkdirSync(path.join(storage, 'worktrees', orphan), { recursive: true });
    write(path.join(storage, 'worktrees', orphan), 'x.txt', 'x\n');

    const removed = await wts.cleanupLeftovers(new Set([keep.changeId]));

    expect(removed.sort()).toEqual([stray.changeId, orphan].sort());
    expect(fs.existsSync(keep.path)).toBe(true);
    expect(fs.existsSync(stray.path)).toBe(false);
    expect(fs.existsSync(path.join(storage, 'worktrees', orphan))).toBe(false);
    expect(git(root, 'for-each-ref', '--format=%(refname)', 'refs/codedra/')).toBe(`refs/codedra/${keep.changeId}`);
    expect(read(root, 'node_modules/dep/index.js')).toBe('module.exports = 1;\n');
  });

  it('rejects change IDs that could point outside the storage folder', async () => {
    await expect(wts.create('../evil')).rejects.toThrow(/Invalid change ID/);
  });
});
