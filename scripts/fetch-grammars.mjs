// Refreshes the vendored tree-sitter grammars in grammars/.
// The grammar npm packages build native code on install (node-gyp), which often fails on Windows,
// so instead of installing them we download each package and copy out its prebuilt .wasm file.
// Usage: node scripts/fetch-grammars.mjs
// GDScript's grammar ships no .wasm, so it's built from source: node scripts/build-gdscript-grammar.mjs
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

// Grammar ABI must be supported by the installed web-tree-sitter version.
const GRAMMARS = [
  { pkg: 'tree-sitter-javascript@0.25.0', files: ['tree-sitter-javascript.wasm'] },
  { pkg: 'tree-sitter-typescript@0.23.2', files: ['tree-sitter-typescript.wasm', 'tree-sitter-tsx.wasm'] },
  { pkg: 'tree-sitter-python@0.25.0', files: ['tree-sitter-python.wasm'] },
];

const outDir = path.resolve('grammars');
mkdirSync(outDir, { recursive: true });
const work = mkdtempSync(path.join(tmpdir(), 'codedra-grammars-'));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
try {
  for (const { pkg, files } of GRAMMARS) {
    const tarball = execFileSync(npm, ['pack', pkg, '--silent'], { cwd: work, shell: process.platform === 'win32' })
      .toString()
      .trim()
      .split(/\r?\n/)
      .pop();
    execFileSync('tar', ['-xzf', tarball, '-C', work, ...files.map((f) => `package/${f}`)], { cwd: work });
    for (const file of files) {
      copyFileSync(path.join(work, 'package', file), path.join(outDir, file));
      console.log(`${pkg} -> grammars/${file}`);
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
