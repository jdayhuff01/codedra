// Command permissions (Phase 2 spec §4). Every `run_command` is classified before it runs. The rules are strict:
// anything not recognised asks. Nothing here runs a command; it only reads the text.
import { isFixedSecretPath } from './secrets';

export type CommandLevel =
  /** Only reads: runs without asking. */
  | 'read_only'
  /** Asks. The user may choose "Always allow in this project" (when `rememberable`). */
  | 'ask'
  /** Asks every time, and "Always allow" is never offered. */
  | 'ask_always';

export interface Classification {
  level: CommandLevel;
  /** Why it asks, in words for the approval prompt. Empty for read-only commands. */
  reason: string;
  /** What "Always allow in this project" would save, one command prefix per part that needs approval. */
  prefixes: string[];
  rememberable: boolean;
}

interface Segment {
  tokens: string[];
}

interface Parsed {
  segments: Segment[];
  /** Syntax that can hide what a command does: substitution, redirection to a file. */
  unsafe: string | null;
}

// ---- reading the command ----

/** Redirects that don't write a file: `2>&1`, `>&2`, `> /dev/null`, `> NUL`, `> $null`. */
const HARMLESS_REDIRECT = /^>{1,2}\s*(?:&\d+|&-|(?:\/dev\/null|nul|\$null)(?=[\s;&|)]|$))/i;

/**
 * Splits a command into simple commands at `&&`, `||`, `;`, `|`, `&` and line breaks, and each of those into words,
 * honouring quotes. Flags substitution (`$(...)`, backticks, `<(...)`) and redirection to a file.
 */
export function parseCommand(command: string): Parsed {
  const segments: Segment[] = [];
  let tokens: string[] = [];
  let buf = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  let unsafe: string | null = null;
  const flag = (why: string) => {
    unsafe ??= why;
  };
  const endToken = () => {
    if (inToken) tokens.push(buf);
    buf = '';
    inToken = false;
  };
  const endSegment = () => {
    endToken();
    if (tokens.length > 0) segments.push({ tokens });
    tokens = [];
  };

  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const rest = command.slice(i);
    if (quote === "'") {
      if (c === "'") quote = null;
      else buf += c;
      continue;
    }
    if (c === '`') {
      flag('uses command substitution');
      buf += c;
      continue;
    }
    if (c === '$' && command[i + 1] === '(') {
      flag('uses command substitution');
      buf += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && (command[i + 1] === '"' || command[i + 1] === '\\')) buf += command[++i];
      else buf += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inToken = true;
      continue;
    }
    if (c === '\n' || c === '\r' || c === ';') {
      endSegment();
      continue;
    }
    if (c === '&' || c === '|') {
      if (command[i + 1] === c) i++; // && or ||
      endSegment();
      continue;
    }
    if ((c === '<' || c === '>') && command[i + 1] === '(') {
      flag('uses process substitution');
      continue;
    }
    if (c === '>') {
      // `2>file`: the 2 belongs to the redirect, not to the command's words.
      if (inToken && /^\d$/.test(buf)) {
        buf = '';
        inToken = false;
      }
      const harmless = HARMLESS_REDIRECT.exec(rest);
      if (harmless) {
        i += harmless[0].length - 1;
        continue;
      }
      flag('writes output to a file');
      while (command[i + 1] === '>') i++;
      continue;
    }
    if (/\s/.test(c)) {
      endToken();
      continue;
    }
    buf += c;
    inToken = true;
  }
  endSegment();
  return { segments, unsafe };
}

// ---- the lists ----

