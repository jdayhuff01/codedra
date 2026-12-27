// Extension entry point: wires the store, services, commands, the map panel, the Inspector, the
// routes list and the status bar together.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { DescriptionsState, EventMap, EventType, ScanStage, Screen } from './shared/protocol';
import { AgentService } from './host/agent/service';
import { AgentViewProvider } from './host/agentView';
import { BranchChanges } from './host/changes/branchChanges';
import { openRepository } from './host/changes/repository';
import { agentPrompt, buildHandoff, saveHandoff } from './host/handoff';
import { InspectorViewProvider } from './host/inspectorView';
import { CodedraPanel, type ShowOptions } from './host/panel';
import { Parsers } from './host/parser/treeSitter';
import type { DefinitionLookup } from './host/resolve/callResolver';
import { RoutesTreeProvider } from './host/routesTree';
import { createRouter, type UiActions, type WorkspaceServices } from './host/router';
import { McpConnection } from './host/mcp/connection';
import { updateOutcome } from './host/scan/updateOutcome';
import { Walkthroughs } from './host/walkthrough';
import { IncrementalUpdater } from './host/scan/incremental';
import type { ParseCache } from './host/scan/parserMap';
import { ScanService } from './host/scan/scanService';
import { SettingsService } from './host/settings';
import { CodedraStatusBar } from './host/statusBar';
import { CODEDRA_IGNORE_PATH } from './host/indexer/fileIndexer';
import { moveLegacyFolder } from './host/legacyFolder';
import { BRIEF_PATH } from './host/llm/briefAgent';
import { LlmClient } from './host/llm/client';
import { LlmStore } from './host/store/llmStore';
import { MapReader } from './host/store/mapReader';
import { Store } from './host/store/store';
import { broadcast } from './host/webviews';

const LAST_EXCLUDE_KEY = 'codedra.lastExclude';
const DB_FILE = 'codedra.db';

let workspace: WorkspaceServices | null = null;
let parsers: Promise<Parsers> | null = null;
let mcp: McpConnection | null = null;

