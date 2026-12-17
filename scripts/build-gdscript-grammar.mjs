// Builds grammars/tree-sitter-gdscript.wasm, the grammar for Godot's GDScript.
// Unlike the other grammars, the npm package ships no prebuilt .wasm, so it's compiled here with the
// tree-sitter CLI. The first run downloads a compiler (wasi-sdk, about 600 MB) into the user's
// tree-sitter cache folder; Docker or Emscripten aren't needed.
// Usage: node scripts/build-gdscript-grammar.mjs
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const PACKAGE = 'tree-sitter-gdscript@6.1.0';
// 0.25 and older need Docker or Emscripten to build a .wasm; 0.27 fetches its own compiler.
const CLI = 'tree-sitter-cli@0.27.3';

const outDir = path.resolve('grammars');
mkdirSync(outDir, { recursive: true });
const work = mkdtempSync(path.join(tmpdir(), 'codedra-gdscript-'));
const shell = process.platform === 'win32';
const npm = shell ? 'npm.cmd' : 'npm';
const npx = shell ? 'npx.cmd' : 'npx';
try {
  const tarball = execFileSync(npm, ['pack', PACKAGE, '--silent'], { cwd: work, shell }).toString().trim().split(/\r?\n/).pop();
  execFileSync('tar', ['-xzf', tarball], { cwd: work });
  const source = path.join(work, 'package');
  execFileSync(npx, ['--yes', CLI, 'build', '--wasm', '-o', 'tree-sitter-gdscript.wasm'], { cwd: source, shell, stdio: 'inherit' });
  copyFileSync(path.join(source, 'tree-sitter-gdscript.wasm'), path.join(outDir, 'tree-sitter-gdscript.wasm'));
  console.log(`${PACKAGE} -> grammars/tree-sitter-gdscript.wasm`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
