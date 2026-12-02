import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { countLines, indexWorkspace } from '../src/host/indexer/fileIndexer';

let root: string;

function write(rel: string, content = 'x\n'): void {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

const paths = async (exclude: string[] = []) =>
  (await indexWorkspace({ root, exclude })).files.map((f) => f.path).sort();

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'flowmap-index-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('indexWorkspace', () => {
  it('records only recognised source files, with forward-slash paths', async () => {
    write('src/app.ts');
    write('src/api/routes.py');
    write('README.md');
    write('logo.png');
    expect(await paths()).toEqual(['src/api/routes.py', 'src/app.ts']);
  });

  it('skips the default excluded folders', async () => {
    write('src/app.ts');
    write('node_modules/express/index.js');
    write('.venv/lib/site.py');
    write('backend/__pycache__/x.py');
    write('dist/bundle.js');
    write('.flowmap/handoffs/x.ts');
    expect(await paths()).toEqual(['src/app.ts']);
  });

  it('respects the root .gitignore and nested .gitignore files', async () => {
    write('.gitignore', 'generated/\n*.gen.ts\n');
    write('src/app.ts');
    write('src/schema.gen.ts');
    write('generated/client.ts');
    write('backend/.gitignore', 'scratch.py\n');
    write('backend/main.py');
    write('backend/scratch.py');
    write('scratch.py'); // Not covered by backend/.gitignore.
    expect(await paths()).toEqual(['backend/main.py', 'scratch.py', 'src/app.ts']);
  });

  it('leaves out what .flowmap/.flowmapignore lists, relative to the workspace root', async () => {
    write('.flowmap/.flowmapignore', '# test apps\nfixtures/\n/scripts/\n*.stories.tsx\n!keep.stories.tsx\n');
    write('src/app.ts');
    write('src/Button.stories.tsx');
    write('src/keep.stories.tsx');
    write('fixtures/express-app/index.js');
    write('scripts/seed.ts');
    write('src/scripts/run.ts'); // `/scripts/` only matches at the root.
    expect(await paths()).toEqual(['src/app.ts', 'src/keep.stories.tsx', 'src/scripts/run.ts']);
  });

  it('applies the user exclude patterns', async () => {
    write('src/app.ts');
    write('scripts/seed.ts');
    write('tests/app.test.ts');
    expect(await paths(['/scripts/', 'tests/'])).toEqual(['src/app.ts']);
  });

  it('marks unsupported languages, declarations, minified and oversized files', async () => {
    write('main.go', 'package main\n');
    write('types.d.ts', 'export {};\n');
    write('vendor.min.js', 'x');
    write('big.ts', 'a'.repeat(2048));
    write('ok.py', 'print(1)\n');
    const { files } = await indexWorkspace({ root, maxFileSizeBytes: 1024 });
    const byPath = Object.fromEntries(files.map((f) => [f.path, f]));
    expect(byPath['main.go']).toMatchObject({ language: 'go', status: 'unsupported' });
    expect(byPath['types.d.ts']).toMatchObject({ status: 'ignored', reason: 'type declarations' });
    expect(byPath['vendor.min.js']).toMatchObject({ status: 'ignored', reason: 'minified' });
    expect(byPath['big.ts']).toMatchObject({ status: 'ignored', reason: 'too large', contentHash: null });
    expect(byPath['ok.py']).toMatchObject({ language: 'python', status: 'pending', lineCount: 1 });
    expect(byPath['ok.py'].contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('collects dependency manifests for framework detection', async () => {
    write('package.json', '{}');
    write('backend/requirements.txt', 'fastapi\n');
    write('backend/requirements-dev.txt', 'pytest\n');
    write('api/pyproject.toml', '');
    write('node_modules/x/package.json', '{}');
    const { manifests } = await indexWorkspace({ root });
    expect(manifests.sort()).toEqual([
      'api/pyproject.toml',
      'backend/requirements-dev.txt',
      'backend/requirements.txt',
      'package.json',
    ]);
  });

  it('stops when cancelled', async () => {
    for (let i = 0; i < 60; i++) write(`src/f${i}.ts`);
    const controller = new AbortController();
    const run = indexWorkspace({ root, signal: controller.signal, onProgress: () => controller.abort() });
    await expect(run).rejects.toThrow('cancelled');
  });
});

describe('countLines', () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  it('counts lines with and without a trailing newline', () => {
    expect(countLines(enc(''))).toBe(0);
    expect(countLines(enc('a'))).toBe(1);
    expect(countLines(enc('a\n'))).toBe(1);
    expect(countLines(enc('a\nb'))).toBe(2);
    expect(countLines(enc('a\r\nb\r\n'))).toBe(2);
  });
});