export function activate(context: vscode.ExtensionContext): void {
  // Projects mapped when Codedra was called FlowMap: carry their `.flowmap/` folder over.
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (folder.uri.scheme === 'file') moveLegacyFolder(folder.uri.fsPath);
  }
  const settings = new SettingsService(context.secrets);
  const statusBar = new CodedraStatusBar();
  let selection: string | null = null;
  let scanning = false;
  let updating = false;
  /** The Update button's LLM run. */
  const describing: { running: boolean; detail: string | null } = { running: false, detail: null };

  const hooks: WorkspaceHooks = {
    emit,
    revealMap: () => show('map'),
    excludes: () => context.workspaceState.get<string[]>(LAST_EXCLUDE_KEY, []),
    confirm: async (count) => {
      if (describing.running) {
        describing.detail = 'Waiting for you to answer the VS Code notification…';
        broadcastDescriptionsState();
      }
      const choice = await vscode.window.showInformationMessage(
        `Codedra: ${count} descriptions need updating after your changes (your limit is ${settings.approvalLimit()}). Update them now?`,
        'Update',
        'Not now',
      );
      return choice === 'Update';
    },
    onUpdaterState: (state) => {
      updating = state === 'updating';
      refreshStatus();
    },
    onUpdaterError: (err) => {
      void vscode.window.showWarningMessage(`Codedra couldn't finish updating the map: ${err instanceof Error ? err.message : String(err)}`);
    },
    onUpdaterProgress: (stage, done, total) => {
      describing.detail = stageText(stage, done, total);
      broadcastDescriptionsState();
    },
    onLlmRetry: (message) => {
      if (!describing.running) return;
      describing.detail = message;
      broadcastDescriptionsState();
    },
  };
  const ws = (): WorkspaceServices | null => workspace ?? openWorkspace(context, settings, hooks);
  const requireWs = (): WorkspaceServices => {
    const w = ws();
    if (!w) throw new Error('Open a folder in VS Code first.');
    return w;
  };
  /**
   * The workspace, but only if it already has a database. The status bar and routes list use this at
   * startup, so opening a folder that was never mapped doesn't create a database for it.
   */
  const existingWs = (): WorkspaceServices | null =>
    workspace ?? (context.storageUri && existsSync(path.join(context.storageUri.fsPath, DB_FILE)) ? ws() : null);

  const routesTree = new RoutesTreeProvider(() => {
    const w = existingWs();
    if (!w) return null;
    const overview = w.store.getOverview(w.project.id);
    return { routes: overview.routes, screens: overview.screens, groups: w.reader.groups(w.project.id).groups };
  });
  const routesView = vscode.window.createTreeView(RoutesTreeProvider.viewId, { treeDataProvider: routesTree, showCollapseAll: true });

  const refreshStatus = () => {
    const folderOpen = Boolean(vscode.workspace.workspaceFolders?.[0]);
    const w = existingWs();
    if (!folderOpen) statusBar.update(null);
    else if (!w) statusBar.update({ scanning, hasMap: false, stale: 0 });
    else {
      statusBar.update({
        scanning,
        updating,
        describing: describing.running,
        hasMap: w.store.countNodes(w.project.id) > 0,
        stale: w.reader.staleCount(w.project.id),
      });
    }
  };

  const descriptionsState = (): DescriptionsState => {
    const w = existingWs();
    return { outdated: w ? w.reader.staleCount(w.project.id) : 0, running: describing.running || scanning, detail: describing.detail };
  };
  const broadcastDescriptionsState = () => broadcast('descriptions.state', descriptionsState());

  /** Scan events go to every webview, and refresh the routes list and status bar when a scan ends. */
  function emit<T extends EventType>(type: T, payload: EventMap[T]): void {
    broadcast(type, payload);
    if (type === 'map.updated' || type === 'scan.completed') workspace?.changes.notify();
    if (type === 'map.updated') {
      routesTree.refresh();
      refreshStatus();
      broadcastDescriptionsState();
    }
    if (type === 'scan.completed' || type === 'scan.failed') {
      scanning = false;
      routesTree.refresh();
      refreshStatus();
      broadcastDescriptionsState();
    }
  }

  /**
   * The Update button: brings the structure up to date, then runs the LLM on what's out of date only
   * (new and changed functions, flagged neighbours and flows, ungrouped routes). Never runs on its own.
   */
  const updateDescriptions = async (): Promise<void> => {
    const w = existingWs();
    if (!w || w.store.countNodes(w.project.id) === 0) {
      void vscode.window.showInformationMessage('Codedra: there is no map yet. Scan the workspace first.');
      return;
    }
    if (describing.running || scanning) return;
    if (!(await settings.getApiKey())) {
      const choice = await vscode.window.showInformationMessage('Codedra: descriptions need an Anthropic API key.', 'Set API key');
      if (choice) show('setup');
      return;
    }
    describing.running = true;
    describing.detail = 'Checking for changed files…';
    let outcome: DescriptionsState['outcome'] = null;
    broadcastDescriptionsState();
    refreshStatus();
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Codedra: updating descriptions', cancellable: true },
        async (progress, token) => {
          token.onCancellationRequested(() => w.updater.cancel());
          const report = setInterval(() => describing.detail && progress.report({ message: describing.detail }), 500);
          try {
            const result = await w.updater.updateDescriptions();
            // Null: there was nothing it could run on (a full scan had started, or the map is empty).
            if (!result) return;
            outcome = updateOutcome(result.llm, w.reader.staleCount(w.project.id));
            void vscode.window.showInformationMessage(`Codedra: ${outcome.message}`);
          } finally {
            clearInterval(report);
          }
        },
      );
    } catch (err) {
      outcome = { message: `Update failed: ${err instanceof Error ? err.message : String(err)}`, failed: true };
      hooks.onUpdaterError(err);
    } finally {
      describing.running = false;
      describing.detail = null;
      broadcast('descriptions.state', { ...descriptionsState(), outcome });
      refreshStatus();
    }
  };

  const show = (screen: Screen, options?: ShowOptions) => CodedraPanel.show(context.extensionUri, router, screen, options);

  // The "before" side of the changes' diffs: text from git, which has no file of its own.
  const beforeTexts = new Map<string, string>();
  const beforeChanged = new vscode.EventEmitter<vscode.Uri>();
  const beforeUri = (file: string, side: 'before' | 'deleted', text: string) => {
    const uri = vscode.Uri.from({ scheme: DIFF_SCHEME, path: `/${file}`, query: side });
    beforeTexts.set(uri.toString(), text);
    beforeChanged.fire(uri);
    return uri;
  };
  context.subscriptions.push(
    beforeChanged,
    vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, {
      onDidChange: beforeChanged.event,
      provideTextDocumentContent: (uri) => beforeTexts.get(uri.toString()) ?? '',
    }),
  );

  const ui: UiActions = {
    openDiff: async (file, base, before, afterFile) => {
      const left = beforeUri(file, 'before', before);
      const right = afterFile ? vscode.Uri.file(afterFile) : beforeUri(file, 'deleted', '');
      // Beside, so the map stays on screen.
      await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(file)} (${base} ↔ yours)`, {
        viewColumn: vscode.ViewColumn.Beside,
        preview: true,
      });
    },
    openInEditor: (nodeId) => openInEditor(requireWs(), nodeId),
    setSelection: (nodeId) => {
      selection = nodeId;
      broadcast('selection.changed', { nodeId });
      const item = nodeId ? routesTree.itemFor(nodeId) : undefined;
      if (item && routesView.visible) void routesView.reveal(item, { select: true, focus: false });
      if (nodeId) inspector.reveal();
    },
    getSelection: () => selection,
    showRoute: (routeId) => {
      show('map', { routeId });
      ui.setSelection(routeId);
    },
    showScreen: (screenId) => {
      show('map', { screenId });
      ui.setSelection(screenId);
    },
    showDatabase: (databaseId) => {
      show('map', { databaseId });
      ui.setSelection(databaseId);
    },
    showMap: () => {
      show('map');
      // An already-open map centres on the selection when it hears about it again.
      if (selection) broadcast('selection.changed', { nodeId: selection });
    },
    openBrief: async () => {
      const w = requireWs();
      const uri = vscode.Uri.file(path.join(w.project.rootPath, BRIEF_PATH));
      try {
        await vscode.window.showTextDocument(uri, { preview: false });
      } catch {
        void vscode.window.showInformationMessage('Codedra: there is no app brief yet. It is written during a scan when an API key is set.');
      }
    },
    startScan: (exclude) => {
      const w = requireWs();
      // A full scan covers everything an update in progress would do.
      w.updater.cancel();
      void context.workspaceState.update(LAST_EXCLUDE_KEY, exclude);
      const scanId = w.scans.start(exclude);
      scanning = true;
      refreshStatus();
      broadcastDescriptionsState();
      return scanId;
    },
    rescan: () => ui.startScan(context.workspaceState.get<string[]>(LAST_EXCLUDE_KEY, [])),
    updateDescriptions: () => void updateDescriptions(),
    connectClaudeCode: () => void mcp?.connect(),
    claudeCodeConnected: () => mcp?.connected ?? false,
    descriptionsState,
    openSetup: () => show('setup'),
    revealMap: () => show('map'),
    revealAgent: () => void vscode.commands.executeCommand(`${AgentViewProvider.viewId}.focus`),
    claudeAvailable,
    sendHandoff: async (targetId, prompt) => {
      const w = requireWs();
      if (!prompt.trim()) throw new Error('Describe the change you want first.');
      const root = w.project.rootPath;
      const pkg = await buildHandoff(w.reader, root, targetId, prompt);
      const destination = (await claudeAvailable()) ? 'claude_code' : 'clipboard';
      const filePath = await saveHandoff(w.store.sql, w.project.id, root, targetId, prompt, pkg, destination);
      if (destination === 'claude_code') {
        // Interactive, so the user can watch and steer it. The prompt points at the package file.
        const terminal = vscode.window.createTerminal({ name: `Claude Code: ${pkg.title}`.slice(0, 60), cwd: root });
        terminal.show();
        terminal.sendText(`claude "${agentPrompt(filePath)}"`);
      } else {
        await vscode.env.clipboard.writeText(pkg.markdown);
        void vscode.window
          .showInformationMessage(
            `Codedra: Claude Code isn't installed, so the request and its context were copied to the clipboard (also saved to ${filePath}). Paste it into your coding agent.`,
            'Open file',
          )
          .then((choice) => {
            if (choice) void vscode.window.showTextDocument(vscode.Uri.file(path.join(root, filePath)));
          });
      }
      return { destination, filePath };
    },
  };

  const router = createRouter(settings, ws, ui);
  mcp = new McpConnection(context, ws, () => selection, claudeAvailable, () => broadcast('mcp.status', { connected: mcp?.connected ?? false }));
  context.subscriptions.push(
    mcp,
    vscode.commands.registerCommand('codedra.connectClaudeCode', () => mcp?.connect()),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('codedra.mcp.enabled') && void mcp?.sync()),
  );
  void mcp.sync();
  const inspector = new InspectorViewProvider(context.extensionUri, router);

  const hasMap = () => {
    const w = existingWs();
    return Boolean(w && w.store.countNodes(w.project.id) > 0);
  };

  context.subscriptions.push(
    statusBar,
    routesView,
    vscode.window.registerWebviewViewProvider(InspectorViewProvider.viewId, inspector, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider(AgentViewProvider.viewId, new AgentViewProvider(context.extensionUri, router), {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('codedra.open', () => show(hasMap() ? 'map' : 'welcome')),
    vscode.commands.registerCommand('codedra.scan', async () => show((await settings.getApiKey()) ? 'preflight' : 'setup')),
    vscode.commands.registerCommand('codedra.rescan', () => {
      const scanId = ui.rescan();
      show('progress', { scanId });
    }),
    vscode.commands.registerCommand('codedra.cancelScan', () => {
      const w = ws();
      const id = w?.scans.activeScanId;
      if (w && id) w.scans.cancel(id);
      else void vscode.window.showInformationMessage('Codedra: no scan is running.');
    }),
    vscode.commands.registerCommand('codedra.setApiKey', () => show('setup')),
    vscode.commands.registerCommand('codedra.openAppBrief', () => ui.openBrief()),
    vscode.commands.registerCommand('codedra.refreshDescriptions', () => updateDescriptions()),
    vscode.commands.registerCommand('codedra.showRoute', (routeId: string) => ui.showRoute(routeId)),
    vscode.commands.registerCommand('codedra.showScreen', (screenId: string) => ui.showScreen(screenId)),
    vscode.commands.registerCommand('codedra.revealNode', () => {
      const w = requireWs();
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const rel = path.relative(w.project.rootPath, editor.document.uri.fsPath).split(path.sep).join('/');
      const nodeId = w.reader.nodeAt(w.project.id, rel, editor.selection.active.line + 1);
      if (!nodeId) {
        void vscode.window.showInformationMessage("Codedra: nothing here is on the map. If you've just written it, rescan.");
        return;
      }
      show('map');
      ui.setSelection(nodeId);
    }),
    { dispose: closeWorkspace },
  );

  // Keep the map current as files change (spec §5). Events in dependency and build folders are
  // dropped here; everything else goes through the indexer's excludes and .gitignore.
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder && folder.uri.scheme === 'file') {
    const onSource = (uri: vscode.Uri) => {
      if (IGNORED_PATH.test(uri.fsPath.split(path.sep).join('/'))) return;
      existingWs()?.updater.notify();
      existingWs()?.changes.notify();
    };
    const sources = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts,py,prisma,gd}'));
    // Editing the app brief needs no watcher: the next description run reads it, and descriptions
    // already written are kept.
    // Editing .codedra/.codedraignore drops newly ignored files from the map and adds back the rest.
    const ignoreFile = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, CODEDRA_IGNORE_PATH));
    const onIgnore = () => existingWs()?.updater.notify();
    context.subscriptions.push(
      sources,
      sources.onDidChange(onSource),
      sources.onDidCreate(onSource),
      sources.onDidDelete(onSource),
      ignoreFile,
      ignoreFile.onDidChange(onIgnore),
      ignoreFile.onDidCreate(onIgnore),
      ignoreFile.onDidDelete(onIgnore),
      // Other files, and coming back from a terminal, can change what differs from GitHub.
      vscode.workspace.onDidSaveTextDocument(() => existingWs()?.changes.notify()),
      vscode.window.onDidChangeWindowState((state) => state.focused && existingWs()?.changes.notify()),
    );
    // Commits, pushes and checkouts move what there is to compare with.
    void openRepository(folder.uri.fsPath).then(
      ({ gitDirs }) => {
        for (const dir of gitDirs) {
          const refs = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), '{HEAD,packed-refs,refs/**}'));
          const onRefs = () => existingWs()?.changes.notify();
          context.subscriptions.push(refs, refs.onDidChange(onRefs), refs.onDidCreate(onRefs), refs.onDidDelete(onRefs));
        }
      },
      () => undefined, // not a git repository
    );
  }

  routesTree.refresh();
  refreshStatus();
}

