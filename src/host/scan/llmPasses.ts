// The LLM half of a scan (spec §4 "Full scan order" and §5), after the parser map is saved. Full scans
// and incremental updates share it:
//   app brief → gap fill → validate → analyze graph and rebuild flows → describe new functions →
//   impact review of changed ones → describe what's still stale, then flows → group features.
// Everything is incremental by nature: only open calls, undescribed or stale functions, and ungrouped
// routes cost anything, so a run with nothing changed makes no calls.
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import type { ScanStage } from '../../shared/protocol';
import { BRIEF_PATH, ensureBrief } from '../llm/briefAgent';
import { LlmClient, type Transport } from '../llm/client';
import { clearCodeCache } from '../llm/code';
import { describeAll, inScope } from '../llm/describer';
import { describeFrontend, frontendNeedsDescribing } from '../llm/frontendDescriber';
import { buildDigest } from '../llm/digest';
import { runGapFill } from '../llm/gapFill';
import { groupFeatures } from '../llm/grouper';
import { reviewChanges } from '../llm/impactReview';
import type { LlmStore } from '../store/llmStore';
import type { MapReader } from '../store/mapReader';
import type { ProjectRow, Store } from '../store/store';

export interface LlmSetup {
  transport: Transport;
  models: { brief: string; describe: string };
}

export interface LlmPassOptions {
  store: Store;
  llmStore: LlmStore;
  reader: MapReader;
  project: ProjectRow;
  scanId: string;
  setup: LlmSetup;
  signal?: AbortSignal;
  onStage: (stage: ScanStage) => void;
  onProgress: (stage: ScanStage, done: number, total: number) => void;
  /** `incremental` never writes a brief from scratch: without one, the LLM stages wait for a full scan. */
  mode?: 'full' | 'incremental';
  /**
   * `everything` (Update and Rescan) also rewrites descriptions that are stale only because the brief
   * was edited. `auto` leaves those for later.
   */
  scope?: 'auto' | 'everything';
  /** flowmap.descriptionApprovalLimit: ask before updating more functions than this at once (null = unlimited). */
  approvalLimit?: number | null;
  /** Asks the user whether to go ahead with `count` description updates. */
  confirm?: (count: number) => Promise<boolean>;
}

export interface LlmPassResult {
  /** Why the LLM stages stopped early, if they did. */
  skipped: null | 'no_brief' | 'declined';
  briefGenerated: boolean;
  /** The brief file was edited since it was last used: descriptions were marked stale. */
  briefChanged: boolean;
  edgesInferred: number;
  edgesRejected: number;
  described: number;
  descriptionsFailed: number;
  flowsSummarized: number;
  reviewed: number;
  keptByReview: number;
  flaggedByReview: number;
  groups: number;
}

