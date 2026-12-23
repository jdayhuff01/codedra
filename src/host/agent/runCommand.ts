// `run_command` (Phase 2 spec §3b): runs a shell command in the user's folder. This only runs it; whether it may
// run is decided first by commandPolicy and the user.
import { spawn, type ChildProcess } from 'node:child_process';
import type { ToolOutput } from './fileTools';
import { redactSecrets } from './secrets';

export const DEFAULT_TIMEOUT_SECONDS = 120;
export const MAX_TIMEOUT_SECONDS = 600;
/** Output kept for the model: this much, half from the start and half from the end. */
export const MAX_OUTPUT_CHARS = 30_000;

export interface RunOptions {
  cwd: string;
  timeoutSeconds?: number | null;
  signal?: AbortSignal;
}

export function runCommand(command: string, options: RunOptions): Promise<ToolOutput> {
  const seconds = Math.min(MAX_TIMEOUT_SECONDS, Math.max(1, options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS));
  if (options.signal?.aborted) return Promise.resolve({ content: 'The user stopped the command before it ran.', isError: true });

  return new Promise((resolve) => {
    const output = new HeadAndTail(MAX_OUTPUT_CHARS);
    let ended: 'timeout' | 'stopped' | null = null;
    let settled = false;
    let child: ChildProcess;

    const finish = (code: number | null, failure?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      const status = failure
        ? `The command couldn't start: ${failure}`
        : ended === 'timeout'
          ? `Timed out after ${seconds} seconds and was stopped.`
          : ended === 'stopped'
            ? 'The user stopped the command.'
            : `Exit code ${code ?? 'unknown'}`;
      const body = redactSecrets(output.text()).text.trim();
      resolve({ content: `${status}\n${body || '(no output)'}`, ...(failure || ended || code !== 0 ? { isError: true } : {}) });
    };
    const stop = (why: 'timeout' | 'stopped') => {
      ended ??= why;
      killTree(child);
      // A grandchild that escaped can hold the pipes open; don't wait for it.
      setTimeout(() => finish(null), 3000).unref();
    };
    const onAbort = () => stop('stopped');

    const [program, args] = shellCommand(command);
    try {
      child = spawn(program, args, {
        cwd: options.cwd,
        // CI=1 makes test runners run once instead of watching for changes.
        env: { ...process.env, CI: '1', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1', FORCE_COLOR: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // Its own process group, so the whole tree can be killed together.
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      resolve({ content: `The command couldn't start: ${(err as Error).message}`, isError: true });
      return;
    }
    const timer = setTimeout(() => stop('timeout'), seconds * 1000);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => output.add(chunk));
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => output.add(chunk));
    child.on('error', (err) => finish(null, err.message));
    child.on('close', (code) => finish(code));
  });
}

function shellCommand(command: string): [string, string[]] {
  if (process.platform !== 'win32') return ['bash', ['-c', command]];
  // PowerShell reports only success or failure by default; pass on the program's own exit code. The script is
  // sent encoded so quotes in the command arrive unchanged.
  const script = `$ProgressPreference = 'SilentlyContinue'\n${command}\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }`;
  return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]];
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

/** Collects output without letting it grow without limit: keeps the first and last parts. */
class HeadAndTail {
  private head = '';
  private tail = '';
  private dropped = 0;

  constructor(private readonly max: number) {}

  add(chunk: string): void {
    const half = this.max / 2;
    if (this.head.length < half) {
      const take = half - this.head.length;
      this.head += chunk.slice(0, take);
      chunk = chunk.slice(take);
    }
    this.tail += chunk;
    if (this.tail.length > half) {
      this.dropped += this.tail.length - half;
      this.tail = this.tail.slice(-half);
    }
  }

  text(): string {
    return this.dropped ? `${this.head}\n… (${this.dropped} characters left out) …\n${this.tail}` : this.head + this.tail;
  }
}
