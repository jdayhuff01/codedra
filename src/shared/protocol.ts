// Messages between the webviews and the extension host (spec §3b and §3c).
// Requests:  webview -> host  { kind: 'request', id, type, payload }
// Responses: host -> webview  { kind: 'response', id, ok, data | error }
// Events:    host -> webview  { kind: 'event', type, payload }

export type Screen = 'welcome' | 'setup' | 'preflight' | 'progress' | 'map';

export type NodeKind =
  | 'route' | 'middleware' | 'dependency' | 'function' | 'method' | 'db' | 'external' | 'job'
  // Frontends (spec §4e). `missing` is the "No matching route" marker in the Screens view.
  | 'screen' | 'component' | 'app' | 'ui_helper' | 'missing';
/** `references`: a foreign key or relation between two tables, drawn only in the schema view. */
export type EdgeKind = 'call' | 'handler' | 'middleware' | 'dependency' | 'renders' | 'http' | 'navigates' | 'references';
export type DescriptionStatus = 'pending' | 'done' | 'stale' | 'failed';

/** A box on the map. */
export interface MapNode {
  id: string;
  kind: NodeKind;
  /** Layout column: 0 routes, 1 middleware/dependencies, 2 services, 3 data/external. */
  layer: number;
  name: string;
  filePath: string | null;
  startLine: number | null;
  endLine: number | null;
  httpMethod: string | null;
  routePath: string | null;
  routePathResolved: boolean | null;
  signature: string | null;
  params: { name: string; type: string | null }[] | null;
  returnsType: string | null;
  isAsync: boolean;
  sccId: string | null;
  description: string | null;
  descriptionStatus: DescriptionStatus;
  source: 'parser' | 'llm_inferred';
  /** Number of calls inside it the parser couldn't link. */
  unresolvedCount: number;
  /** Feature group (§4d). Null for databases and services, and before grouping has run. */
  groupId: string | null;
  /** Frontend boxes: the app folder. Null for backend code. */
  frontendApp?: string | null;
  /** Screens: the names or paths it's registered under. */
  screenNames?: string[] | null;
  /** Screens found by name rather than from navigation. */
  suggested?: boolean;
  /** Frontend boxes no screen reaches (unused code). */
  unused?: boolean;
  /** Components: how many screens show it, directly or inside other components. */
  usedOnScreens?: number;
  /** Routes, when the workspace has a frontend: no screen calls it. */
  notCalledByApp?: boolean;
  /** A table read from the models (Database Schema plan). */
  table?: TableSummary;
  /** A database read from the models: how many tables it has. */
  database?: { tables: number; orm: string };
}

/** A column as the model declares it. */
export interface SchemaColumnView {
  name: string;
  /** The attribute or field name in the code, when it differs. */
  attr: string | null;
  type: string | null;
  primaryKey: boolean;
  nullable: boolean;
  unique: boolean;
  indexed: boolean;
  default: string | null;
  foreignKey: { table: string; column: string | null; onDelete: string | null } | null;
  /** The mixin or base class it comes from. */
  from: string | null;
  line: number | null;
}

export interface TableSummary {
  tableName: string;
  orm: string;
  columns: SchemaColumnView[];
  /** No code on the map reads or writes it. */
  unused: boolean;
  /** Read and write calls into it. */
  reads: number;
  writes: number;
}

export interface TableRelationView {
  name: string;
  /** The table it points at, if it's on the map. */
  targetId: string | null;
  targetName: string;
  cardinality: 'one' | 'many' | null;
  /** Joined in code with no foreign key. */
  custom: boolean;
  through: string | null;
}

/** Code that reads or writes a table. */
export interface TableUse {
  nodeId: string;
  name: string;
  kind: NodeKind;
  access: 'read' | 'write' | null;
  callLine: number | null;
  /** The routes whose flow reaches this call. */
  routes: { id: string; name: string }[];
}

export interface TableDetail {
  tableName: string;
  model: string;
  orm: string;
  database: { id: string; name: string } | null;
  columns: SchemaColumnView[];
  constraints: string[];
  relations: TableRelationView[];
  /** Tables with a foreign key to this one. */
  referencedBy: { id: string; name: string; column: string }[];
  uses: TableUse[];
}

