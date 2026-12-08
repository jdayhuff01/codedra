// Builds two bundles:
//   dist/extension.js  - the extension host (Node, CommonJS)
//   dist/webview.js    - the React app shown in webview panels (browser), plus dist/webview.css
import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');

// A release starts from an empty dist/, so source maps from development builds aren't packaged.
if (production) rmSync('dist', { recursive: true, force: true });

const common = {
  bundle: true,
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

/** @type {esbuild.BuildOptions} */
const host = {
  ...common,
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  // node-sqlite3-wasm and web-tree-sitter load their .wasm files relative to their own paths,
  // so they stay in node_modules.
  external: ['vscode', 'node-sqlite3-wasm', 'web-tree-sitter'],
};

/** The tree-sitter grammars (grammars/*.wasm) are loaded at runtime from dist/grammars. */
function copyGrammars() {
  mkdirSync('dist/grammars', { recursive: true });
  for (const file of readdirSync('grammars')) {
    if (file.endsWith('.wasm')) copyFileSync(`grammars/${file}`, `dist/grammars/${file}`);
  }
}

/** @type {esbuild.BuildOptions} */
const webview = {
  ...common,
  entryPoints: ['webview/src/main.tsx'],
  outfile: 'dist/webview.js',
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': production ? '"production"' : '"development"' },
};

copyGrammars();

if (watch) {
  for (const options of [host, webview]) {
    const ctx = await esbuild.context(options);
    await ctx.watch();
  }
} else {
  await Promise.all([esbuild.build(host), esbuild.build(webview)]);
}
