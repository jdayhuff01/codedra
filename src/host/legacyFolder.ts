// Codedra was called FlowMap, and kept its shared files in `.flowmap/` (with `.flowmapignore`).
// On activation, a project that still has that folder gets it renamed to `.codedra/`, so the app brief,
// ignore rules and hand-offs carry over.
import { existsSync, renameSync } from 'node:fs';
import * as path from 'node:path';

const OLD_DIR = '.flowmap';
const NEW_DIR = '.codedra';

/** Returns true when it moved the folder. Never overwrites an existing `.codedra/`. */
export function moveLegacyFolder(root: string): boolean {
  const from = path.join(root, OLD_DIR);
  const to = path.join(root, NEW_DIR);
  if (!existsSync(from) || existsSync(to)) return false;
  try {
    renameSync(from, to);
    const oldIgnore = path.join(to, '.flowmapignore');
    const newIgnore = path.join(to, '.codedraignore');
    if (existsSync(oldIgnore) && !existsSync(newIgnore)) renameSync(oldIgnore, newIgnore);
    return true;
  } catch {
    // A locked folder (open in another program) stays where it is; Codedra starts a fresh `.codedra/`.
    return false;
  }
}