export interface DatabaseDetail {
  orm: string;
  /** Files the schema was read from. */
  files: string[];
  tables: { id: string; name: string; tableName: string; description: string | null; columns: number; unused: boolean }[];
  /** Feature groups that use it, with read and write counts. */
  groups: { id: string; name: string; reads: number; writes: number }[];
}

export interface FeatureGroup {
  id: string;
  name: string;
  description: string | null;
  kind: 'feature' | 'shared' | 'other';
  /** Index into the map's colour palette, stable for a group. */
  color: number;
  routeCount: number;
  nodeCount: number;
}

export interface GroupsOverview {
  groups: FeatureGroup[];
  /** Calls from one group into another, counted. */
  links: { from: string; to: string; calls: number }[];
  /** The app's screens (and App-wide), shown on the left of the Groups view. Empty without a frontend. */
  screens: { id: string; name: string; kind: 'screen' | 'app'; description: string | null; calls: number }[];
  /** Backend calls from a screen (including its components) into a group's routes, counted. */
  screenLinks: { from: string; to: string; calls: number }[];
  /** Databases read from the models, shown on the right of the Groups view (Database Schema plan). */
  databases: { id: string; name: string; description: string | null; tables: number; tableNames: string[] }[];
  /** Reads and writes from a group's code into a database's tables, counted. */
  databaseLinks: { from: string; to: string; reads: number; writes: number; calls: number }[];
}

/** An arrow on the map. */
export interface MapEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  seq: number;
  callLine: number | null;
  callText: string | null;
  fireAndForget: boolean;
  isBackEdge: boolean;
  source: 'parser' | 'llm_inferred';
  /** Frontend arrows: the action that triggers it ("Post comment"), or null for on-open calls. */
  label?: string | null;
  /** Frontend call arrows: how the call was linked to its route. */
  match?: FrontendMatch;
  /** Calls into a table: reads or writes it. */
  access?: 'read' | 'write' | null;
  /** Schema view: a relation with no foreign key behind it ("linked in code"). */
  custom?: boolean;
}

export type FrontendMatch = 'exact' | 'inferred' | 'none' | 'unresolved' | 'external';

/** A backend call a screen, component or App-wide can make (spec §4e step 7). */
export interface FrontendCallView {
  id: string;
  fromId: string;
  fromName: string;
  /** Set when the call is made inside a component the screen shows ("via Review card"). */
  componentName: string | null;
  triggerKind: 'open' | 'action';
  triggerKey: string;
  /** The action's name ("Post comment"), or "On open". */
  label: string;
  method: string | null;
  path: string | null;
  routeId: string | null;
  routeName: string | null;
  externalName: string | null;
  match: FrontendMatch;
  /** Helpers it passes through, outermost first. */
  via: { id: string; name: string }[];
  evidenceFile: string | null;
  evidenceLine: number | null;
}

/** A screen or component at the other end of a renders/navigates arrow. */
export interface ScreenLink {
  nodeId: string;
  name: string;
  kind: NodeKind;
  /** For navigation: what opens it. */
  label: string | null;
}

export interface FrontendDetail {
  calls: FrontendCallView[];
  shows: ScreenLink[];
  shownBy: ScreenLink[];
  opens: ScreenLink[];
  openedBy: ScreenLink[];
  /** Messages from the extension it listens for (for a screen, including its components'). */
  listens: { name: string; file: string | null; line: number | null; componentName: string | null }[];
}

export interface MapGraph {
  nodes: MapNode[];
  edges: MapEdge[];
  /** Set when the graph is one route's flow. */
  routeId: string | null;
  /** Set when the graph is one feature group. */
  groupId: string | null;
  /** Set when the graph is the Screens view ('screens') or one screen end to end (the screen's ID). */
  screenView?: string | null;
  /** Set when the graph is one database's schema (the database's ID). */
  schemaView?: string | null;
  /** In a group view: boxes from other groups that the group calls, shown faded. */
  contextNodeIds: string[];
  /** Every feature group, for colour tags. */
  groups: FeatureGroup[];
}

