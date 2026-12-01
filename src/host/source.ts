// node.getSource: a node's code, read fresh from disk (spec §3b). Never stored in the database.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { SourceSnippet } from '../shared/protocol';
import type { FileLocation } from './store/mapReader';

/** Longest snippet shown in the Inspector. Longer functions are cut, with "Open in editor" for the rest. */
export const MAX_SNIPPET_LINES = 400;

export async function readSnippet(root: string, location: FileLocation): Promise<SourceSnippet | null> {
  const absolute = path.resolve(root, location.filePath);
  // Never read outside the workspace, whatever the database says.
  if (!absolute.startsWith(path.resolve(root) + path.sep)) return null;
  let content: Buffer;
  try {
    content = await fs.readFile(absolute);
  } catch {
    return null;
  }
  const lines = content.toString('utf8').split(/\r?\n/);
  const start = Math.max(1, location.startLine);
  const end = Math.min(lines.length, location.endLine, start + MAX_SNIPPET_LINES - 1);
  return {
    filePath: location.filePath,
    startLine: start,
    endLine: end,
    code: lines.slice(start - 1, end).join('\n'),
    upToDate: location.contentHash === null || createHash('sha256').update(content).digest('hex') === location.contentHash,
  };
}