let claudeFound = false;

/**
 * Is the `claude` command on the PATH? Asked on each hand-off until it's found (the user may install it
 * while VS Code is open), then remembered.
 */
function claudeAvailable(): Promise<boolean> {
  if (claudeFound) return Promise.resolve(true);
  const finder = process.platform === 'win32' ? 'where' : 'which';
  return new Promise((resolve) => {
    execFile(finder, ['claude'], { timeout: 5000, windowsHide: true }, (err, stdout) => {
      claudeFound = !err && stdout.trim().length > 0;
      resolve(claudeFound);
    });
  });
}

/** Paths whose changes never affect the map. */
const IGNORED_PATH = /\/(node_modules|\.git|\.venv|venv|__pycache__|site-packages|dist|build|out|\.next|\.nuxt|\.expo|coverage|\.codedra)\//;

interface WorkspaceHooks {
  emit: <T extends EventType>(type: T, payload: EventMap[T]) => void;
  revealMap: () => void;
  excludes: () => string[];
  confirm: (count: number) => Promise<boolean>;
  onUpdaterState: (state: 'updating' | 'idle') => void;
  onUpdaterError: (err: unknown) => void;
  onUpdaterProgress: (stage: ScanStage, done: number, total: number) => void;
  /** A call to Anthropic failed or got no reply, and is being made again. */
  onLlmRetry: (message: string) => void;
}