export interface FlowStepInfo {
  order: number;
  depth: number;
  edgeId: string;
  fromId: string;
  toId: string;
  toName: string;
  toKind: NodeKind;
  toDescription: string | null;
  toFilePath: string | null;
  toStartLine: number | null;
  /** What's passed at this call, in plain English. */
  dataDesc: string | null;
  edgeKind: EdgeKind;
  callText: string | null;
  callLine: number | null;
  fireAndForget: boolean;
  isBackEdge: boolean;
}

export interface FlowInfo {
  routeId: string;
  name: string;
  summary: string | null;
  summaryStatus: 'pending' | 'done' | 'stale';
  steps: FlowStepInfo[];
}

/** Whether the MCP server is running with a client set up for it. */
export interface McpStatus {
  connected: boolean;
}

/** One end of an arrow, seen from the node in the Inspector. */
export interface NodeLink {
  edgeId: string;
  nodeId: string;
  name: string;
  kind: NodeKind;
  edgeKind: EdgeKind;
  callText: string | null;
  callLine: number | null;
  fireAndForget: boolean;
  /** What's passed, in plain English (from the description pass). */
  dataDesc: string | null;
  source: 'parser' | 'llm_inferred';
}

export interface NodeDetail {
  node: MapNode & {
    throws: string[] | null;
    isExported: boolean;
    inputsDesc: { name: string; meaning: string }[] | null;
    outputsDesc: { name: string; meaning: string }[] | null;
  };
  group: FeatureGroup | null;
  callers: NodeLink[];
  callees: NodeLink[];
  /** Routes whose flow passes through this node. */
  flows: { routeId: string; name: string }[];
  unresolved: { callLine: number; callText: string; reason: string }[];
  /** Other members of its cycle group. */
  cycleMembers: { id: string; name: string }[];
  /** Screens, components and App-wide (spec §4e step 11). */
  frontend: FrontendDetail | null;
  /** Routes: the screens that call it. */
  usedBy: FrontendCallView[];
  /** Tables read from the models. */
  table?: TableDetail | null;
  /** Databases read from the models. */
  database?: DatabaseDetail | null;
}

export interface SourceSnippet {
  filePath: string;
  startLine: number;
  endLine: number;
  code: string;
  /** False if the file changed since the last scan (the lines may have moved). */
  upToDate: boolean;
}

export interface SearchHit {
  id: string;
  name: string;
  kind: NodeKind;
  filePath: string | null;
  startLine: number | null;
}

export type ScanStatus = 'queued' | 'running' | 'complete' | 'failed' | 'cancelled';
export type ScanStage =
  | 'indexing'
  | 'parsing'
  | 'resolving'
  | 'routes'
  | 'frontend'
  | 'brief'
  | 'gap_fill'
  | 'validating'
  | 'analyzing'
  | 'describing'
  | 'grouping'
  | 'reviewing';

