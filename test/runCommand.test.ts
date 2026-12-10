// run_command (Phase 2 spec §3b): exit codes, output limits, timeouts and Stop, in the real shell.
import * as os from 'node:os';
import { describe, expect, it } from 'vitest';
import { MAX_OUTPUT_CHARS, runCommand } from '../src/host/agent/runCommand';

const cwd = os.tmpdir();
const node = (script: string) => `node -e "${script}"`;

describe('runCommand', () => {
  it('returns the output and a zero exit code', async () => {
    const r = await runCommand(node("console.log('out'); console.error('err')"), { cwd });
    expect(r.isError).toBeUndefined();
    expect(r.content).toMatch(/^Exit code 0\n/);
    expect(r.content).toContain('out');
    expect(r.content).toContain('err');
  });

  it("passes on the program's own exit code", async () => {
    const r = await runCommand(node('process.exit(3)'), { cwd });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/^Exit code 3/);
  });

  it('keeps the start and the end of long output', async () => {
    const r = await runCommand(node("console.log('FIRST' + 'x'.repeat(100000) + 'LAST')"), { cwd });
    expect(r.content.length).toBeLessThan(MAX_OUTPUT_CHARS + 200);
    expect(r.content).toContain('FIRST');
    expect(r.content).toContain('LAST');
    expect(r.content).toContain('left out');
  });

  it('masks keys in the output', async () => {
    const r = await runCommand(node("console.log('sk-ant-api03-' + 'a'.repeat(40))"), { cwd });
    expect(r.content).toContain('[redacted secret]');
    expect(r.content).not.toContain('aaaaaaaaaa');
  });

  it('stops a command that runs too long', async () => {
    const started = Date.now();
    const r = await runCommand(node('setTimeout(() => {}, 60000)'), { cwd, timeoutSeconds: 1 });
    expect(r.content).toMatch(/^Timed out after 1 seconds/);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 20_000);

  it('stops when the user presses Stop', async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 500);
    const r = await runCommand(node('setTimeout(() => {}, 60000)'), { cwd, signal: abort.signal });
    expect(r.content).toMatch(/^The user stopped the command/);
  }, 20_000);
});
