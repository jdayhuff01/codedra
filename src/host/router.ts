// Webview -> extension host request handlers (spec §3b).
import type { DescriptionsState, HandoffSent, ProjectStatus, RequestEnvelope, RequestMap, RequestPayload, RequestType } from '../shared/protocol';
import type { AgentService } from './agent/service';
import type { BranchChanges } from './changes/branchChanges';
import { buildHandoff } from './handoff';
import { testConnection } from './llm/anthropic';
import type { IncrementalUpdater } from './scan/incremental';
import type { ScanService } from './scan/scanService';
import type { SettingsService } from './settings';
import { readSnippet } from './source';
import type { MapReader } from './store/mapReader';
import type { ProjectRow, Store } from './store/store';
import type { Walkthroughs } from './walkthrough';

/** Everything that exists only when a folder is open. */
export interface WorkspaceServices {
  store: Store;
  reader: MapReader;
  project: ProjectRow;
  scans: ScanService;
  updater: IncrementalUpdater;
  agent: AgentService;
  changes: BranchChanges;
  walkthroughs: Walkthroughs;
}

/** Things only the extension (VS Code UI) can do. */
export interface UiActions {
  /** VS Code's diff editor: a file as it is on GitHub beside the user's copy (null when it was deleted). */
  openDiff(path: string, base: string, before: string, afterFile: string | null): Promise<void>;
  openInEditor(nodeId: string): Promise<void>;
  setSelection(nodeId: string | null): void;
  getSelection(): string | null;
  showRoute(routeId: string): void;
  showScreen(screenId: string): void;
  /** Opens the map on one database's schema. */
  showDatabase(databaseId: string): void;
  /** Opens the map, centred on the current selection. */
  showMap(): void;
  /** Opens .codedra/app-brief.md in the editor. */
  openBrief(): Promise<void>;
  /** The Update button: LLM on what's out of date only. */
  updateDescriptions(): void;
  connectClaudeCode(): void;
  claudeCodeConnected(): boolean;
  /** Brings the Agent view up, to show what it's doing. */
  revealAgent(): void;
  descriptionsState(): DescriptionsState;
  /** Saves the context package and opens Claude Code on it, or copies it to the clipboard (spec screen 7). */
  sendHandoff(targetId: string, prompt: string): Promise<HandoffSent>;
  /** Is the `claude` command installed? */
  claudeAvailable(): Promise<boolean>;
  /** Opens the Setup screen. */
  openSetup(): void;
  /** Brings the map to the front, leaving what it shows alone. */
  revealMap(): void;
  /** Starts a scan with these excludes and remembers them for Rescan. */
  startScan(exclude: string[]): string;
  rescan(): string;
}

type Handlers = {
  [T in RequestType]: (payload: RequestPayload<T>) => Promise<RequestMap[T]['result']> | RequestMap[T]['result'];
};