export async function runLlmPasses(o: LlmPassOptions): Promise<LlmPassResult> {
  const { store, llmStore, reader, project, scanId, setup, signal } = o;
  const root = project.rootPath;
  const result: LlmPassResult = {
    skipped: null,
    briefGenerated: false,
    briefChanged: false,
    edgesInferred: 0,
    edgesRejected: 0,
    described: 0,
    descriptionsFailed: 0,
    flowsSummarized: 0,
    reviewed: 0,
    keptByReview: 0,
    flaggedByReview: 0,
    groups: 0,
  };
  if (o.mode === 'incremental' && !existsSync(path.join(root, BRIEF_PATH))) {
    result.skipped = 'no_brief';
    return result;
  }
  clearCodeCache();
  const llm = new LlmClient(setup.transport, (record) => llmStore.logCall(project.id, scanId, record));
  const approve = async (count: number) => {
    if (!o.approvalLimit || count <= o.approvalLimit || !o.confirm) return true;
    return o.confirm(count);
  };

  // App brief: reused if .flowmap/app-brief.md exists. An edit since last time marks descriptions stale.
  o.onStage('brief');
  o.onProgress('brief', 0, 1);
  const digest = await buildDigest(store, llmStore, reader, project.id, root);
  const brief = await ensureBrief({
    root,
    projectName: project.name || path.basename(root),
    llm,
    model: setup.models.brief,
    digest,
    files: llmStore.files(project.id).map((f) => f.path),
    signal,
  });
  const previousHash = llmStore.briefHash(project.id);
  if (previousHash && previousHash !== brief.hash) {
    llmStore.markAllStaleForBrief(project.id);
    result.briefChanged = true;
  }
  llmStore.setBriefHash(project.id, brief.hash);
  result.briefGenerated = brief.generated;
  o.onProgress('brief', 1, 1);

  // Gap fill on calls not settled yet, each proposal checked against the code before it's saved.
  o.onStage('gap_fill');
  const routeNodes = reader.graph(project.id, null).nodes.filter((n) => n.kind === 'route');
  const routePaths = new Map(routeNodes.map((n) => [n.id, n.routePath ?? '']));
  const gaps = await runGapFill({
    llm,
    store: llmStore,
    projectId: project.id,
    root,
    model: setup.models.brief,
    brief: brief.text,
    routePaths,
    routes: routeNodes.map((n) => ({ id: n.id, method: n.httpMethod ?? 'GET', path: n.routePath ?? '', filePath: n.filePath, line: n.startLine })),
    signal,
    onProgress: (done, total) => o.onProgress('gap_fill', done, total),
  });
  result.edgesInferred = gaps.inferred;
  result.edgesRejected = gaps.rejected;
  o.onStage('validating');
  llmStore.setScanCounts(scanId, { edgesInferred: gaps.inferred, edgesRejected: gaps.rejected, callsUnresolved: llmStore.unresolvedCount(project.id) });

  // New edges can close cycles and extend flows.
  o.onStage('analyzing');
  store.refreshAnalysis(project.id);

  const scope = o.scope ?? 'auto';
  const nodes = llmStore.codeNodes(project.id);
  const fresh = nodes.filter((n) => inScope(n, 'new')).length;
  // Changed functions with a description always go through the review, whatever the scope.
  const changed = nodes.filter((n) => n.status === 'stale' && n.staleReason === 'code_changed' && n.description);
  const frontendTodo = llmStore.frontendBoxes(project.id).filter((b) => frontendNeedsDescribing(b, scope)).length;
  if (!(await approve(fresh + changed.length + frontendTodo))) {
    result.skipped = 'declined';
    return result;
  }

  // New functions first, so the review sees descriptions for anything a changed function now calls.
  o.onStage('describing');
  const first = await describeAll({ ...describeOptions(o, llm, brief.text), scope: 'new' });

  // Changed functions: one conservative review instead of rewriting everything around them.
  if (changed.length) {
    o.onStage('reviewing');
    const review = await reviewChanges({ llm, store: llmStore, projectId: project.id, root, model: setup.models.describe, brief: brief.text, changed, signal });
    result.reviewed = changed.length;
    result.keptByReview = review.kept;
    result.flaggedByReview = review.flaggedNeighbors + review.flaggedFlows;
    if (!(await approve(review.flaggedNeighbors + review.flaggedFlows + review.unsettled))) {
      result.skipped = 'declined';
      return result;
    }
  }

  o.onStage('describing');
  const rest = await describeAll({ ...describeOptions(o, llm, brief.text), scope });
  result.described = first.described + rest.described;
  result.descriptionsFailed = rest.failed;
  result.flowsSummarized = rest.flows;

  // Screens, components and App-wide: after the flows, so each backend call comes with its route's summary.
  const frontend = await describeFrontend({
    llm,
    store: llmStore,
    projectId: project.id,
    root,
    model: setup.models.describe,
    brief: brief.text,
    scope,
    signal,
    onProgress: (done, total) => o.onProgress('describing', done, total),
  });
  result.described += frontend.described;
  result.descriptionsFailed += frontend.failed;
  llmStore.setScanCounts(scanId, { nodesDescribed: llmStore.countDescribed(project.id) });

  o.onStage('grouping');
  const grouping = await groupFeatures({
    llm,
    store: llmStore,
    projectId: project.id,
    model: setup.models.brief,
    brief: brief.text,
    input: { ...llmStore.groupingInput(project.id), existingGroups: llmStore.groups(project.id), existingAssignments: llmStore.groupAssignments(project.id) },
    signal,
  });
  result.groups = grouping.groups;
  return result;
}

function describeOptions(o: LlmPassOptions, llm: LlmClient, brief: string) {
  return {
    llm,
    store: o.llmStore,
    projectId: o.project.id,
    root: o.project.rootPath,
    model: o.setup.models.describe,
    brief,
    signal: o.signal,
    onProgress: (done: number, total: number) => o.onProgress('describing', done, total),
  };
}