const ELEVATED = new Set(['sudo', 'doas', 'su', 'runas', 'pkexec']);
const DELETES = new Set(['rm', 'rmdir', 'rd', 'del', 'erase', 'unlink', 'shred', 'remove-item', 'ri']);
const NETWORK = new Set([
  'curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'ssh', 'scp', 'sftp', 'ftp', 'rsync', 'nc', 'ncat',
  'telnet', 'test-netconnection', 'start-bitstransfer',
]);
const SYSTEM_PACKAGE_MANAGERS = new Set(['apt', 'apt-get', 'brew', 'choco', 'winget', 'scoop', 'yum', 'dnf', 'pacman', 'snap', 'zypper', 'apk']);
const GIT_NETWORK = new Set(['push', 'fetch', 'pull', 'clone', 'ls-remote']);
const GIT_HISTORY = new Set([
  'commit', 'reset', 'checkout', 'rebase', 'merge', 'cherry-pick', 'revert', 'stash', 'switch', 'restore', 'am', 'apply', 'clean',
]);
const GIT_READ_ONLY = new Set(['status', 'diff', 'log', 'show', 'blame']);
const JS_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const JS_INSTALL = new Set([
  'install', 'i', 'add', 'ci', 'remove', 'rm', 'uninstall', 'un', 'update', 'up', 'upgrade', 'link', 'unlink', 'dedupe', 'prune',
  'rebuild', 'create', 'init', 'dlx', 'exec', 'x', 'publish', 'import',
]);
const SHELL_WRAPPERS = new Set([
  'bash', 'sh', 'zsh', 'fish', 'dash', 'cmd', 'powershell', 'pwsh', 'env', 'xargs', 'eval', 'exec', 'nohup', 'time', 'timeout',
  'start', 'wsl', 'source', '.', 'invoke-expression', 'iex', 'invoke-command', 'icm', 'command', 'builtin', 'watch', 'call',
]);
const READ_ONLY_PROGRAMS = new Set([
  'ls', 'dir', 'cat', 'type', 'head', 'tail', 'wc', 'rg', 'grep', 'pwd', 'cd', 'get-childitem', 'gci', 'get-content', 'gc',
  'select-string', 'sls', 'get-location', 'set-location', 'sl',
]);
/** Programs whose first argument is a subcommand, so `npm test` and `npm install` are told apart. */
const SUBCOMMAND_PROGRAMS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'cargo', 'go', 'dotnet', 'make', 'uv', 'poetry', 'git', 'docker', 'gradle', 'mvn', 'deno', 'pip', 'pip3']);
const INTERPRETERS = new Set(['python', 'python3', 'py', 'node', 'deno']);

const baseName = (token: string): string => token.replace(/\\/g, '/').split('/').pop() ?? token;
/** `C:\tools\Git.exe` → `git`. */
const programOf = (token: string): string => baseName(token).toLowerCase().replace(/\.(exe|cmd|bat|ps1|com)$/, '');
const isFlag = (t: string): boolean => t.startsWith('-');

interface SegmentClass {
  level: CommandLevel;
  reason: string;
  prefix: string | null;
}

const readOnly = (): SegmentClass => ({ level: 'read_only', reason: '', prefix: null });
const always = (reason: string): SegmentClass => ({ level: 'ask_always', reason, prefix: null });
const ask = (reason: string, prefix: string | null): SegmentClass => ({ level: 'ask', reason, prefix });

/** Whether a word names a file that may hold secrets, or is `flag=file`. */
function refersToSecret(token: string, isSecret: (file: string) => boolean): boolean {
  const value = token.replace(/^-{1,2}[^=\s]*=/, ''); // `--env-file=.env` → `.env`
  return !isFlag(value) && isSecret(value);
}