export function createRouter(settings: SettingsService, workspace: () => WorkspaceServices | null, ui: UiActions) {
  const requireWorkspace = (): WorkspaceServices => {
    const ws = workspace();
    if (!ws) throw new Error('Open a folder in VS Code first.');
    return ws;
  };

  const handlers: Handlers = {
    'project.getStatus': async (): Promise<ProjectStatus> => {
      const ws = workspace();
      const apiKeySet = Boolean(await settings.getApiKey());
      if (!ws) {
        return { hasWorkspace: false, workspaceName: null, apiKeySet, hasMap: false, lastScan: null, detectedFrameworks: [] };
      }
      const project = ws.store.findProject(ws.project.rootPath) ?? ws.project;
      return {
        hasWorkspace: true,
        workspaceName: project.name,
        apiKeySet,
        hasMap: ws.store.countNodes(project.id) > 0,
        lastScan: ws.store.getLastScan(project.id),
        detectedFrameworks: project.detectedFrameworks,
      };
    },

    'settings.get': () => settings.get(),
    'settings.save': (payload) => settings.save(payload),
    'settings.saveApiKey': (payload) => settings.setApiKey(payload.key),
    'settings.testConnection': async () => {
      const key = await settings.getApiKey();
      if (!key) return { ok: false, error: 'No API key saved yet.', models: [] };
      const { models } = settings.get();
      return testConnection(key, [models.brief, models.describe]);
    },

    'scan.preflight': (payload) => requireWorkspace().scans.preflight(payload.exclude),
    'scan.start': (payload) => ({ scanId: ui.startScan(payload.exclude) }),
    'scan.rescan': () => ({ scanId: ui.rescan() }),
    'scan.cancel': (payload) => requireWorkspace().scans.cancel(payload.scanId),
    'scan.get': (payload) => requireWorkspace().store.getScan(payload.scanId),

    'map.getOverview': () => {
      const ws = requireWorkspace();
      return ws.store.getOverview(ws.project.id);
    },
    'map.getGraph': (payload) => {
      const ws = requireWorkspace();
      return ws.reader.graph(ws.project.id, payload.routeId ?? null, payload.groupId ?? null, {
        view: payload.view ?? null,
        screenId: payload.screenId ?? null,
        databaseId: payload.databaseId ?? null,
      });
    },
    'map.getGroups': () => {
      const ws = requireWorkspace();
      return ws.reader.groups(ws.project.id);
    },
    'brief.open': () => ui.openBrief(),
    'descriptions.update': () => ui.updateDescriptions(),
    'mcp.connect': () => ui.connectClaudeCode(),
    'mcp.status': () => ({ connected: ui.claudeCodeConnected() }),
    'descriptions.getState': () => ui.descriptionsState(),

    'handoff.preview': async (payload) => {
      const ws = requireWorkspace();
      const pkg = await buildHandoff(ws.reader, ws.project.rootPath, payload.targetId, payload.prompt);
      return { markdown: pkg.markdown, characters: pkg.markdown.length };
    },
    'handoff.send': (payload) => ui.sendHandoff(payload.targetId, payload.prompt),
    'handoff.destination': async () => ({ destination: (await ui.claudeAvailable()) ? 'claude_code' : 'clipboard' }),
    'map.getFlow': (payload) => requireWorkspace().reader.flow(payload.routeId),
    'map.showRoute': (payload) => ui.showRoute(payload.routeId),
    'map.showScreen': (payload) => ui.showScreen(payload.screenId),
    'map.showDatabase': (payload) => ui.showDatabase(payload.databaseId),
    'map.showMap': () => ui.showMap(),

    'node.get': (payload) => requireWorkspace().reader.node(payload.nodeId),
    'node.getSource': async (payload) => {
      const ws = requireWorkspace();
      const location = ws.reader.location(payload.nodeId);
      return location ? readSnippet(ws.project.rootPath, location) : null;
    },
    'node.openInEditor': (payload) => ui.openInEditor(payload.nodeId),

    'search.query': (payload) => {
      const ws = requireWorkspace();
      return ws.reader.search(ws.project.id, payload.q);
    },

    'selection.set': (payload) => ui.setSelection(payload.nodeId),
    'selection.get': () => ({ nodeId: ui.getSelection() }),

    'agent.getState': () => {
      const ws = workspace();
      return ws ? ws.agent.getState() : { problem: 'no_workspace', defaultEffort: settings.agentEffort() };
    },
    'agent.listSessions': () => workspace()?.agent.listSessions() ?? [],
    'agent.getSession': (payload) => requireWorkspace().agent.getSession(payload.sessionId),
    'agent.start': async (payload) => ({ sessionId: await requireWorkspace().agent.start(payload.prompt, payload.effort, payload.planFirst) }),
    'agent.approvePlan': (payload) => requireWorkspace().agent.approvePlan(payload.sessionId),
    'plan.showOnMap': (payload) => {
      requireWorkspace().agent.showPlan(payload.sessionId, payload.step);
      ui.revealMap();
    },
    'plan.getOverlay': () => workspace()?.agent.planOverlay() ?? null,
    'plan.hide': () => requireWorkspace().agent.hidePlan(),
    'walkthrough.get': () => workspace()?.walkthroughs.current() ?? null,
    'walkthrough.close': () => requireWorkspace().walkthroughs.close(),
    'walkthrough.uncommitted': async () => {
      await requireWorkspace().agent.walkThroughUncommitted(settings.agentEffort());
      ui.revealAgent();
    },
    'agent.send': (payload) => requireWorkspace().agent.send(payload.sessionId, payload.text),
    'agent.stop': (payload) => requireWorkspace().agent.stop(payload.sessionId),
    'agent.answerPermission': (payload) => requireWorkspace().agent.answerPermission(payload.toolCallId, payload.answer),
    'agent.continue': (payload) => requireWorkspace().agent.continueRun(payload.sessionId),
    'agent.setEffort': (payload) => requireWorkspace().agent.setEffort(payload.sessionId, payload.effort),
    'agent.setUpGit': () => requireWorkspace().agent.setUpGit(),
    'agent.openSetup': () => ui.openSetup(),
    'change.getOverlay': () => workspace()?.changes.overlay() ?? null,
    'change.showOnMap': () => {
      requireWorkspace().changes.show();
      ui.revealMap();
    },
    'change.openDiff': async (payload) => {
      const file = await requireWorkspace().changes.file(payload.path);
      await ui.openDiff(payload.path, file.base, file.before, file.after);
    },
  };

  return async (request: RequestEnvelope): Promise<unknown> => {
    const handler = handlers[request.type] as ((payload: unknown) => unknown) | undefined;
    if (!handler) throw new Error(`Unknown request type: ${request.type}`);
    return handler(request.payload);
  };
}
