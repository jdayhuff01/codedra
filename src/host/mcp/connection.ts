// Runs the MCP server for this window and connects Claude Code to it. Each workspace keeps its own port and
// token, so an existing connection still works after a restart, and one window can't answer for another.
import { execFile } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import * as vscode from 'vscode';
import type { WorkspaceServices } from '../router';
import { MapTools } from '../agent/mapTools';
import { MCP_PATH, startMcpServer, type McpWorkspace, type RunningMcpServer } from './server';

const PORT_KEY = 'codedra.mcpPort';
/** The port Claude Code is known to be set up with. A move to another port makes it stale. */
const CONNECTED_KEY = 'codedra.mcpConnectedPort';
const SERVER_NAME = 'codedra';

export class McpConnection implements vscode.Disposable {
  private server: RunningMcpServer | null = null;
  /** Starts and stops run one at a time. */
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly workspace: () => WorkspaceServices | null,
    private readonly selection: () => string | null,
    private readonly claudeAvailable: () => Promise<boolean>,
    private readonly onChange: () => void,
  ) {}

  /** The server is running, and Claude Code (or another client with the token) is set up for it. */
  get connected(): boolean {
    return this.server !== null && this.context.workspaceState.get<number>(CONNECTED_KEY) === this.server.port;
  }

  private async remember(port: number | undefined): Promise<void> {
    if (this.context.workspaceState.get<number>(CONNECTED_KEY) === port) return;
    await this.context.workspaceState.update(CONNECTED_KEY, port);
    this.onChange();
  }

  private get enabled(): boolean {
    return vscode.workspace.getConfiguration('codedra').get<boolean>('mcp.enabled', false);
  }

  /** Starts or stops the server to match the setting. */
  sync(): Promise<void> {
    this.queue = this.queue
      .then(async () => {
        if (this.enabled && !this.disposed) await this.start();
        else await this.stop();
        this.onChange();
      })
      .catch((err) => {
        void vscode.window.showErrorMessage(`Codedra couldn't start the MCP server: ${err instanceof Error ? err.message : String(err)}`);
      });
    return this.queue;
  }

  dispose(): void {
    this.disposed = true;
    void this.stop();
  }

  private async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    await server?.close();
  }

  private async start(): Promise<void> {
    const ws = this.workspace();
    if (this.server || !ws) return;
    const token = await this.token(ws);
    const saved = this.context.workspaceState.get<number>(PORT_KEY);
    const version = String((this.context.extension.packageJSON as { version: string }).version);
    const onClient = () => void this.remember(this.server?.port);
    const listen = (port: number) => startMcpServer({ port, token, version, workspace: () => this.current(), onClient });

    // The saved port first, a few times: a window that is reloading may not have let go of it yet.
    if (saved) {
      for (let attempt = 0; attempt < 3 && !this.server; attempt++) {
        if (attempt) await new Promise((resolve) => setTimeout(resolve, 500));
        this.server = await listen(saved).catch(portTaken);
      }
    }
    for (let attempt = 0; attempt < 5 && !this.server; attempt++) this.server = await listen(randomInt(20000, 40000)).catch(portTaken);
    this.server ??= await listen(0);
    await this.context.workspaceState.update(PORT_KEY, this.server.port);

    if (saved && saved !== this.server.port) {
      void vscode.window
        .showWarningMessage(`Codedra: port ${saved} was in use, so the MCP server moved to ${this.server.port}. Connect Claude Code again.`, 'Connect')
        .then((choice) => choice && this.connect());
    }
  }

  private current(): McpWorkspace | null {
    const ws = this.workspace();
    if (!ws) return null;
    return {
      map: new MapTools(ws.store, ws.project.id, () => ws.changes.overlay()?.diff ?? null, (request) => ws.walkthroughs.show(request)),
      hasMap: ws.store.countNodes(ws.project.id) > 0,
      selection: this.selection(),
    };
  }

  private async token(ws: WorkspaceServices): Promise<string> {
    const key = `codedra.mcpToken.${ws.project.id}`;
    let token = await this.context.secrets.get(key);
    if (!token) {
      token = randomBytes(32).toString('hex');
      await this.context.secrets.store(key, token);
    }
    return token;
  }

  /** "Codedra: Connect Claude Code": turns the server on, then adds it to Claude Code or copies the command. */
  async connect(): Promise<void> {
    const ws = this.workspace();
    if (!ws) {
      void vscode.window.showInformationMessage('Codedra: open a folder first.');
      return;
    }
    if (!this.enabled) {
      const choice = await vscode.window.showInformationMessage(
        'Codedra: let Claude Code read this map? This turns on a server that only this computer can reach, in every VS Code window.',
        { modal: true },
        'Turn on',
      );
      if (!choice) return;
      await vscode.workspace.getConfiguration('codedra').update('mcp.enabled', true, vscode.ConfigurationTarget.Global);
    }
    await this.sync();
    if (!this.server) return;

    const url = `http://127.0.0.1:${this.server.port}${MCP_PATH}`;
    const header = `Authorization: Bearer ${await this.token(ws)}`;
    const add = ['mcp', 'add', '--transport', 'http', SERVER_NAME, url, '--header', header];
    const scan = ws.store.countNodes(ws.project.id) > 0 ? '' : ' There is no map yet: scan the workspace too.';
    const installed = await this.claudeAvailable();
    const setUp = 'Set up Claude Code';
    const copy = 'Copy command';
    const choice = await vscode.window.showInformationMessage(
      `Codedra's MCP server is running.${installed ? '' : " Claude Code wasn't found."}${scan}`,
      ...(installed ? [setUp, copy] : [copy]),
    );
    if (choice === copy) {
      await vscode.env.clipboard.writeText(`claude mcp add --transport http ${SERVER_NAME} ${url} --header "${header}"`);
      void vscode.window.showInformationMessage(
        `Codedra: copied. It contains your token, so don't share it. Run it in this project's folder; if "${SERVER_NAME}" is already there, run "claude mcp remove ${SERVER_NAME}" first.`,
      );
    } else if (choice === setUp) {
      const cwd = ws.project.rootPath;
      // Local scope, Claude Code's default: kept in the user's own settings for this folder, not in the repo.
      await claude(['mcp', 'remove', SERVER_NAME, '--scope', 'local'], cwd);
      const ok = await claude(add, cwd);
      await this.remember(ok ? this.server?.port : undefined);
      void vscode.window.showInformationMessage(
        ok
          ? 'Codedra: Claude Code is set up for this folder. Start a new Claude Code session, or run /mcp in an open one.'
          : "Codedra: Claude Code couldn't be set up. Use Copy command and run it yourself.",
      );
    }
  }
}

/** Null for a port that can't be had; anything else is a real failure. */
function portTaken(err: NodeJS.ErrnoException): null {
  if (err.code === 'EADDRINUSE' || err.code === 'EACCES') return null;
  throw err;
}

/**
 * Runs the `claude` command. Its errors quote the command line, which holds the token, so they are never
 * shown or logged: only whether it worked.
 */
function claude(args: string[], cwd: string): Promise<boolean> {
  // On Windows `claude` can be a .cmd file, which needs a shell. The arguments are ours: a port and hex.
  const shell = process.platform === 'win32';
  const quoted = shell ? args.map((a) => (a.includes(' ') ? `"${a}"` : a)) : args;
  return new Promise((resolve) => {
    execFile('claude', quoted, { cwd, shell, timeout: 30_000, windowsHide: true }, (err) => resolve(!err));
  });
}
