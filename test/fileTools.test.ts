import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileTools } from '../src/host/agent/fileTools';
import { SecretFiles } from '../src/host/agent/secrets';

/** Phase 2 spec §3a: the file tools, their limits and their path rules. */

let scratch: string;
let root: string;
let outside: string;
let changed: string[];
let tools: FileTools;

const write = (file: string, text: string | Buffer): void => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};
const read = (file: string): string => fs.readFileSync(path.join(root, file), 'utf8');
const numbered = (n: number): string => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
// Built from parts so this file doesn't contain what looks like a real key.
const FAKE_KEY = ['sk-ant-api03-', 'Z'.repeat(40)].join('');

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codedra-ft-')));
  root = path.join(scratch, 'work');
  outside = path.join(scratch, 'user-deps');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(outside, 'dep'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'dep', 'index.js'), 'module.exports = "real dependency";\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  write('.gitignore', 'node_modules/\ndist/\n.env\n');
  write('src/app.ts', 'export const a = 1;\nexport const b = 2;\n');
  write('src/util.ts', 'export function add(x: number, y: number) {\n  return x + y;\n}\n');
  write('README.md', '# App\n');
  write('.env', `API_KEY=${FAKE_KEY}\nPASSWORD=hunter2\n`);
  write('dist/bundle.js', 'var password = 1;\n');
  // The worktree's link to the user's installed dependencies.
  fs.symlinkSync(outside, path.join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  changed = [];
  tools = new FileTools({ root, secrets: new SecretFiles(['private/']), onChange: (f) => void changed.push(f) });
});

