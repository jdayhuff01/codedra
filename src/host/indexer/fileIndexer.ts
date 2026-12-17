// FileIndexer (spec §4): walks the workspace, respects .gitignore files (including nested ones),
// the default excludes, .codedra/.codedraignore and the user's excludes, then hashes and measures
// every source file.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { ignoredReason, languageForPath, PARSER_LANGUAGES } from '../../shared/languages';

/** Folders and files skipped in every workspace, in gitignore syntax. */
export const DEFAULT_EXCLUDES: readonly string[] = [
  '.git/',
  'node_modules/',
  '.venv/',
  'venv/',
  '__pycache__/',
  'site-packages/',
  '.mypy_cache/',
  '.pytest_cache/',
  '.tox/',
  'dist/',
  'build/',
  'out/',
  '.next/',
  '.nuxt/',
  '.expo/',
  'coverage/',
  '.idea/',
  '.vscode/',
  '.codedra/',
  // Godot's editor cache.
  '.godot/',
];

/**
 * Files used to detect frameworks. Collected separately from source files.
 * manage.py identifies Django projects that have no requirements file.
 */
const MANIFEST_NAMES = /^(package\.json|pyproject\.toml|Pipfile|requirements[\w.-]*\.txt|manage\.py|project\.godot)$/i;

export type FileStatus = 'pending' | 'unsupported' | 'ignored';

export interface IndexedFile {
  /** Relative to the workspace root, always with forward slashes. */
  path: string;
  language: string;
  sizeBytes: number;
  lineCount: number;
  contentHash: string | null;
  /** `pending` = will be parsed; `unsupported` = no parser for this language; `ignored` = skipped on purpose. */
  status: FileStatus;
  /** Why an ignored file was skipped. */
  reason: string | null;
}

export interface IndexResult {
  files: IndexedFile[];
  /** Relative paths of package.json, requirements*.txt, pyproject.toml, Pipfile and manage.py files. */
  manifests: string[];
}

export interface IndexOptions {
  root: string;
  /** Extra gitignore-style patterns from the user. */
  exclude?: readonly string[];
  maxFileSizeBytes?: number;
  signal?: AbortSignal;
  /** Called every few files with the number of source files found so far. */
  onProgress?: (filesFound: number) => void;
}

interface IgnoreLayer {
  /** Directory the patterns are relative to, relative to the root ('' for the root). */
  base: string;
  matcher: Ignore;
}

const DEFAULT_MAX_FILE_SIZE = 512 * 1024;
const PROGRESS_EVERY = 25;

export class IndexCancelledError extends Error {
  constructor() {
    super('Indexing was cancelled');
  }
}

export async function indexWorkspace(options: IndexOptions): Promise<IndexResult> {
  const root = path.resolve(options.root);
  const maxSize = options.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE;
  const files: IndexedFile[] = [];
  const manifests: string[] = [];

  const rootMatcher = ignore()
    .add([...DEFAULT_EXCLUDES])
    .add([...(options.exclude ?? [])])
    .add(await readCodedraIgnore(root));
  const rootLayers: IgnoreLayer[] = [{ base: '', matcher: rootMatcher }];

  const isIgnored = (layers: IgnoreLayer[], relPath: string, isDir: boolean): boolean => {
    for (const layer of layers) {
      const local = layer.base ? relPath.slice(layer.base.length + 1) : relPath;
      if (local && layer.matcher.ignores(isDir ? `${local}/` : local)) return true;
    }
    return false;
  };

  const walk = async (relDir: string, parentLayers: IgnoreLayer[]): Promise<void> => {
    if (options.signal?.aborted) throw new IndexCancelledError();
    const absDir = path.join(root, relDir);
    const layers = await withGitignore(absDir, relDir, parentLayers);

    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return; // Unreadable folder (permissions, deleted mid-walk): skip it.
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue; // Avoids cycles and files outside the workspace.
      if (entry.isDirectory()) {
        if (!isIgnored(layers, relPath, true)) await walk(relPath, layers);
        continue;
      }
      if (!entry.isFile() || isIgnored(layers, relPath, false)) continue;

      if (MANIFEST_NAMES.test(entry.name)) manifests.push(relPath);
      const language = languageForPath(entry.name);
      if (!language) continue;

      files.push(await measureFile(path.join(absDir, entry.name), relPath, language, maxSize));
      if (files.length % PROGRESS_EVERY === 0) {
        if (options.signal?.aborted) throw new IndexCancelledError();
        options.onProgress?.(files.length);
      }
    }
  };

  await walk('', rootLayers);
  options.onProgress?.(files.length);
  return { files, manifests };
}

/**
 * The project's own list of files and folders to leave off the map, in gitignore syntax, relative to
 * the workspace root. Kept in .codedra/ so it can be committed and shared with the team.
 */
export const CODEDRA_IGNORE_PATH = '.codedra/.codedraignore';

async function readCodedraIgnore(root: string): Promise<string> {
  try {
    return await fs.readFile(path.join(root, CODEDRA_IGNORE_PATH), 'utf8');
  } catch {
    return '';
  }
}

async function withGitignore(absDir: string, relDir: string, layers: IgnoreLayer[]): Promise<IgnoreLayer[]> {
  try {
    const text = await fs.readFile(path.join(absDir, '.gitignore'), 'utf8');
    return [...layers, { base: relDir, matcher: ignore().add(text) }];
  } catch {
    return layers;
  }
}

async function measureFile(absPath: string, relPath: string, language: string, maxSize: number): Promise<IndexedFile> {
  const base = { path: relPath, language, contentHash: null, lineCount: 0 };
  const stat = await fs.stat(absPath);
  const skipReason = ignoredReason(relPath) ?? (stat.size > maxSize ? 'too large' : null);
  if (skipReason) {
    return { ...base, sizeBytes: stat.size, status: 'ignored', reason: skipReason };
  }
  const content = await fs.readFile(absPath);
  return {
    ...base,
    sizeBytes: stat.size,
    lineCount: countLines(content),
    contentHash: createHash('sha256').update(content).digest('hex'),
    status: PARSER_LANGUAGES.has(language) ? 'pending' : 'unsupported',
    reason: null,
  };
}

export function countLines(content: Uint8Array): number {
  if (content.length === 0) return 0;
  let lines = 0;
  for (let i = 0; i < content.length; i++) if (content[i] === 0x0a) lines++;
  return content[content.length - 1] === 0x0a ? lines : lines + 1;
}
