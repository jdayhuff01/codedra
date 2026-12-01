// Symbol keys and body hashes (spec §1a).
import { describe, expect, it } from 'vitest';
import { parseSource } from '../src/host/parser/symbolParser';
import { simplePyType } from '../src/host/parser/pyExtractor';
import type { ParsedFile } from '../src/host/parser/types';
import { loadParsers } from './helpers';

async function parse(path: string, code: string): Promise<ParsedFile> {
  const outcome = parseSource(await loadParsers(), path, code);
  if (!outcome.ok) throw new Error(outcome.error);
  return outcome.file;
}

const keys = (f: ParsedFile) => f.functions.map((fn) => fn.key);
const hashOf = (f: ParsedFile, key: string) => f.functions.find((fn) => fn.key === key)!.bodyHash;

describe('JavaScript and TypeScript symbol keys', () => {
  it('keys functions, methods, object members, nested functions and duplicates', async () => {
    const f = await parse(
      'src/a.ts',
      `
      export function outer() { function inner() {} inner(); }
      export class Svc { constructor(private repo: Repo) {} run() {} get value() { return 1; } }
      export const api = { list() {}, create: async () => {} };
      const handle = (req, res) => {};
      module.exports.legacy = function () {};
      function dup() {}
      function dup() {}
      `,
    );
    expect(keys(f)).toEqual(expect.arrayContaining([
      'outer', 'outer.inner', 'Svc.constructor', 'Svc.run', 'Svc.value', 'api.list', 'api.create',
      'handle', 'legacy', 'dup', 'dup~2',
    ]));
  });

  it('keys anonymous route handlers by router-local path and callbacks by caller and position', async () => {
    const f = await parse(
      'src/r.js',
      `
      router.post('/', auth, (req, res) => { save(); });
      router.route('/:id').put(auth, (req, res) => {});
      function start() { queue.process(async (job) => { send(job); }); }
      items.map((x) => x * 2);
      `,
    );
    expect(keys(f)).toEqual(expect.arrayContaining([
      'route(POST /).handler[1]',
      'route(PUT /:id).handler[1]',
      'start',
      'start/queue.process.arg[0]',
    ]));
    // Inline callbacks (map, filter, then...) stay part of their function.
    expect(keys(f).some((k) => k.includes('map'))).toBe(false);
  });

  it('ignores comments and formatting in body_hash, but not code changes', async () => {
    const a = await parse('src/x.ts', 'function f(a: number) { return a + 1; }');
    const b = await parse('src/x.ts', 'function f(a: number) {\n  // add one\n  return a   +   1;\n}');
    const c = await parse('src/x.ts', 'function f(a: number) { return a + 2; }');
    expect(hashOf(a, 'f')).toBe(hashOf(b, 'f'));
    expect(hashOf(a, 'f')).not.toBe(hashOf(c, 'f'));
  });

  it('does not mistake real method names for Object.prototype members', async () => {
    const f = await parse('src/c.ts', 'class A { constructor() {} toString() { return ""; } }');
    const cls = f.classes[0];
    expect(cls.methods['constructor']).toBe('A.constructor');
    expect(cls.methods['toString']).toBe('A.toString');
  });
});

describe('Python symbol keys', () => {
  it('keys functions, methods and nested functions, and ignores docstrings in body_hash', async () => {
    const a = await parse('app/s.py', 'class S:\n    def run(self):\n        def helper():\n            pass\n        return helper()\n');
    expect(keys(a)).toEqual(expect.arrayContaining(['S.run', 'S.run.helper']));
    const b = await parse('app/s.py', 'def f(x):\n    """Adds one."""\n    return x + 1\n');
    const c = await parse('app/s.py', 'def f(x):\n    """Adds one to x."""\n    # comment\n    return x + 1\n');
    expect(hashOf(b, 'f')).toBe(hashOf(c, 'f'));
  });

  it('simplifies type annotations', () => {
    expect(simplePyType('Optional[User]')).toBe('User');
    expect(simplePyType('User | None')).toBe('User');
    expect(simplePyType('Annotated[AsyncSession, Depends(get_db)]')).toBe('AsyncSession');
    expect(simplePyType('httpx.AsyncClient')).toBe('httpx.AsyncClient');
    expect(simplePyType('list[User]')).toBeNull();
  });
});
