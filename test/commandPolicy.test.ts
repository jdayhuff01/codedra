import { describe, expect, it } from 'vitest';
import { classifyCommand, isAllowedWithoutAsking, isReadOnlyCommand, parseCommand } from '../src/host/agent/commandPolicy';

/** Phase 2 spec §4: a table of commands and their expected class. */

const readOnly = [
  'ls',
  'ls -la src',
  'dir',
  'cat src/app.ts',
  'type src\\app.ts',
  'head -n 20 README.md',
  'tail -n 50 server.log',
  'wc -l src/a.ts src/b.ts',
  'rg "TODO" src',
  'grep -rn "fetch(" --include=*.ts .',
  'git status',
  'git status --short',
  'git diff HEAD~1',
  'git diff --stat',
  'git log --oneline -20',
  'git show HEAD:src/app.ts',
  'git blame src/app.ts',
  'git --no-pager log -5',
  'git -C web status',
  'node --version',
  'python --version',
  'Get-ChildItem -Recurse src',
  'Get-Content src\\app.ts',
  'Select-String -Pattern "foo" -Path src\\*.ts',
  'find . -name "*.ts" -not -path "./node_modules/*"',
  'cd web && ls',
  'ls && git status',
  'git log --oneline | head -5',
  'rg foo src 2>&1',
  'ls > /dev/null',
  'ls 2>/dev/null',
  'grep -r "a;b" src', // a semicolon inside quotes is not an operator
];

const alwaysAsks: [string, RegExp][] = [
  ['rm -rf dist', /deletes/],
  ['del old.txt', /deletes/],
  ['Remove-Item -Recurse build', /deletes/],
  ['git clean -fd', /deletes/],
  ['npm install', /installs packages/],
  ['npm i left-pad', /installs packages/],
  ['npm ci', /installs packages/],
  ['pnpm add react', /installs packages/],
  ['yarn', /installs packages/],
  ['pip install requests', /installs packages/],
  ['python -m pip install requests', /installs packages/],
  ['uv add httpx', /installs packages/],
  ['poetry add httpx', /installs packages/],
  ['npx -y create-react-app x', /downloads/],
  ['curl https://example.com', /network/],
  ['wget https://example.com/a.zip', /network/],
  ['Invoke-WebRequest https://example.com', /network/],
  ['git push origin main', /network/],
  ['git fetch', /network/],
  ['git pull', /network/],
  ['git commit -m "x"', /history/],
  ['git reset --hard HEAD~1', /history/],
  ['git checkout main', /history/],
  ['git rebase main', /history/],
  ['git stash', /history/],
  ['git -c core.pager=evil log', /configured/],
  ['git diff --output=out.patch', /write a file/],
  ['sudo ls', /elevated/],
  ['Start-Process cmd -Verb RunAs', /elevated/],
  ['find . -delete', /find -delete/],
  ['find . -name "*.log" -exec rm {} ;', /find -exec/],
  ['rg --pre ./filter foo', /another program/],
  // substitution and redirection hide what runs
  ['ls $(whoami)', /substitution/],
  ['echo `id`', /substitution/],
  ['echo hi > out.txt', /file/],
  ['echo hi >> out.txt', /file/],
  ['cat a.txt > b.txt', /file/],
  ['diff <(ls a) <(ls b)', /substitution/],
  // secret files
  ['cat .env', /secrets/],
  ['cat ./config/.env.local', /secrets/],
  ['type server.pem', /secrets/],
  ['rg password ~/.ssh/config', /secrets/],
  ['grep KEY .env*', /secrets/],
  ['node app.js --env-file=.env', /secrets/],
  // one bad part spoils the whole command
  ['ls; rm x', /deletes/],
  ['git status && curl https://example.com', /network/],
];

describe('read-only commands run without asking', () => {
  it.each(readOnly)('%s', (command) => {
    const c = classifyCommand(command);
    expect(c.level, JSON.stringify(c)).toBe('read_only');
    expect(isReadOnlyCommand(command)).toBe(true);
    expect(isAllowedWithoutAsking(command, [])).toBe(true);
  });
});

describe('commands that ask every time', () => {
  it.each(alwaysAsks)('%s', (command, why) => {
    const c = classifyCommand(command);
    expect(c.level, JSON.stringify(c)).toBe('ask_always');
    expect(c.reason).toMatch(why);
    // "Always allow" is never offered, and a remembered prefix can't unlock them.
    expect(c.rememberable).toBe(false);
    expect(c.prefixes).toEqual([]);
    expect(isReadOnlyCommand(command)).toBe(false);
    expect(isAllowedWithoutAsking(command, [command, command.split(' ')[0], command.split(' ').slice(0, 2).join(' ')])).toBe(false);
  });
});