export interface ScanInfo {
  id: string;
  type: 'full' | 'incremental';
  status: ScanStatus;
  stage: ScanStage | null;
  filesTotal: number;
  filesParsed: number;
  filesSkipped: number;
  nodesTotal: number;
  nodesDescribed: number;
  edgesTotal: number;
  edgesInferred: number;
  edgesRejected: number;
  callsUnresolved: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface ProjectStatus {
  hasWorkspace: boolean;
  workspaceName: string | null;
  apiKeySet: boolean;
  hasMap: boolean;
  lastScan: ScanInfo | null;
  detectedFrameworks: string[];
}

export interface ModelSettings {
  brief: string;
  describe: string;
}

export interface Settings {
  models: ModelSettings;
}

export interface ModelCheck {
  model: string;
  ok: boolean;
  error?: string;
}

export type TestConnectionResult =
  | { ok: true; latencyMs: number; models: ModelCheck[] }
  | { ok: false; error: string; models: ModelCheck[] };

export interface LanguageStat {
  language: string;
  files: number;
  lines: number;
  supported: boolean;
}

export interface FolderStat {
  name: string;
  files: number;
}

export interface FrameworkDetection {
  /** Frameworks with route rules in Phase 1 (express, fastapi). */
  supported: string[];
  /** Frameworks we recognise but don't map yet (e.g. django, flask). */
  unsupported: string[];
}

export interface PreflightResult {
  files: number;
  lines: number;
  languages: LanguageStat[];
  frameworks: FrameworkDetection;
  supportedFiles: number;
  skippedFiles: number;
  topLevelFolders: FolderStat[];
}

export interface RouteSummary {
  id: string;
  method: string;
  path: string;
  /** False if part of the path couldn't be worked out statically (shown as /{?}/...). */
  resolved: boolean;
  stepCount: number;
  /** File the route is registered in. */
  filePath: string | null;
  /** The flow summary is out of date. */
  stale: boolean;
  groupId: string | null;
}

export interface MapOverview {
  totals: {
    routes: number;
    functions: number;
    middleware: number;
    dependencies: number;
    databases: number;
    services: number;
    edges: number;
    unresolved: number;
    cycles: number;
    stale: number;
    parseErrors: number;
  };
  routes: RouteSummary[];
  /** Screens, for the routes list and the map (spec §4e). Empty without a frontend. */
  screens: ScreenSummary[];
  /** The three frontend findings (spec §4e step 10). Null without a frontend. */
  findings: FrontendFindings | null;
}

export interface ScreenSummary {
  id: string;
  name: string;
  filePath: string | null;
  frontendApp: string | null;
  suggested: boolean;
  /** Its description is out of date. */
  stale: boolean;
  /** Backend calls it can make (its own and its components'). */
  callCount: number;
}

export interface FrontendFindings {
  /** Calls whose path matches no backend route. */
  noMatchingRoute: number;
  /** Routes no screen calls. */
  notCalledByApp: number;
  /** Components and helpers no screen reaches. */
  unusedBoxes: number;
  /** Frontend files with nothing a screen reaches. */
  unusedFiles: string[];
}

export interface ScanStartPayload {
  /** Extra gitignore-style patterns to exclude, on top of .gitignore and the defaults. */
  exclude: string[];
}

export interface RequestMap {
  'project.getStatus': { payload: void; result: ProjectStatus };
  'settings.get': { payload: void; result: Settings };
  'settings.save': { payload: Settings; result: void };
  'settings.saveApiKey': { payload: { key: string }; result: void };
  'settings.testConnection': { payload: void; result: TestConnectionResult };
  'scan.preflight': { payload: ScanStartPayload; result: PreflightResult };
  'scan.start': { payload: ScanStartPayload; result: { scanId: string } };
  'scan.cancel': { payload: { scanId: string }; result: void };
  'scan.get': { payload: { scanId: string }; result: ScanInfo | null };
  'map.getOverview': { payload: void; result: MapOverview };
  /**
   * Everything (backend only), one route's flow, one feature group, the Screens view, one screen end to
   * end, or one database's schema.
   */
  'map.getGraph': {
    payload: { routeId?: string | null; groupId?: string | null; view?: 'screens' | 'combined' | null; screenId?: string | null; databaseId?: string | null };
    result: MapGraph;
  };
  'map.getGroups': { payload: void; result: GroupsOverview };
  /** Opens .codedra/app-brief.md in the editor. */
  'brief.open': { payload: void; result: void };
  /**
   * The Update button: runs the LLM on what's out of date only. Returns once it has started; progress
   * arrives as `descriptions.state` events.
   */
  'descriptions.update': { payload: void; result: void };
  /** The sidebar's button for "Codedra: Connect Claude Code". */
  'mcp.connect': { payload: void; result: void };
  'mcp.status': { payload: void; result: McpStatus };
  'descriptions.getState': { payload: void; result: DescriptionsState };
  /** The context package a hand-off would send, for the preview (spec §3b). */
  'handoff.preview': { payload: { targetId: string; prompt: string }; result: HandoffPreview };
  /** Saves the package to .codedra/handoffs and sends it to Claude Code, or copies it to the clipboard. */
  'handoff.send': { payload: { targetId: string; prompt: string }; result: HandoffSent };
  /** Where a hand-off would go: Claude Code in a terminal if `claude` is installed, else the clipboard. */
  'handoff.destination': { payload: void; result: { destination: 'claude_code' | 'clipboard' } };
  'map.getFlow': { payload: { routeId: string }; result: FlowInfo | null };
  'node.get': { payload: { nodeId: string }; result: NodeDetail | null };
  'node.getSource': { payload: { nodeId: string }; result: SourceSnippet | null };
  'node.openInEditor': { payload: { nodeId: string }; result: void };
  'search.query': { payload: { q: string }; result: SearchHit[] };
  /** The user selected a node (or route) in a view; every view follows. */
  'selection.set': { payload: { nodeId: string | null }; result: void };
  'selection.get': { payload: void; result: { nodeId: string | null } };
  /** Full rescan with the excludes used last time. */
  'scan.rescan': { payload: void; result: { scanId: string } };
  /** Shows a route's flow on the map. */
  'map.showRoute': { payload: { routeId: string }; result: void };
  /** Opens the map on one screen end to end (used by the Inspector and the routes list). */
  'map.showScreen': { payload: { screenId: string }; result: void };
  /** Opens the map on one database's tables and how they link (Database Schema plan). */
  'map.showDatabase': { payload: { databaseId: string }; result: void };
  /** Opens the map, centred on the current selection. */
  'map.showMap': { payload: void; result: void };