function stageText(stage: ScanStage, done: number, total: number): string {
  const count = total > 0 ? ` ${done} of ${total}` : '';
  switch (stage) {
    case 'brief':
      return 'Writing the app brief…';
    case 'gap_fill':
      return `Linking calls the parser couldn't follow${count}…`;
    case 'reviewing':
      return 'Checking what the changes affect…';
    case 'validating':
    case 'analyzing':
      return 'Rebuilding the flows…';
    case 'describing':
      return `Describing${count}…`;
    case 'grouping':
      return 'Grouping features…';
    default:
      return 'Working…';
  }
}

export function deactivate(): void {
  // The server reads the workspace's database, so it goes first.
  mcp?.dispose();
  mcp = null;
  closeWorkspace();
}

/** Opens the database for the first workspace folder. Returns null when no folder is open. */
const DIFF_SCHEME = 'codedra-change';

function openWorkspace(context: vscode.ExtensionContext, settings: SettingsService, hooks: WorkspaceHooks): WorkspaceServices | null {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder || folder.uri.scheme !== 'file' || !context.storageUri) return null;

  const storageDir = context.storageUri.fsPath;
  mkdirSync(storageDir, { recursive: true });
  const store = new Store(path.join(storageDir, DB_FILE));
  const rootPath = folder.uri.fsPath;
  const project = store.getOrCreateProject(rootPath, folder.name);
  store.failInterruptedScans(project.id);
  const reader = new MapReader(store.sql);
  const llmStore = new LlmStore(store.sql);
  // Parsed files, shared by full scans and updates, so a save re-parses only the files that changed.
  const cache: ParseCache = new Map();
  const loadParsers = () => (parsers ??= Parsers.load(vscode.Uri.joinPath(context.extensionUri, 'dist', 'grammars').fsPath));
  const llmSetup = async () => {
    const apiKey = await settings.getApiKey();
    return apiKey ? { transport: LlmClient.anthropicTransport(apiKey, hooks.onLlmRetry), models: settings.get().models } : null;
  };

  const scans = new ScanService({
    store,
    project,
    emit: hooks.emit,
    maxFileSizeBytes: () => settings.maxFileSizeBytes(),
    loadParsers,
    definitionLookup: () => definitionLookup(rootPath),
    llmStore,
    reader,
    llmSetup,
    cache,
  });
  const updater = new IncrementalUpdater({
    store,
    llmStore,
    reader,
    project,
    cache,
    emit: hooks.emit,
    loadParsers,
    maxFileSizeBytes: () => settings.maxFileSizeBytes(),
    excludes: hooks.excludes,
    llmSetup,
    approvalLimit: () => settings.approvalLimit(),
    confirm: hooks.confirm,
    fullScanRunning: () => scans.activeScanId !== null,
    definitionLookup: () => definitionLookup(rootPath),
    onState: hooks.onUpdaterState,
    onError: hooks.onUpdaterError,
    onProgress: hooks.onUpdaterProgress,
  });
  const changes = new BranchChanges({
    store,
    projectId: project.id,
    root: rootPath,
    storageDir,
    emit: hooks.emit,
    parser: { load: loadParsers, exclude: hooks.excludes, maxFileSizeBytes: () => settings.maxFileSizeBytes() },
  });
  const walkthroughs = new Walkthroughs(reader, project.id, hooks.emit, hooks.revealMap);
  const agent = new AgentService({
    walkthroughs,
    store,
    projectId: project.id,
    projectName: project.name,
    root: rootPath,
    changes,
    llm: async () => {
      const apiKey = await settings.getApiKey();
      return apiKey
        ? { transport: LlmClient.anthropicTransport(apiKey), streamTransport: LlmClient.anthropicStreamTransport(apiKey), model: settings.agentModel() }
        : null;
    },
    settings: {
      effort: () => settings.agentEffort(),
      budgetUsd: () => settings.agentBudgetUsd(),
      secretPatterns: () => settings.secretFiles(),
    },
    emit: hooks.emit,
    updateMap: async () => {
      // An update already running may have read the files before they changed, so wait and go again.
      if (updater.busy) await updater.update();
      await updater.update();
    },
  });
  agent.init();
  workspace = { store, reader, project, scans, updater, agent, changes, walkthroughs };
  void changes.refresh();
  return workspace;
}

