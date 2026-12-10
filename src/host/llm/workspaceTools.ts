// Read-only workspace tools for the brief agent: list_dir, glob, grep, read_file.
// Every path is confined to the workspace, and files that may hold secrets are never read, so they
// are never sent to the API.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { isFixedSecretPath } from '../agent/secrets';
import { DEFAULT_EXCLUDES } from '../indexer/fileIndexer';

const MAX_RESULT_CHARS = 12_000;
const MAX_READ_LINES = 400;
const MAX_READ_BYTES = 60_000;
const MAX_GREP_MATCHES = 80;
const MAX_GREP_FILE_BYTES = 256 * 1024;

// .env files, private keys, certificates and credential files: the list is shared with the agent (agent/secrets.ts).
const SECRET_FILE = { test: isFixedSecretPath };
const EXCLUDED_DIRS = new Set(DEFAULT_EXCLUDES.map((e) => e.replace(/\/$/, '')));

export class WorkspaceTools {
  /** `files` is the indexer's list (relative paths), used for glob and grep. */
  constructor(
    private readonly root: string,
    private readonly files: readonly string[],
  ) {}

  async listDir(dir: string): Promise<string> {
    const abs = this.resolve(dir || '.');
    if (!abs) return 'Error: that path is outside the workspace.';
    let entries;
    try {
      entries = await fs.readdir(abs, { withFileTypes: true });
    } catch {
      return `Error: can't list ${dir}.`;
    }
    const lines = entries
      .filter((e) => !EXCLUDED_DIRS.has(e.name) && !e.isSymbolicLink())
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, 200)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    return lines.length ? lines.join('\n') : '(empty)';
  }

  glob(pattern: string): string {
    const re = globToRegExp(pattern);
    const hits = this.files.filter((f) => re.test(f));
    if (!hits.length) return 'No files match.';
    return truncate(`${hits.slice(0, 200).join('\n')}${hits.length > 200 ? `\n… and ${hits.length - 200} more` : ''}`);
  }

  async grep(pattern: string, pathGlob: string | null): Promise<string> {
    let re: RegExp;
    try {
      re = new RegExp(pattern);
    } catch (err) {
      return `Error: invalid regular expression: ${(err as Error).message}`;
    }
    const scope = pathGlob ? globToRegExp(pathGlob) : null;
    const out: string[] = [];
    for (const file of this.files) {
      if (out.length >= MAX_GREP_MATCHES) break;
      if ((scope && !scope.test(file)) || SECRET_FILE.test(file)) continue;
      const abs = this.resolve(file);
      if (!abs) continue;
      try {
        const stat = await fs.stat(abs);
        if (stat.size > MAX_GREP_FILE_BYTES) continue;
        const lines = (await fs.readFile(abs, 'utf8')).split(/\r?\n/);
        for (let i = 0; i < lines.length && out.length < MAX_GREP_MATCHES; i++) {
          if (re.test(lines[i])) out.push(`${file}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
        }
      } catch {
        // unreadable: skip
      }
    }
    if (!out.length) return 'No matches.';
    return truncate(out.join('\n') + (out.length >= MAX_GREP_MATCHES ? `\n(stopped at ${MAX_GREP_MATCHES} matches; narrow the search)` : ''));
  }

  async readFile(file: string, startLine: number | null, endLine: number | null): Promise<string> {
    if (SECRET_FILE.test(file)) return "Error: Codedra doesn't read files that may contain secrets.";
    const abs = this.resolve(file);
    if (!abs) return 'Error: that path is outside the workspace.';
    let text: string;
    try {
      const stat = await fs.stat(abs);
      if (!stat.isFile()) return `Error: ${file} is not a file.`;
      text = await fs.readFile(abs, 'utf8');
    } catch {
      return `Error: can't read ${file}.`;
    }
    const lines = text.split(/\r?\n/);
    const start = Math.max(1, startLine ?? 1);
    const end = Math.min(lines.length, endLine ?? start + MAX_READ_LINES - 1, start + MAX_READ_LINES - 1);
    let body = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n');
    if (body.length > MAX_READ_BYTES) body = `${body.slice(0, MAX_READ_BYTES)}\n… (cut at ${MAX_READ_BYTES} characters)`;
    const more = end < lines.length ? `\n(lines ${start}-${end} of ${lines.length}; ask for more with start_line)` : '';
    return `${file} (${lines.length} lines)\n${body}${more}`;
  }

  /** Absolute path inside the workspace, or null if it escapes it or goes into an excluded folder. */
  private resolve(rel: string): string | null {
    const root = path.resolve(this.root);
    const abs = path.resolve(root, rel);
    const relative = path.relative(root, abs);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
    if (relative.split(path.sep).some((part) => EXCLUDED_DIRS.has(part))) return null;
    return abs;
  }
}

/** `src/**\/*.ts` style globs. A pattern without a slash matches the file name in any folder. */
export function globToRegExp(pattern: string): RegExp {
  let re = '';
  const p = pattern.replace(/^\.\//, '');
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === '*' && p[i + 1] === '*') {
      re += p[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += p[i + 2] === '/' ? 2 : 1;
    } else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else if (ch === '{') {
      const close = p.indexOf('}', i);
      if (close > i) {
        re += `(?:${p.slice(i + 1, close).split(',').map(escape).join('|')})`;
        i = close;
      } else re += '\\{';
    } else re += escape(ch);
  }
  return new RegExp(`^${p.includes('/') ? '' : '(?:.*/)?'}${re}$`);
}

function escape(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function truncate(s: string): string {
  return s.length > MAX_RESULT_CHARS ? `${s.slice(0, MAX_RESULT_CHARS)}\n… (cut; narrow the request)` : s;
}