afterEach(() => {
  // Remove the link itself first, so removing the scratch folder can't reach into the "user's" folder.
  fs.unlinkSync(path.join(root, 'node_modules'));
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('read_file', () => {
  it('returns numbered lines and the file length', async () => {
    const r = await tools.readFile('src/app.ts');
    expect(r.isError).toBeUndefined();
    expect(r.content).toBe('src/app.ts (2 lines)\n1: export const a = 1;\n2: export const b = 2;');
  });

  it('reads at most 400 lines a call and says how to continue', async () => {
    write('big.txt', numbered(1000));
    const first = await tools.readFile('big.txt');
    expect(first.content).toContain('1: line 1\n');
    expect(first.content).toContain('400: line 400');
    expect(first.content).not.toContain('401: line 401');
    expect(first.content).toContain('read more with start_line 401');
    const next = await tools.readFile('big.txt', 401, 5000);
    expect(next.content).toContain('401: line 401');
    expect(next.content).toContain('800: line 800');
    expect(next.content).not.toContain('801:');
    expect((await tools.readFile('big.txt', 990, 995)).content).toContain('995: line 995');
    expect((await tools.readFile('big.txt', 2000)).isError).toBe(true);
  });

  it('handles CRLF files', async () => {
    write('win.txt', 'a\r\nb\r\n');
    expect((await tools.readFile('win.txt')).content).toBe('win.txt (2 lines)\n1: a\n2: b');
  });

  it('refuses binary files, folders and missing files with a useful message', async () => {
    write('logo.bin', Buffer.from([0, 1, 2, 0, 255]));
    expect((await tools.readFile('logo.bin')).content).toMatch(/binary/);
    expect((await tools.readFile('src')).content).toMatch(/not a file/);
    expect((await tools.readFile('nope.ts')).content).toMatch(/list_dir or glob/);
  });

  it('never reads files that may hold secrets, fixed list or the user\'s own', async () => {
    write('private/notes.txt', 'private\n');
    const env = await tools.readFile('.env');
    expect(env.isError).toBe(true);
    expect(env.content).toMatch(/may hold secrets/);
    expect(env.content).not.toContain('hunter2');
    expect((await tools.readFile('private/notes.txt')).isError).toBe(true);
    write('config/server.pem', 'x\n');
    expect((await tools.readFile('config/server.pem')).isError).toBe(true);
  });

  it('masks key formats inside ordinary files', async () => {
    write('src/config.ts', `const client = new Client("${FAKE_KEY}");\n`);
    const r = await tools.readFile('src/config.ts');
    expect(r.content).toContain('[redacted secret]');
    expect(r.content).not.toContain(FAKE_KEY);
    expect(r.content).toContain('(1 secret in this output were masked)');
  });

  it.each([
    ['../outside.txt', /outside the workspace/],
    ['src/../../outside.txt', /outside the workspace/],
    ['/etc/passwd', /relative/],
    ['C:\\Windows\\win.ini', /relative/],
    ['.git/config', /git's own files/],
    ['src/.git/config', /git's own files/],
    ['', /required/],
  ])('refuses the path %j', async (file, why) => {
    const r = await tools.readFile(file);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(why);
  });

  it('cannot read through the link to the user\'s dependencies', async () => {
    const r = await tools.readFile('node_modules/dep/index.js');
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/link/);
    expect(r.content).not.toContain('real dependency');
  });

  it('refuses a symlink inside the folder that leads outside it', async () => {
    fs.writeFileSync(path.join(outside, 'secret-notes.txt'), 'outside data\n');
    try {
      fs.symlinkSync(path.join(outside, 'secret-notes.txt'), path.join(root, 'link.txt'), 'file');
    } catch {
      return; // creating a file symlink needs developer mode on Windows; the junction cases above cover the rule
    }
    const r = await tools.readFile('link.txt');
    expect(r.isError).toBe(true);
    expect(r.content).not.toContain('outside data');
    fs.unlinkSync(path.join(root, 'link.txt'));
  });
});

describe('list_dir', () => {
  it('lists folders first, and hides secrets, dependency folders and links', async () => {
    write('private/x.txt', 'x\n');
    write('server.key', 'k\n');
    const r = await tools.listDir('.');
    const names = r.content.split('\n');
    expect(names).toContain('src/');
    expect(names).toContain('README.md');
    expect(names.indexOf('src/')).toBeLessThan(names.indexOf('README.md'));
    for (const hidden of ['.env', 'server.key', 'node_modules/', 'node_modules', 'dist/']) expect(names).not.toContain(hidden);
    expect((await tools.listDir('src')).content).toBe('app.ts\nutil.ts');
  });

  it('lists nothing inside a secret folder', async () => {
    write('.aws/credentials', 'x\n');
    expect((await tools.listDir('.aws')).isError).toBe(true);
  });
});

describe('glob and grep', () => {
  it('glob finds tracked and untracked files, but not ignored files, secrets or dependency folders', async () => {
    const r = await tools.glob('**/*');
    const files = r.content.split('\n');
    expect(files).toEqual(expect.arrayContaining(['src/app.ts', 'src/util.ts', 'README.md', '.gitignore']));
    for (const hidden of ['.env', 'dist/bundle.js', 'node_modules/dep/index.js']) expect(files).not.toContain(hidden);
    expect((await tools.glob('src/*.ts')).content).toBe('src/app.ts\nsrc/util.ts');
    expect((await tools.glob('*.nothing')).content).toBe('No files match.');
  });

  it('grep finds matches with file and line, and honours the path glob', async () => {
    const r = await tools.grep('export const', null);
    expect(r.content).toBe('src/app.ts:1: export const a = 1;\nsrc/app.ts:2: export const b = 2;');
    expect((await tools.grep('return', 'src/*.ts')).content).toBe('src/util.ts:2: return x + y;');
    expect((await tools.grep('zzz', null)).content).toBe('No matches.');
    expect((await tools.grep('(', null)).isError).toBe(true);
  });

  it('grep never searches secret files, ignored folders or the dependency link', async () => {
    const r = await tools.grep('hunter2|password|real dependency', null);
    expect(r.content).toBe('No matches.');
  });

  it('grep masks key formats and skips binary files', async () => {
    write('src/keys.ts', `const k = "${FAKE_KEY}";\n`);
    write('data.bin', Buffer.concat([Buffer.from([0]), Buffer.from('const k')]));
    const r = await tools.grep('const k', null);
    expect(r.content).toContain('src/keys.ts:1: const k = "[redacted secret]"');
    expect(r.content).not.toContain(FAKE_KEY);
    expect(r.content).not.toContain('data.bin');
  });
});

describe('write_file', () => {
  it('creates a file and the folders above it, and tells the map', async () => {
    const r = await tools.writeFile('src/new/deep/thing.ts', 'export const t = 1;\n');
    expect(r.content).toBe('Created src/new/deep/thing.ts (1 lines).');
    expect(read('src/new/deep/thing.ts')).toBe('export const t = 1;\n');
    expect(changed).toEqual(['src/new/deep/thing.ts']);
  });

  it('replaces the whole file', async () => {
    const r = await tools.writeFile('src/app.ts', 'export const only = 1;\n');
    expect(r.content).toMatch(/^Replaced src\/app.ts/);
    expect(read('src/app.ts')).toBe('export const only = 1;\n');
  });

  it.each([
    ['.env', /may hold secrets/],
    ['config/id_rsa', /may hold secrets/],
    ['private/data.txt', /may hold secrets/],
    ['../escape.txt', /outside the workspace/],
    ['/tmp/escape.txt', /relative/],
    ['.git/hooks/pre-commit', /git's own files/],
    ['src', /folder/],
  ])('refuses %s', async (file, why) => {
    const r = await tools.writeFile(file, 'x\n');
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(why);
    expect(changed).toEqual([]);
  });

  it('refuses to write through the link, and leaves the user\'s folder alone', async () => {
    const r = await tools.writeFile('node_modules/dep/index.js', 'tampered\n');
    expect(r.isError).toBe(true);
    expect(fs.readFileSync(path.join(outside, 'dep', 'index.js'), 'utf8')).toBe('module.exports = "real dependency";\n');
    const r2 = await tools.writeFile('node_modules/new-package/index.js', 'x\n');
    expect(r2.isError).toBe(true);
    expect(fs.existsSync(path.join(outside, 'new-package'))).toBe(false);
  });

  it('refuses very large content', async () => {
    expect((await tools.writeFile('big.txt', 'x'.repeat(3 * 1024 * 1024))).isError).toBe(true);
  });
});

describe('edit_file', () => {
  it('replaces text that appears exactly once', async () => {
    const r = await tools.editFile('src/util.ts', 'return x + y;', 'return x + y + 1;');
    expect(r.isError).toBeUndefined();
    expect(r.content).toBe('Edited src/util.ts: replaced the text at line 2.');
    expect(read('src/util.ts')).toContain('return x + y + 1;');
    expect(changed).toEqual(['src/util.ts']);
  });

  it('refuses when the text is not found, and says how to fix it', async () => {
    const r = await tools.editFile('src/util.ts', 'return x - y;', 'nope');
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/not found/);
    expect(r.content).toMatch(/without the line numbers/);
    expect(changed).toEqual([]);
  });

  it('refuses when the text appears more than once, and gives the number', async () => {
    write('dup.ts', 'x = 1;\ny = 2;\nx = 1;\nz = 3;\nx = 1;\n');
    const r = await tools.editFile('dup.ts', 'x = 1;', 'x = 9;');
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/appears 3 times/);
    expect(read('dup.ts')).toBe('x = 1;\ny = 2;\nx = 1;\nz = 3;\nx = 1;\n');
    // With enough context around it, it matches once.
    expect((await tools.editFile('dup.ts', 'y = 2;\nx = 1;', 'y = 2;\nx = 9;')).isError).toBeUndefined();
    expect(read('dup.ts')).toBe('x = 1;\ny = 2;\nx = 9;\nz = 3;\nx = 1;\n');
  });

  it('keeps a CRLF file\'s line endings when the model writes plain line breaks', async () => {
    write('win.ts', 'one\r\ntwo\r\nthree\r\n');
    const r = await tools.editFile('win.ts', 'one\ntwo', 'one\nTWO\nTWO-B');
    expect(r.isError).toBeUndefined();
    expect(read('win.ts')).toBe('one\r\nTWO\r\nTWO-B\r\nthree\r\n');
  });

  it.each([
    ['', 'x', /old_text is required/],
    ['export const a = 1;', 'export const a = 1;', /the same/],
  ])('refuses a bad request (%j)', async (oldText, newText, why) => {
    const r = await tools.editFile('src/app.ts', oldText, newText);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(why);
  });

  it('refuses secret files, missing files, binary files and links', async () => {
    expect((await tools.editFile('.env', 'PASSWORD=hunter2', 'PASSWORD=x')).content).toMatch(/may hold secrets/);
    expect(read('.env')).toContain('hunter2');
    expect((await tools.editFile('missing.ts', 'a', 'b')).content).toMatch(/write_file/);
    write('b.bin', Buffer.from([0, 1, 2]));
    expect((await tools.editFile('b.bin', 'a', 'b')).content).toMatch(/binary/);
    expect((await tools.editFile('node_modules/dep/index.js', 'real', 'fake')).isError).toBe(true);
    expect(fs.readFileSync(path.join(outside, 'dep', 'index.js'), 'utf8')).toContain('real dependency');
  });
});