function closeWorkspace(): void {
  workspace?.updater.dispose();
  workspace?.agent.dispose();
  void workspace?.changes.dispose();
  workspace?.store.close();
  workspace = null;
}

/** Opens a node's code beside the map, with its lines selected and scrolled into view. */
async function openInEditor(w: WorkspaceServices, nodeId: string): Promise<void> {
  const location = w.reader.location(nodeId);
  if (!location) throw new Error("This box isn't code in the workspace (it's a database or an external service).");
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(w.project.rootPath, location.filePath)));
  const last = Math.min(location.endLine, document.lineCount) - 1;
  const range = new vscode.Range(location.startLine - 1, 0, last, document.lineAt(Math.max(0, last)).text.length);
  const editor = await vscode.window.showTextDocument(document, {
    viewColumn: vscode.ViewColumn.Beside,
    selection: new vscode.Range(range.start, range.start),
    preview: true,
  });
  editor.revealRange(range, vscode.TextEditorRevealType.AtTop);
}

const LOOKUP_TIMEOUT_MS = 4000;
const LOOKUP_BUDGET_MS = 30_000;

/**
 * Asks VS Code's definition provider where one call goes (spec §4b step 5). Works for TypeScript out
 * of the box and for Python with a Python language server. Each lookup has a timeout, and the scan
 * spends at most 30 seconds on them, so a slow or missing language server can't stall it.
 */
function definitionLookup(rootPath: string): DefinitionLookup {
  let deadline: number | null = null;
  return async (file, line, column) => {
    deadline ??= Date.now() + LOOKUP_BUDGET_MS;
    if (Date.now() > deadline) return null;
    const uri = vscode.Uri.file(path.join(rootPath, file));
    const request = vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[] | undefined>(
      'vscode.executeDefinitionProvider',
      uri,
      new vscode.Position(line - 1, column),
    );
    const timeout = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), LOOKUP_TIMEOUT_MS));
    const results = await Promise.race([request, timeout]);
    const first = results?.[0];
    if (!first) return null;
    const targetUri = 'targetUri' in first ? first.targetUri : first.uri;
    const range = 'targetUri' in first ? first.targetSelectionRange ?? first.targetRange : first.range;
    const rel = path.relative(rootPath, targetUri.fsPath).split(path.sep).join('/');
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null; // outside the workspace (node_modules, stdlib)
    return { file: rel, line: range.start.line + 1 };
  };
}