function classifySegment(tokens: string[], isSecret: (file: string) => boolean): SegmentClass {
  if (tokens.some((t) => refersToSecret(t, isSecret))) return always('refers to a file that may hold secrets');

  // `NAME=value command`: the command runs with a changed environment; can't be remembered safely.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) return ask('sets environment variables for the command', null);

  const prog = programOf(tokens[0]);
  const args = tokens.slice(1);
  const lowerArgs = args.map((a) => a.toLowerCase());

  if (ELEVATED.has(prog) || lowerArgs.includes('runas')) return always('needs elevated rights');
  if (DELETES.has(prog)) return always('deletes files');
  if (NETWORK.has(prog)) return always('reaches the network');
  if (SYSTEM_PACKAGE_MANAGERS.has(prog)) return always('installs software on this computer');

  if (prog === 'git') return classifyGit(tokens);

  if (JS_MANAGERS.has(prog)) {
    const sub = args.find((a) => !isFlag(a));
    if (sub === undefined ? prog === 'yarn' : JS_INSTALL.has(sub.toLowerCase())) {
      return always("installs packages into your project's dependency folder (the one your own app uses)");
    }
  }
  if (['npx', 'pnpx', 'bunx'].includes(prog)) {
    if (lowerArgs.some((a) => ['-y', '--yes', '-p', '--package', '--call', '-c'].includes(a))) {
      return always('downloads and runs a package from the network');
    }
    const name = args.find((a) => !isFlag(a));
    return ask('runs a tool from your project (or downloads it)', name ? `${tokens[0]} ${name}` : null);
  }
  if (['pip', 'pip3', 'pipx'].includes(prog) && lowerArgs.some((a) => ['install', 'uninstall', 'download'].includes(a))) {
    return always('installs packages into your Python environment');
  }
  if (INTERPRETERS.has(prog) && lowerArgs[0] === '-m' && lowerArgs[1] === 'pip' && lowerArgs.some((a) => ['install', 'uninstall', 'download'].includes(a))) {
    return always('installs packages into your Python environment');
  }
  if (prog === 'uv' && (['add', 'remove', 'sync', 'lock'].includes(lowerArgs[0]) || (lowerArgs[0] === 'pip' && lowerArgs[1] === 'install') || lowerArgs[0] === 'tool')) {
    return always('installs packages into your Python environment');
  }
  if (['poetry', 'pipenv', 'conda', 'mamba'].includes(prog) && lowerArgs.some((a) => ['add', 'install', 'remove', 'update', 'lock'].includes(a))) {
    return always('installs packages into your Python environment');
  }
  if (['cargo', 'go', 'gem', 'composer', 'dotnet'].includes(prog) && lowerArgs.some((a) => ['install', 'add', 'get', 'require', 'restore', 'update'].includes(a))) {
    return always('installs packages');
  }

  if (SHELL_WRAPPERS.has(prog)) return ask('runs another command, which Codedra cannot check', null);

  if (prog === 'find') {
    const bad = lowerArgs.find((a) => ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'].includes(a));
    return bad ? always(`uses find ${bad}, which can change or delete files`) : readOnly();
  }
  if (prog === 'rg' && lowerArgs.some((a) => a === '--pre' || a.startsWith('--pre=') || a === '--pre-glob')) {
    return always('runs another program on every file it searches');
  }
  if (READ_ONLY_PROGRAMS.has(prog)) return readOnly();
  if ((prog === 'node' || prog === 'python' || prog === 'python3' || prog === 'py') && args.length === 1 && ['--version', '-v', '-V'].includes(args[0])) {
    return readOnly();
  }

  return ask(describeAsk(prog, args), rememberPrefix(tokens));
}

function classifyGit(tokens: string[]): SegmentClass {
  const rest = tokens.slice(1);
  // Global options before the subcommand: `-c` and the like can run programs or move the repository.
  let i = 0;
  while (i < rest.length && isFlag(rest[i])) {
    const o = rest[i];
    if (o === '--no-pager' || o === '--paginate' || o === '-P' || o === '--no-optional-locks') i++;
    else if (o === '-C') i += 2;
    else return always('changes how git itself is configured');
  }
  const sub = rest[i]?.toLowerCase();
  const subArgs = rest.slice(i + 1).map((a) => a.toLowerCase());
  if (!sub) return ask('runs git', 'git');
  if (GIT_NETWORK.has(sub)) return always('reaches the network');
  if (sub === 'clean') return always('deletes files');
  if (GIT_HISTORY.has(sub)) return always('changes your git history or working files');
  if (sub === 'remote' && subArgs.some((a) => ['add', 'set-url', 'update', 'remove', 'rm'].includes(a))) return always('changes git remotes');
  if (sub === 'submodule' || sub === 'config' || sub === 'gc' || sub === 'filter-branch') return always('changes git settings or history');
  if (GIT_READ_ONLY.has(sub)) {
    // `git diff --output=file` writes a file.
    if (subArgs.some((a) => a === '--output' || a.startsWith('--output=') || a === '--ext-diff' || a === '--textconv')) {
      return always('can write a file or run a program');
    }
    return readOnly();
  }
  return ask(`runs git ${sub}`, `git ${rest[i]}`);
}

function describeAsk(prog: string, args: string[]): string {
  const sub = args.find((a) => !isFlag(a));
  if (['test', 'tests', 'pytest', 'jest', 'vitest', 'mocha', 'tsc', 'eslint', 'ruff', 'mypy', 'build', 'lint', 'typecheck', 'make', 'cargo', 'go', 'dotnet', 'mvn', 'gradle'].includes(sub ?? prog) || ['pytest', 'jest', 'vitest', 'tsc', 'eslint', 'ruff', 'mypy', 'make'].includes(prog)) {
    return 'runs your project\'s code (tests or a build)';
  }
  if (JS_MANAGERS.has(prog) || INTERPRETERS.has(prog)) return "runs your project's code";
  return "isn't on the list of commands that only read";
}

/** The part of a command that "Always allow in this project" remembers (spec §4b). `null`: not safe to remember. */
export function rememberPrefix(tokens: readonly string[]): string | null {
  if (tokens.length === 0 || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) return null;
  const prog = programOf(tokens[0]);
  const lower = tokens.map((t) => t.toLowerCase());
  if (SHELL_WRAPPERS.has(prog) || ELEVATED.has(prog)) return null;

  if (INTERPRETERS.has(prog)) {
    if (lower.some((t) => ['-c', '-e', '-p', '--eval', '--print', '-command'].includes(t))) return null;
    if (lower[1] === '-m' && tokens[2]) return `${tokens[0]} -m ${tokens[2]}`;
    if (tokens[1] && !isFlag(tokens[1])) return `${tokens[0]} ${tokens[1]}`;
    return null;
  }
  if (JS_MANAGERS.has(prog)) {
    if ((lower[1] === 'run' || lower[1] === 'run-script') && tokens[2] && !isFlag(tokens[2])) return `${tokens[0]} ${tokens[1]} ${tokens[2]}`;
    return tokens[1] && !isFlag(tokens[1]) ? `${tokens[0]} ${tokens[1]}` : null;
  }
  if (SUBCOMMAND_PROGRAMS.has(prog)) return tokens[1] && !isFlag(tokens[1]) ? `${tokens[0]} ${tokens[1]}` : tokens[0];
  return tokens[0];
}

// ---- the whole command ----

const LEVEL_ORDER: Record<CommandLevel, number> = { read_only: 0, ask: 1, ask_always: 2 };

/** Classifies a whole command line: every part must be allowed for the whole to run without asking. */
export function classifyCommand(command: string, isSecret: (file: string) => boolean = isFixedSecretPath): Classification {
  const parsed = parseCommand(command);
  if (parsed.segments.length === 0) return { level: 'ask', reason: 'is empty or unreadable', prefixes: [], rememberable: false };

  const classes = parsed.segments.map((s) => classifySegment(s.tokens, isSecret));
  let level: CommandLevel = classes.reduce<CommandLevel>((worst, c) => (LEVEL_ORDER[c.level] > LEVEL_ORDER[worst] ? c.level : worst), 'read_only');
  const reasons = new Set(classes.filter((c) => c.level === level).map((c) => c.reason).filter(Boolean));

  if (parsed.unsafe) {
    // Substitution and file redirects can hide what runs, so these ask every time, whatever else is in the command.
    level = 'ask_always';
    reasons.clear();
    reasons.add(`${parsed.unsafe}, so Codedra cannot tell what it does`);
  }
  if (level === 'read_only') return { level, reason: '', prefixes: [], rememberable: false };

  const asking = classes.filter((c) => c.level === 'ask');
  const prefixes = [...new Set(asking.map((c) => c.prefix).filter((p): p is string => p !== null))];
  const rememberable = level === 'ask' && asking.every((c) => c.prefix !== null);
  return { level, reason: [...reasons].join('; '), prefixes: rememberable ? prefixes : [], rememberable };
}

/** Plan mode allows only commands that read (spec §5). */
export function isReadOnlyCommand(command: string, isSecret?: (file: string) => boolean): boolean {
  return classifyCommand(command, isSecret).level === 'read_only';
}

/** Whether `tokens` start with `prefix`, word by word (so `npm test` doesn't match `npm testament`). */
function hasPrefix(tokens: readonly string[], prefix: string): boolean {
  const want = prefix.split(/\s+/).filter(Boolean);
  return want.length > 0 && want.length <= tokens.length && want.every((w, i) => tokens[i] === w);
}

/**
 * Whether a command may run without asking: read-only, or every part that isn't read-only starts with a prefix
 * the user chose to always allow in this project. Commands that always ask never match.
 */
export function isAllowedWithoutAsking(
  command: string,
  remembered: readonly string[],
  isSecret: (file: string) => boolean = isFixedSecretPath,
): boolean {
  const parsed = parseCommand(command);
  if (parsed.unsafe || parsed.segments.length === 0) return false;
  return parsed.segments.every((s) => {
    const c = classifySegment(s.tokens, isSecret);
    if (c.level === 'read_only') return true;
    if (c.level === 'ask_always') return false;
    return remembered.some((p) => hasPrefix(s.tokens, p));
  });
}
