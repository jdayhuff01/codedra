// A small wrapper around the git command line, for the agent's worktrees (Phase 2 spec §1).
// Every call is `git <args>` with no shell, so paths and refs are never parsed by a shell.
import { spawn } from 'node:child_process';

export interface GitResult {
  stdout: Buffer;
  stderr: string;
  code: number;
}

export interface GitOptions {
  cwd: string;
  env?: Record<string, string>;
  /** Written to git's standard input. */
  input?: string | Buffer;
  /** Return a non-zero exit code instead of throwing. For commands where it carries meaning. */
  allowFail?: boolean;
}

export class GitError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly code: number,
    readonly stderr: string,
  ) {
    super(`git ${args.join(' ')} failed (${code}): ${stderr.trim()}`);
    this.name = 'GitError';
  }
}

/** Identity for commits the extension makes itself, so they work even where the user has none set up. */
export const CODEDRA_IDENTITY = {
  GIT_AUTHOR_NAME: 'Codedra',
  GIT_AUTHOR_EMAIL: 'codedra@localhost',
  GIT_COMMITTER_NAME: 'Codedra',
  GIT_COMMITTER_EMAIL: 'codedra@localhost',
};

export function runGit(args: readonly string[], options: GitOptions): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...args], {
      cwd: options.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...options.env },
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e) => reject(new GitError(args, -1, `Could not run git: ${e.message}`)));
    child.on('close', (code) => {
      const result: GitResult = { stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8'), code: code ?? -1 };
      if (result.code !== 0 && !options.allowFail) reject(new GitError(args, result.code, result.stderr));
      else resolve(result);
    });
    // A command that ignores its input closes the pipe early: that's not an error here.
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input);
  });
}

/** Runs git and returns its output as trimmed text. */
export async function gitText(args: readonly string[], options: GitOptions): Promise<string> {
  return (await runGit(args, options)).stdout.toString('utf8').trim();
}
