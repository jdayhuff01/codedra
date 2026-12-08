// Projects mapped under the old name keep their app brief and ignore rules.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { moveLegacyFolder } from '../src/host/legacyFolder';

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const make = () => {
  dir = mkdtempSync(path.join(tmpdir(), 'codedra-legacy-'));
  return dir;
};

describe('the old .flowmap folder', () => {
  it('becomes .codedra, with its ignore file renamed', () => {
    const root = make();
    mkdirSync(path.join(root, '.flowmap'));
    writeFileSync(path.join(root, '.flowmap', 'app-brief.md'), '# Brief');
    writeFileSync(path.join(root, '.flowmap', '.flowmapignore'), 'scripts/');
    expect(moveLegacyFolder(root)).toBe(true);
    expect(existsSync(path.join(root, '.flowmap'))).toBe(false);
    expect(readFileSync(path.join(root, '.codedra', 'app-brief.md'), 'utf8')).toBe('# Brief');
    expect(readFileSync(path.join(root, '.codedra', '.codedraignore'), 'utf8')).toBe('scripts/');
  });

  it('never overwrites an existing .codedra folder', () => {
    const root = make();
    mkdirSync(path.join(root, '.flowmap'));
    mkdirSync(path.join(root, '.codedra'));
    writeFileSync(path.join(root, '.codedra', 'app-brief.md'), '# New');
    expect(moveLegacyFolder(root)).toBe(false);
    expect(readFileSync(path.join(root, '.codedra', 'app-brief.md'), 'utf8')).toBe('# New');
    expect(existsSync(path.join(root, '.flowmap'))).toBe(true);
  });

  it('does nothing in a project that never had one', () => {
    expect(moveLegacyFolder(make())).toBe(false);
  });
});