  // The agent (Phase 2 spec §9b).
  /** Whether the agent can start, and if not, why. */
  'agent.getState': { payload: void; result: AgentState };
  'agent.listSessions': { payload: void; result: AgentSessionSummary[] };
  'agent.getSession': { payload: { sessionId: string }; result: AgentSessionView | null };
  /** `planFirst`: start in plan mode, so nothing changes until the user approves a plan. */
  'agent.start': { payload: { prompt: string; effort: AgentEffort; planFirst: boolean }; result: { sessionId: string } };
  'agent.approvePlan': { payload: { sessionId: string }; result: void };
  /** Opens the map with this session's plan on it. `step` (from 1) highlights that step's boxes. */
  'plan.showOnMap': { payload: { sessionId: string; step: number | null }; result: void };
  /** The plan the map is showing, if any. */
  'plan.getOverlay': { payload: void; result: PlanOverlay | null };
  'plan.hide': { payload: void; result: void };
  /** The walkthrough the map is showing, checked against the map as it is now. */
  'walkthrough.get': { payload: void; result: Walkthrough | null };
  'walkthrough.close': { payload: void; result: void };
  /** The agent walks through what isn't committed (uses the API key). */
  'walkthrough.uncommitted': { payload: void; result: void };
  /** A message to a session. While the agent is working it is added at its next turn. */
  'agent.send': { payload: { sessionId: string; text: string }; result: void };
  'agent.stop': { payload: { sessionId: string }; result: void };
  'agent.answerPermission': { payload: { toolCallId: string; answer: PermissionAnswer }; result: void };
  /** Carry on after a budget or turn-limit pause. */
  'agent.continue': { payload: { sessionId: string }; result: void };
  'agent.setEffort': { payload: { sessionId: string; effort: AgentEffort }; result: void };
  /** `git init` and a first commit, for a folder that isn't a repository yet. */
  'agent.setUpGit': { payload: void; result: void };
  /** Opens the Setup screen (to add an API key). */
  'agent.openSetup': { payload: void; result: void };
  /** Copies the change onto the user's files. With conflicts and `allowConflicts` false, nothing is written. */
  'change.getOverlay': { payload: void; result: ChangeOverlay | null };
  'change.showOnMap': { payload: void; result: void };
  /** `path`: a changed file, as the change lists it. */
  'change.openDiff': { payload: { path: string }; result: void };
}

export type RequestType = keyof RequestMap;
export type RequestPayload<T extends RequestType> = RequestMap[T]['payload'];
export type RequestResult<T extends RequestType> = RequestMap[T]['result'];

export interface ScanProgressEvent {
  scanId: string;
  stage: ScanStage;
  done: number;
  total: number;
  tokens: number;
  costUsd: number;
}

export interface EventMap {
  'scan.progress': ScanProgressEvent;
  'scan.completed': ScanInfo;
  'scan.failed': { scanId: string; stage: ScanStage | null; error: string };
  /** Host asks the webview to show a screen (e.g. a command was run while the panel was open). */
  navigate: { screen: Screen; scanId?: string };
  /** The map changed (parser map saved, or an update): views re-fetch. Empty lists mean "everything". */
  'map.updated': { changedNodeIds: string[]; removedNodeIds: string[] };
  /** A node was selected in one view (map, Inspector, routes list, editor): all views follow. */
  'selection.changed': { nodeId: string | null };
  /** Show this route's flow on the map (e.g. clicked in the routes list). */
  'map.focusRoute': { routeId: string };
  /** Show one screen end to end (e.g. clicked in the routes list). */
  'map.focusScreen': { screenId: string };
  /** Show one database's schema. */
  'map.focusDatabase': { databaseId: string };
  /** The Update button's state: how many boxes are out of date, and whether an update is running. */
  'descriptions.state': DescriptionsState;
  'mcp.status': McpStatus;
  /**
   * The agent's reply as it is written. `note` is a progress note between tool calls. `reset` means the
   * reply is being asked for again, so what has arrived so far should be dropped.
   */
  'agent.delta': { sessionId: string; kind: 'text' | 'note' | 'reset'; text: string };
  /** Something about a session changed (a message, a tool call, its status, its change): fetch it again. */
  'agent.updated': { sessionId: string };
  /** The plan on the map changed (a new plan, a step ticked, or it was hidden). */
  'plan.overlay': PlanOverlay | null;
  'walkthrough.overlay': Walkthrough | null;
  'change.overlay': ChangeOverlay | null;
}

export type AgentEffort = 'low' | 'medium' | 'high' | 'xhigh';

/** `waiting_user`: it needs an answer (a command to approve, or whether to carry on). */
export type AgentStatus = 'running' | 'waiting_user' | 'idle' | 'stopped' | 'failed';

export type ToolCallStatus = 'running' | 'ok' | 'error' | 'denied' | 'blocked_plan_mode' | 'cancelled';

export type PermissionAnswer = 'once' | 'always' | 'deny';

export interface AgentState {
  /** Why the agent can't start, or null when it can. */
  problem: 'no_workspace' | 'no_api_key' | 'no_repository' | 'no_commits' | null;
  /** The effort a new session starts with. */
  defaultEffort: AgentEffort;
}

export interface AgentSessionSummary {
  id: string;
  title: string;
  status: AgentStatus;
  costUsd: number;
  updatedAt: string;
}

/** One entry in the chat, oldest first. */
export type AgentItem =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  /** A progress note the model wrote between tool calls. */
  | { kind: 'note'; text: string }
  | { kind: 'tool'; id: string; tool: string; title: string; status: ToolCallStatus; preview: string | null };

export type PlanStepStatus = 'pending' | 'in_progress' | 'done' | 'skipped';

/** A box a plan step touches. */
export interface PlanBox {
  /** The box on the map, or null for one the step will create. */
  nodeId: string | null;
  name: string;
  filePath: string | null;
  groupId: string | null;
}

export interface PlanStep {
  title: string;
  description: string;
  status: PlanStepStatus;
  /** What the agent said when it marked the step. */
  note: string | null;
  boxes: PlanBox[];
}

export interface AgentPlan {
  summary: string;
  approved: boolean;
  steps: PlanStep[];
}

export interface PlanOverlay {
  sessionId: string;
  plan: AgentPlan;
  /** The step to highlight, counting from 1. */
  focusStep: number | null;
  /** Goes up each time the user asks to look at a step, so asking twice works. */
  focusSeq: number;
}

export interface WalkthroughStep {
  nodeId: string;
  name: string;
  /** What happens at this step, in the agent's words. */
  note: string;
  /** Example data arriving at this step, made up by the agent to illustrate. Null when it gave none. */
  example: string | null;
  /** The boxes the data travels through to get here, from an earlier step's to this one's. Empty when no arrow joins it. */
  path: string[];
  /** False once a rescan has removed the box. */
  onMap: boolean;
  /**
   * How an arrow on the map joins it to an earlier step: found in the code, inferred by the AI, or not at
   * all ("unconfirmed"). The first step has nothing to join.
   */
  link: 'start' | 'parser' | 'inferred' | 'unconfirmed';
  /** Components a screen's call goes through, when that is what joins it. */
  via: string[];
}

/** An explanation drawn on the map (map_show): a path through it, step by step. */
export interface Walkthrough {
  /** Goes up with each one shown. */
  id: number;
  title: string;
  steps: WalkthroughStep[];
  /** The boxes to light: the steps' and any components between them. */
  boxIds: string[];
  /** Some of them are screens or components. */
  withScreens: boolean;
}

/** What the agent is waiting for. */
export type AgentPending =
  /** A proposed plan, to approve or comment on. */
  | { kind: 'plan' }
  | { kind: 'permission'; toolCallId: string; command: string; reason: string; canRemember: boolean; prefixes: string[] }
  | { kind: 'budget'; spentUsd: number; budgetUsd: number; addUsd: number }
  | { kind: 'turns'; turns: number };

export interface ChangedFileInfo {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  added: number;
  removed: number;
}

/** A box that differs from the branch on GitHub (Phase 2 spec §6a). */
export interface DiffBox {
  /** The box's ID on the map. "change:" or "removed:" marks one the map doesn't have. */
  id: string;
  /** The parser's key for it. */
  key: string;
  name: string;
  kind: NodeKind;
  filePath: string | null;
  groupId: string | null;
  /** The changed file it's in, for opening its diff. */
  diffPath: string | null;
  /** Removed boxes only: enough to draw them. */
  node?: MapNode;
}

export interface DiffArrow {
  id: string;
  fromId: string;
  toId: string;
  fromKey: string;
  toKey: string;
  from: string;
  to: string;
  kind: EdgeKind;
  callText: string | null;
  callLine: number | null;
  access?: 'read' | 'write' | null;
  /** Added with map_add_link: the parser can't see it. */
  inferred?: boolean;
}

/** How the map of the user's files differs from the map of their branch on GitHub. */
export interface MapDiff {
  added: DiffBox[];
  changed: DiffBox[];
  removed: DiffBox[];
  arrowsAdded: DiffArrow[];
  arrowsRemoved: DiffArrow[];
  /** Unchanged boxes upstream of a changed or removed one. */
  impact: string[];
}

/** Everything that differs from the branch on GitHub, committed or not. */
export interface ChangeOverlay {
  /** What it's compared with, such as `origin/main`. */
  base: string;
  /** Paths are relative to the open folder. */
  files: ChangedFileInfo[];
  linesAdded: number;
  linesRemoved: number;
  /** What it does to the map, in words ("2 functions changed, 1 new route"). Null if nothing on it. */
  mapSummary: string | null;
  diff: MapDiff;
  /** Goes up each time the user asks to see it. */
  focusSeq: number;
}

export interface AgentSessionView {
  id: string;
  title: string;
  status: AgentStatus;
  /** Why it failed or stopped early. */
  error: string | null;
  model: string;
  effort: AgentEffort;
  /** In `plan` mode the agent can read but not change anything. */
  mode: 'plan' | 'build';
  plan: AgentPlan | null;
  costUsd: number;
  budgetUsd: number;
  items: AgentItem[];
  pending: AgentPending | null;
  /** Messages sent while it was working, not yet read. */
  queued: string[];
}

export interface HandoffPreview {
  markdown: string;
  /** Rough size, so the user can see how much context goes with the request. */
  characters: number;
}

export interface HandoffSent {
  destination: 'claude_code' | 'clipboard';
  /** Relative to the workspace root. */
  filePath: string;
}

export interface DescriptionsState {
  /** Boxes never described, failed, or stale. */
  outdated: number;
  running: boolean;
  /** While running: what it's doing, e.g. "Describing 4 of 12". */
  detail: string | null;
  /** How an Update that just ended went. Sent once, when it ends. */
  outcome?: { message: string; failed: boolean } | null;
}

export type EventType = keyof EventMap;

export interface RequestEnvelope<T extends RequestType = RequestType> {
  kind: 'request';
  id: string;
  type: T;
  payload: RequestPayload<T>;
}

export type ResponseEnvelope =
  | { kind: 'response'; id: string; ok: true; data: unknown }
  | { kind: 'response'; id: string; ok: false; error: string };

export interface EventEnvelope<T extends EventType = EventType> {
  kind: 'event';
  type: T;
  payload: EventMap[T];
}

export type HostToWebviewMessage = ResponseEnvelope | EventEnvelope;
