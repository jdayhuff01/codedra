// Messages between the webviews and the extension host (spec §3b and §3c).
// Requests:  webview -> host  { kind: 'request', id, type, payload }
// Responses: host -> webview  { kind: 'response', id, ok, data | error }
// Events:    host -> webview  { kind: 'event', type, payload }

export type Screen = 'welcome' | 'setup' | 'preflight' | 'progress' | 'map';

export type NodeKind = 'route' | 'middleware' | 'dependency' | 'function' | 'method' | 'db' | 'external' | 'job';
export type EdgeKind = 'call' | 'handler' | 'middleware' | 'dependency';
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
}

export interface MapGraph {
  nodes: MapNode[];
  edges: MapEdge[];
  /** Set when the graph is one route's flow. */
  routeId: string | null;
  /** Set when the graph is one feature group. */
  groupId: string | null;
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
  'map.getGraph': { payload: { routeId?: string | null; groupId?: string | null }; result: MapGraph };
  'map.getGroups': { payload: void; result: GroupsOverview };
  /** Opens .flowmap/app-brief.md in the editor. */
  'brief.open': { payload: void; result: void };
  /**
   * The Update button: runs the LLM on what's out of date only. Returns once it has started; progress
   * arrives as `descriptions.state` events.
   */
  'descriptions.update': { payload: void; result: void };
  'descriptions.getState': { payload: void; result: DescriptionsState };
  /** The context package a hand-off would send, for the preview (spec §3b). */
  'handoff.preview': { payload: { targetId: string; prompt: string }; result: HandoffPreview };
  /** Saves the package to .flowmap/handoffs and sends it to Claude Code, or copies it to the clipboard. */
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
  /** Opens the map, centred on the current selection. */
  'map.showMap': { payload: void; result: void };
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
  /** The Update button's state: how many boxes are out of date, and whether an update is running. */
  'descriptions.state': DescriptionsState;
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
