// The agent's file tools (Phase 2 spec §3a): read_file, list_dir, glob, grep, write_file, edit_file.
// Every path is relative to the worktree's workspace root and confined to it: `..`, absolute paths and links that
// lead outside are refused, which also means these tools can't read through the dependency links (§1a). Files
// that may hold secrets are never read, written or listed, and anything sent back is scanned for key formats.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { globToRegExp } from '../llm/workspaceTools';
import { runGit } from './git';
import { redactSecrets, type SecretFiles } from './secrets';

export interface ToolOutput {
  content: string;
  isError?: boolean;
}

export const MAX_READ_LINES = 400;
const MAX_READ_FILE_BYTES = 5 * 1024 * 1024;
const MAX_RESULT_CHARS = 30_000;
const MAX_GREP_MATCHES = 100;
const MAX_GREP_FILE_BYTES = 512 * 1024;
const MAX_LIST_ENTRIES = 300;
const MAX_GLOB_RESULTS = 300;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;

/** Dependency and build folders: left out of glob, grep and listings. (`.vscode/` and `.codedra/` are not: they hold settings the agent may need.) */
const SKIPPED_DIRS = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__', 'site-packages', '.mypy_cache', '.pytest_cache', '.tox',
  'dist', 'build', 'out', '.next', '.nuxt', '.expo', 'coverage',
]);

const err = (content: string): ToolOutput => ({ content: `Error: ${content}`, isError: true });
const ok = (content: string): ToolOutput => ({ content });
const posix = (p: string): string => p.split(path.sep).join('/');
const normalize = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