describe('everything else asks, and can be remembered by prefix', () => {
  it.each([
    ['npm test', ['npm test']],
    ['npm test -- --watch=false', ['npm test']],
    ['npm run build', ['npm run build']],
    ['npm run lint -- --fix', ['npm run lint']],
    ['pnpm test', ['pnpm test']],
    ['pytest -x tests/', ['pytest']],
    ['python -m pytest tests', ['python -m pytest']],
    ['python scripts/seed.py', ['python scripts/seed.py']],
    ['node scripts/check.js', ['node scripts/check.js']],
    ['tsc --noEmit -p .', ['tsc']],
    ['npx tsc --noEmit', ['npx tsc']],
    ['cargo test', ['cargo test']],
    ['go test ./...', ['go test']],
    ['make build', ['make build']],
    ['vitest run', ['vitest']],
    ['./scripts/build.sh', ['./scripts/build.sh']],
    ['git add -A', ['git add']],
    ['git status && npm test', ['npm test']],
    ['npm test && npm run lint', ['npm test', 'npm run lint']],
  ])('%s', (command, prefixes) => {
    const c = classifyCommand(command);
    expect(c.level, JSON.stringify(c)).toBe('ask');
    expect(c.rememberable).toBe(true);
    expect(c.prefixes).toEqual(prefixes);
    expect(c.reason).not.toBe('');
    expect(isAllowedWithoutAsking(command, prefixes)).toBe(true);
    expect(isAllowedWithoutAsking(command, [])).toBe(false);
  });

  it.each([
    'bash -c "ls"',
    'sh script.sh',
    'powershell -Command "Get-Date"',
    'cmd /c dir',
    'env FOO=1 npm test',
    'FOO=1 npm test',
    'xargs echo',
    'ls | xargs rm', // runs a command it can't see; asks, and is never remembered
    'python -c "print(1)"',
    'node -e "1"',
    'python',
    'Invoke-Expression "ls"',
  ])('%s asks but cannot be remembered', (command) => {
    const c = classifyCommand(command);
    expect(c.level, JSON.stringify(c)).toBe('ask');
    expect(c.rememberable).toBe(false);
    expect(c.prefixes).toEqual([]);
  });

  it('asks about an empty command', () => {
    expect(classifyCommand('   ').level).toBe('ask');
    expect(classifyCommand('').rememberable).toBe(false);
  });
});

describe('remembered prefixes', () => {
  it('match word by word, never as text', () => {
    expect(isAllowedWithoutAsking('npm testament', ['npm test'])).toBe(false);
    expect(isAllowedWithoutAsking('npm test', ['npm tes'])).toBe(false);
    expect(isAllowedWithoutAsking('npm run build', ['npm test'])).toBe(false);
    expect(isAllowedWithoutAsking('npm run build', ['npm run build'])).toBe(true);
  });

  it('cover every part of a compound command', () => {
    expect(isAllowedWithoutAsking('npm test && npm run lint', ['npm test'])).toBe(false);
    expect(isAllowedWithoutAsking('npm test && npm run lint', ['npm test', 'npm run lint'])).toBe(true);
    expect(isAllowedWithoutAsking('npm test && rm -rf dist', ['npm test'])).toBe(false);
    expect(isAllowedWithoutAsking('npm test; curl https://example.com', ['npm test', 'curl'])).toBe(false);
  });

  it('never unlock substitution, redirects or secret files', () => {
    expect(isAllowedWithoutAsking('npm test $(evil)', ['npm test'])).toBe(false);
    expect(isAllowedWithoutAsking('npm test > out.txt', ['npm test'])).toBe(false);
    expect(isAllowedWithoutAsking('npm test --env-file=.env', ['npm test'])).toBe(false);
    expect(isAllowedWithoutAsking('npm test > /dev/null 2>&1', ['npm test'])).toBe(true);
  });

  it('use the user\'s own secret patterns', () => {
    const isSecret = (f: string) => f.endsWith('.vault');
    expect(classifyCommand('cat notes.vault', isSecret).level).toBe('ask_always');
    expect(classifyCommand('cat notes.txt', isSecret).level).toBe('read_only');
  });
});

describe('reading the command text', () => {
  it('splits at operators but not inside quotes', () => {
    const p = parseCommand('echo "a && b" && ls -la | head; pwd');
    expect(p.segments.map((s) => s.tokens)).toEqual([['echo', 'a && b'], ['ls', '-la'], ['head'], ['pwd']]);
    expect(p.unsafe).toBeNull();
  });

  it('treats single quotes as literal text, so $( inside them is not substitution', () => {
    expect(parseCommand("grep '$(foo)' src").unsafe).toBeNull();
    expect(parseCommand('grep "$(foo)" src').unsafe).toMatch(/substitution/);
  });

  it('ignores the fd number of a redirect', () => {
    expect(parseCommand('ls 2>&1').segments[0].tokens).toEqual(['ls']);
    expect(parseCommand('ls 2>/dev/null').segments[0].tokens).toEqual(['ls']);
  });
});
