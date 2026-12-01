// Reading code for prompts and checking evidence against it. Always confined to the workspace.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

const cache = new Map<string, string[] | null>();

/** Lines of a workspace file (cached for the life of one pass; call `clearCodeCache` between scans). */
export async function fileLines(root: string, file: string): Promise<string[] | null> {
  const abs = path.resolve(root, file);
  const rel = path.relative(path.resolve(root), abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const key = abs;
  if (cache.has(key)) return cache.get(key)!;
  let lines: string[] | null;
  try {
    lines = (await fs.readFile(abs, 'utf8')).split(/\r?\n/);
  } catch {
    lines = null;
  }
  cache.set(key, lines);
  return lines;
}

export function clearCodeCache(): void {
  cache.clear();
}

/** Lines start..end, numbered, cut to `maxLines` with a note. */
export async function numberedRange(root: string, file: string, start: number, end: number, maxLines: number): Promise<string | null> {
  const lines = await fileLines(root, file);
  if (!lines) return null;
  const s = Math.max(1, start);
  const e = Math.min(lines.length, end, s + maxLines - 1);
  const body = lines.slice(s - 1, e).map((l, i) => `${String(s + i).padStart(4)}  ${l}`).join('\n');
  return e < Math.min(lines.length, end) ? `${body}\n      … (${Math.min(lines.length, end) - e} more lines)` : body;
}

/** True if `text` appears on `line` of `file`, give or take `tolerance` lines, ignoring whitespace. */
export async function textNearLine(root: string, file: string, line: number, text: string, tolerance = 2): Promise<boolean> {
  const lines = await fileLines(root, file);
  const needle = squash(text);
  if (!lines || !needle) return false;
  for (let i = Math.max(1, line - tolerance); i <= Math.min(lines.length, line + tolerance); i++) {
    // The text may span a few lines (a call split over lines): look at a small window.
    const window = squash(lines.slice(i - 1, i + 2).join(' '));
    if (window.includes(needle)) return true;
  }
  return false;
}

function squash(s: string): string {
  return s.replace(/\s+/g, '');
}