function within(root: string, target: string): boolean {
  const rel = path.relative(normalize(root), normalize(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function truncate(text: string): string {
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n… (cut at ${MAX_RESULT_CHARS} characters; narrow the request)` : text;
}

/** Masks key formats and, if any were found, says so. */
function clean(text: string): string {
  const r = redactSecrets(text);
  return r.count > 0 ? `${r.text}\n(${r.count} secret${r.count === 1 ? '' : 's'} in this output were masked)` : r.text;
}

const isBinary = (buf: Buffer): boolean => buf.subarray(0, 8000).includes(0);

export interface FileToolsOptions {
  /** The worktree's workspace root (absolute). */
  root: string;
  secrets: SecretFiles;
  /** Called after a file is written or edited, with its path relative to `root`. The map re-parses it (§3a). */
  onChange?: (file: string) => void | Promise<void>;
}

export class FileTools {
  private readonly root: string;
  private realRoot: string | null = null;

  constructor(private readonly options: FileToolsOptions) {
    this.root = path.resolve(options.root);
  }

  // ---- reading ----

  async readFile(file: string, startLine?: number | null, endLine?: number | null): Promise<ToolOutput> {
    const target = await this.resolve(file, { forWrite: false });
    if (typeof target !== 'string') return target;
    let buf: Buffer;
    try {
      const stat = await fs.stat(target);
      if (!stat.isFile()) return err(`${file} is not a file.`);
      if (stat.size > MAX_READ_FILE_BYTES) return err(`${file} is too large to read (${Math.round(stat.size / 1024 / 1024)} MB).`);
      buf = await fs.readFile(target);
    } catch {
      return err(`can't read ${file}. It may not exist; use list_dir or glob to find it.`);
    }
    if (isBinary(buf)) return err(`${file} is a binary file.`);

    const lines = buf.toString('utf8').split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop(); // a final newline isn't an extra line
    const start = Math.max(1, Math.floor(startLine ?? 1));
    if (start > Math.max(1, lines.length)) return err(`${file} has only ${lines.length} lines.`);
    const end = Math.min(lines.length, Math.floor(endLine ?? start + MAX_READ_LINES - 1), start + MAX_READ_LINES - 1);
    const body = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n');
    const more = end < lines.length ? `\n(lines ${start}-${end} of ${lines.length}; read more with start_line ${end + 1})` : '';
    return ok(truncate(clean(`${posix(path.relative(this.root, target))} (${lines.length} lines)\n${body}${more}`)));
  }

  async listDir(dir: string): Promise<ToolOutput> {
    const target = await this.resolve(dir || '.', { forWrite: false, allowRoot: true });
    if (typeof target !== 'string') return target;
    let entries;
    try {
      entries = await fs.readdir(target, { withFileTypes: true });
    } catch {
      return err(`can't list ${dir}.`);
    }
    const base = posix(path.relative(this.root, target));
    const shown = entries
      .filter((e) => !e.isSymbolicLink() && !(e.isDirectory() && SKIPPED_DIRS.has(e.name)) && !this.options.secrets.isSecret(base ? `${base}/${e.name}` : e.name))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    const lines = shown.slice(0, MAX_LIST_ENTRIES).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    if (shown.length > MAX_LIST_ENTRIES) lines.push(`… and ${shown.length - MAX_LIST_ENTRIES} more`);
    return ok(lines.length ? lines.join('\n') : '(empty)');
  }

  /** Files git knows about or would add (tracked, plus untracked and not ignored), minus secrets and dependency folders. */
  private async listFiles(): Promise<string[]> {
    const r = await runGit(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: this.root, allowFail: true });
    if (r.code !== 0) return [];
    const seen = new Set<string>();
    for (const f of r.stdout.toString('utf8').split('\0')) {
      if (!f || seen.has(f)) continue;
      if (f.split('/').some((part) => SKIPPED_DIRS.has(part))) continue;
      if (this.options.secrets.isSecret(f)) continue;
      seen.add(f);
    }
    return [...seen].sort();
  }

  async glob(pattern: string): Promise<ToolOutput> {
    if (!pattern.trim()) return err('pattern is required.');
    const re = globToRegExp(pattern);
    const hits = (await this.listFiles()).filter((f) => re.test(f));
    if (hits.length === 0) return ok('No files match.');
    const more = hits.length > MAX_GLOB_RESULTS ? `\n… and ${hits.length - MAX_GLOB_RESULTS} more` : '';
    return ok(truncate(`${hits.slice(0, MAX_GLOB_RESULTS).join('\n')}${more}`));
  }

  async grep(pattern: string, pathGlob?: string | null): Promise<ToolOutput> {
    let re: RegExp;
    try {
      re = new RegExp(pattern);
    } catch (e) {
      return err(`invalid regular expression: ${(e as Error).message}`);
    }
    const scope = pathGlob ? globToRegExp(pathGlob) : null;
    const out: string[] = [];
    for (const file of await this.listFiles()) {
      if (out.length >= MAX_GREP_MATCHES) break;
      if (scope && !scope.test(file)) continue;
      const target = await this.resolve(file, { forWrite: false });
      if (typeof target !== 'string') continue;
      try {
        const stat = await fs.stat(target);
        if (!stat.isFile() || stat.size > MAX_GREP_FILE_BYTES) continue;
        const buf = await fs.readFile(target);
        if (isBinary(buf)) continue;
        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length && out.length < MAX_GREP_MATCHES; i++) {
          if (re.test(lines[i])) out.push(`${file}:${i + 1}: ${lines[i].trim().slice(0, 240)}`);
        }
      } catch {
        // unreadable: skip
      }
    }
    if (out.length === 0) return ok('No matches.');
    const note = out.length >= MAX_GREP_MATCHES ? `\n(stopped at ${MAX_GREP_MATCHES} matches; narrow the search)` : '';
    return ok(truncate(clean(out.join('\n') + note)));
  }

  // ---- writing ----

  async writeFile(file: string, content: string): Promise<ToolOutput> {
    if (typeof content !== 'string') return err('content is required.');
    if (Buffer.byteLength(content) > MAX_WRITE_BYTES) return err(`content is larger than ${MAX_WRITE_BYTES / 1024 / 1024} MB.`);
    const target = await this.resolve(file, { forWrite: true });
    if (typeof target !== 'string') return target;
    let existed = true;
    try {
      const stat = await fs.stat(target);
      if (stat.isDirectory()) return err(`${file} is a folder.`);
    } catch {
      existed = false;
    }
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content);
    } catch (e) {
      return err(`can't write ${file}: ${(e as Error).message}`);
    }
    await this.options.onChange?.(posix(path.relative(this.root, target)));
    const lines = content === '' ? 0 : content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
    return ok(`${existed ? 'Replaced' : 'Created'} ${posix(path.relative(this.root, target))} (${lines} lines).`);
  }

  /**
   * Replaces one exact piece of text. It must appear exactly once, so the agent can't change the wrong place;
   * on zero or several matches the edit is refused and says how many there were.
   */
  async editFile(file: string, oldText: string, newText: string): Promise<ToolOutput> {
    if (typeof oldText !== 'string' || oldText === '') return err('old_text is required.');
    if (typeof newText !== 'string') return err('new_text is required.');
    if (oldText === newText) return err('old_text and new_text are the same.');
    const target = await this.resolve(file, { forWrite: true });
    if (typeof target !== 'string') return target;
    let buf: Buffer;
    try {
      buf = await fs.readFile(target);
    } catch {
      return err(`can't read ${file}. To create a file, use write_file.`);
    }
    if (isBinary(buf)) return err(`${file} is a binary file.`);
    const original = buf.toString('utf8');

    // The model writes line breaks as \n; a file that uses \r\n keeps its own.
    const eol = original.includes('\r\n') ? '\r\n' : '\n';
    const fit = (s: string) => (eol === '\r\n' ? s.replace(/\r?\n/g, '\r\n') : s);
    const needle = fit(oldText);

    const first = original.indexOf(needle);
    if (first === -1) {
      return err(`old_text was not found in ${file}. Copy it exactly from read_file, including spaces and indentation, without the line numbers.`);
    }
    const second = original.indexOf(needle, first + needle.length);
    if (second !== -1) {
      let count = 2;
      for (let at = original.indexOf(needle, second + needle.length); at !== -1; at = original.indexOf(needle, at + needle.length)) count++;
      return err(`old_text appears ${count} times in ${file}. Add more of the lines around it so it matches exactly once.`);
    }

    const updated = original.slice(0, first) + fit(newText) + original.slice(first + needle.length);
    try {
      await fs.writeFile(target, updated);
    } catch (e) {
      return err(`can't write ${file}: ${(e as Error).message}`);
    }
    await this.options.onChange?.(posix(path.relative(this.root, target)));
    const startLine = original.slice(0, first).split('\n').length;
    return ok(`Edited ${posix(path.relative(this.root, target))}: replaced the text at line ${startLine}.`);
  }

  // ---- paths ----

  /**
   * An absolute path inside the root, or the error to give the model. Checks the text of the path, then the real
   * location (after links), so a junction to the user's `node_modules` or a symlink out of the tree is refused.
   */
  private async resolve(file: string, opts: { forWrite: boolean; allowRoot?: boolean }): Promise<string | ToolOutput> {
    if (typeof file !== 'string' || file.trim() === '') return err('path is required.');
    if (file.includes('\0')) return err('that path is not valid.');
    if (path.isAbsolute(file) || /^[a-zA-Z]:/.test(file)) return err('paths must be relative to the workspace root, not absolute.');
    const target = path.resolve(this.root, file);
    if (!within(this.root, target)) return err('that path is outside the workspace.');
    const rel = posix(path.relative(this.root, target));
    if (rel === '') return opts.allowRoot ? target : err('path is required.');
    if (rel.split('/').includes('.git')) return err("Codedra doesn't read or change git's own files.");
    if (this.options.secrets.isSecret(rel)) {
      return err(`${rel} may hold secrets, so Codedra doesn't ${opts.forWrite ? 'write' : 'read'} it. If it needs a change, ask the user to make it.`);
    }

    // Real location: for a file that doesn't exist yet, the nearest folder that does.
    this.realRoot ??= await fs.realpath(this.root);
    let probe = target;
    for (;;) {
      try {
        const real = await fs.realpath(probe);
        if (!within(this.realRoot, real)) return err('that path leads outside the workspace (through a link), so Codedra will not use it.');
        break;
      } catch {
        const parent = path.dirname(probe);
        if (parent === probe || !within(this.root, parent)) break;
        probe = parent;
      }
    }
    return target;
  }
}
