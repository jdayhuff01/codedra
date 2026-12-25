// Writes THIRD_PARTY_NOTICES.md: the license of every package bundled into or shipped with the
// extension, copied from each package's own LICENSE file. Run after changing dependencies:
//   node scripts/third-party-notices.mjs [folder holding the grammar packages' LICENSE files]
// The grammar .wasm files aren't in node_modules; pass a folder with <name>/package/LICENSE for each
// (unpacked with `npm pack tree-sitter-javascript@<version>`), or their entries keep the existing text.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

/** Bundled into dist/extension.js or dist/webview.js, or shipped in node_modules/. */
const PACKAGES = [
  'web-tree-sitter',
  'node-sqlite3-wasm',
  'react',
  'react-dom',
  'scheduler',
  'react-compiler-runtime',
  '@xyflow/react',
  '@xyflow/system',
  'zustand',
  'classcat',
  'd3-color',
  'd3-dispatch',
  'd3-drag',
  'd3-ease',
  'd3-interpolate',
  'd3-selection',
  'd3-timer',
  'd3-transition',
  'd3-zoom',
  'elkjs',
  'ignore',
  '@anthropic-ai/sdk',
  '@opentelemetry/api',
  '@stablelib/base64',
  'fast-sha256',
  'standardwebhooks',
  '@modelcontextprotocol/server',
  '@modelcontextprotocol/core',
  '@modelcontextprotocol/node',
  'zod',
  'hono',
  '@hono/node-server',
];

const GRAMMARS = [
  { name: 'tree-sitter-javascript', version: '0.25.0', files: 'tree-sitter-javascript.wasm' },
  { name: 'tree-sitter-typescript', version: '0.23.2', files: 'tree-sitter-typescript.wasm, tree-sitter-tsx.wasm' },
  { name: 'tree-sitter-python', version: '0.25.0', files: 'tree-sitter-python.wasm' },
  // Built from source by scripts/build-gdscript-grammar.mjs: the package ships no .wasm.
  {
    name: 'tree-sitter-gdscript',
    version: '6.1.0',
    files: 'tree-sitter-gdscript.wasm',
    url: 'https://github.com/PrestonKnopp/tree-sitter-gdscript',
  },
];

/**
 * Copied into @modelcontextprotocol/server's own files, so they aren't in node_modules. Their licenses
 * are kept in scripts/licenses/, copied from each published package.
 */
const VENDORED = [
  { name: 'ajv', license: 'MIT', url: 'https://github.com/ajv-validator/ajv' },
  { name: 'ajv-formats', license: 'MIT', url: 'https://github.com/ajv-validator/ajv-formats' },
  { name: 'content-type', license: 'MIT', url: 'https://github.com/jshttp/content-type' },
  { name: 'fast-deep-equal', license: 'MIT', url: 'https://github.com/epoberezkin/fast-deep-equal' },
  { name: 'fast-uri', license: 'BSD-3-Clause', url: 'https://github.com/fastify/fast-uri' },
  { name: 'json-schema-traverse', license: 'MIT', url: 'https://github.com/epoberezkin/json-schema-traverse' },
];

/** Packages published without a LICENSE file: the package whose license text they share. */
const LICENSE_FROM = { 'react-compiler-runtime': 'react' };

/** Extra words a license asks for, beyond its text. */
const NOTES = {
  'react-compiler-runtime': 'Published from the React repository (https://github.com/facebook/react) without its own LICENSE file; the React license below applies.',
  elkjs:
    'Used under the Eclipse Public License 2.0 (elkjs is dual-licensed EPL-2.0 OR GPL-3.0-or-later), unmodified. Its source code is available at https://github.com/kieler/elkjs.',
};

function licenseText(dir) {
  const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(-mit)?(\.(md|txt))?$/i.test(f));
  return file ? readFileSync(path.join(dir, file), 'utf8').trim() : null;
}

/**
 * Licenses kept in scripts/licenses/ for packages published without one, copied from their source
 * repository (standardwebhooks: github.com/standard-webhooks/standard-webhooks, libraries/LICENSE).
 */
function keptLicense(name) {
  const file = path.join('scripts', 'licenses', `${name.replace('/', '__')}.LICENSE`);
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
}

function repoUrl(pkg) {
  const r = pkg.repository;
  const url = typeof r === 'string' ? r : r?.url;
  if (!url) return pkg.homepage ?? null;
  const clean = url.replace(/^git\+/, '').replace(/\.git$/, '').replace(/^git:\/\//, 'https://').replace(/^github:/, 'https://github.com/');
  // `owner/repo` shorthand means GitHub.
  return /^[\w.-]+\/[\w.-]+$/.test(clean) ? `https://github.com/${clean}` : clean;
}

const grammarDir = process.argv[2];
const sections = [];
for (const name of PACKAGES) {
  const dir = path.join('node_modules', name);
  const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const text = licenseText(dir) ?? keptLicense(name) ?? (LICENSE_FROM[name] ? licenseText(path.join('node_modules', LICENSE_FROM[name])) : null);
  if (!text) throw new Error(`${name}: no LICENSE file found`);
  sections.push({ title: `${name} ${pkg.version}`, license: pkg.license, url: repoUrl(pkg), note: NOTES[name], text });
}
for (const v of VENDORED) {
  const text = keptLicense(v.name);
  if (!text) throw new Error(`${v.name}: no license kept in scripts/licenses/`);
  sections.push({ title: v.name, license: v.license, url: v.url, note: 'Included in @modelcontextprotocol/server.', text });
}
const previous = existsSync('THIRD_PARTY_NOTICES.md') ? readFileSync('THIRD_PARTY_NOTICES.md', 'utf8') : '';
for (const g of GRAMMARS) {
  const file = grammarDir && path.join(grammarDir, `${g.name}-${g.version}`, 'package', 'LICENSE');
  let text = file && existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
  if (!text) {
    const m = previous.match(new RegExp(`## ${g.name} ${g.version.replace(/\./g, '\\.')}[\\s\\S]*?\`\`\`text\\n([\\s\\S]*?)\\n\`\`\``));
    text = m?.[1] ?? null;
  }
  if (!text) throw new Error(`${g.name}: pass the folder holding its unpacked npm package`);
  sections.push({ title: `${g.name} ${g.version}`, license: 'MIT', url: g.url ?? `https://github.com/tree-sitter/${g.name}`, note: `Shipped as ${g.files} (compiled grammar).`, text });
}

const out = [
  '# Third-party notices',
  '',
  'Codedra is MIT licensed (see LICENSE). It includes the following third-party software, under their own licenses.',
  '',
  ...sections.flatMap((s) => [
    `## ${s.title}`,
    '',
    `License: ${s.license}${s.url ? ` · ${s.url}` : ''}`,
    ...(s.note ? ['', s.note] : []),
    '',
    '```text',
    s.text,
    '```',
    '',
  ]),
];
writeFileSync('THIRD_PARTY_NOTICES.md', out.join('\n'));
console.log(`THIRD_PARTY_NOTICES.md: ${sections.length} packages`);
