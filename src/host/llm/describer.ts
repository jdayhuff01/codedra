// Describer (spec §4): plain-English descriptions, written from the bottom of the call chain up so
// each one builds on the functions it calls. A cycle (strongly connected component) is described in
// one call. Flow summaries come last, built from the step descriptions.
import type { DescribeTarget, EdgeInfo, LlmStore } from '../store/llmStore';
import { LlmCancelledError, LlmFatalError, type LlmClient } from './client';
import { numberedRange } from './code';

const MAX_CODE_LINES = 200;
const GROUP_CHUNK = 8;

const NODE_SYSTEM = `You write the descriptions on Codedra, a map of a codebase's routes and functions. Readers understand software but haven't read this code, and use the map to see what the app does without reading every file.

For each function:
- description: 1-3 plain sentences on what it does and why, in the app's own terms (use the app brief). Mention what it changes outside itself: database writes, calls to external services, jobs it queues, errors it raises. Don't narrate the code line by line, and don't start with "This function".
- inputs: what each parameter means in the app (not its type).
- outputs: what it returns, and any side effect a caller relies on. An empty list if neither.
- calls: for each numbered call listed, a few words on what is passed (e.g. "the order total in cents and the card"). Use only the numbers listed.

Base everything on the code shown and the descriptions of the functions it calls. If something is unclear, say less rather than guess.`;

const FLOW_SYSTEM = `You write the flow summaries on Codedra, a map of a codebase's routes. A flow is everything that happens when a route is called, step by step. Write 2-4 plain sentences on what the route does for the user, the important steps in order (checks, data read or written, services called, work queued for later), and what it returns. Use the app's terms from the brief. Don't list every step.`;

const IO_ITEM = { type: 'object', additionalProperties: false, required: ['name', 'meaning'], properties: { name: { type: 'string' }, meaning: { type: 'string' } } };
const CALL_ITEM = { type: 'object', additionalProperties: false, required: ['call', 'data'], properties: { call: { type: 'integer' }, data: { type: 'string' } } };
const DESCRIPTION = {
  type: 'object',
  additionalProperties: false,
  required: ['description', 'inputs', 'outputs', 'calls'],
  properties: {
    description: { type: 'string' },
    inputs: { type: 'array', items: IO_ITEM },
    outputs: { type: 'array', items: IO_ITEM },
    calls: { type: 'array', items: CALL_ITEM },
  },
};
const NODE_SCHEMA = DESCRIPTION;
const GROUP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['members'],
  properties: {
    members: {
      type: 'array',
      items: { ...DESCRIPTION, required: ['member', ...DESCRIPTION.required], properties: { member: { type: 'integer' }, ...DESCRIPTION.properties } },
    },
  },
};
const FLOW_SCHEMA = { type: 'object', additionalProperties: false, required: ['summary'], properties: { summary: { type: 'string' } } };

interface Description {
  description: string;
  inputs: { name: string; meaning: string }[];
  outputs: { name: string; meaning: string }[];
  calls: { call: number; data: string }[];
}

export interface DescribeOptions {
  llm: LlmClient;
  store: LlmStore;
  projectId: string;
  root: string;
  model: string;
  brief: string;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
  /**
   * What to write:
   * - `new`: functions never described (or that failed), no flow summaries. Runs before the impact review.
   * - `auto` (default): everything not up to date, except what's stale only because the app brief was
   *   edited (spec §5: that waits for the user to run Refresh Descriptions).
   * - `everything`: all of it, brief edits included.
   */
  scope?: 'new' | 'auto' | 'everything';
}

/** Does this node need writing in this scope? */
export function inScope(node: { status: string; staleReason: string | null }, scope: DescribeOptions['scope'] = 'auto'): boolean {
  if (node.status === 'done') return false;
  if (scope === 'new') return node.status === 'pending' || node.status === 'failed';
  if (scope === 'auto') return node.staleReason !== 'brief_changed';
  return true;
}

export interface DescribeResult {
  described: number;
  failed: number;
  flows: number;
}

export async function describeAll(options: DescribeOptions): Promise<DescribeResult> {
  const { store, projectId } = options;
  store.describeDataNodes(projectId);
  const nodes = store.codeNodes(projectId);
  const edges = store.edges(projectId);
  const scope = options.scope ?? 'auto';
  const flows =
    scope === 'new'
      ? []
      : store.flowsToSummarize(projectId).filter((f) => scope === 'everything' || f.staleReason !== 'brief_changed');
  const units = planUnits(nodes, edges, (n) => inScope(n, scope));
  const todo = units.filter((u) => u.needsWork);
  const total = todo.reduce((n, u) => n + u.members.length, 0) + flows.length;
  const result: DescribeResult = { described: 0, failed: 0, flows: 0 };
  let done = 0;
  const tick = (n: number) => {
    done += n;
    options.onProgress?.(done, total);
  };
  options.onProgress?.(0, total);

  // Bottom-up, in parallel: a unit starts once every unit it calls is finished.
  await runInOrder(todo, async (unit) => {
    const summaries = store.nodeSummaries(projectId);
    try {
      const chunks = chunk(unit.members, GROUP_CHUNK);
      for (const members of chunks) {
        const written = members.length === 1 && unit.members.length === 1
          ? await describeOne(options, members[0], edges, summaries)
          : await describeGroup(options, members, unit.members, edges, summaries);
        result.described += written;
        result.failed += members.length - written;
      }
    } catch (err) {
      if (err instanceof LlmFatalError || err instanceof LlmCancelledError || options.signal?.aborted) throw err;
      for (const m of unit.members) store.markDescriptionFailed(m.id);
      result.failed += unit.members.length;
    }
    tick(unit.members.length);
  });

  // Flow summaries, once every step is described.
  const summaries = store.nodeSummaries(projectId);
  await Promise.all(
    flows.map(async (flow) => {
      try {
        await summarizeFlow(options, flow, edges, summaries);
        result.flows++;
      } catch (err) {
        if (err instanceof LlmFatalError || err instanceof LlmCancelledError || options.signal?.aborted) throw err;
        store.markFlowFailed(flow.routeId);
      }
      tick(1);
    }),
  );
  return result;
}

// ---- planning ----

export interface Unit {
  id: string;
  members: DescribeTarget[];
  needsWork: boolean;
  /** Units this one calls (must be described first). */
  dependsOn: Set<string>;
}

/** One unit per function, or per cycle group; with the units each one calls. */
export function planUnits(nodes: DescribeTarget[], edges: EdgeInfo[], needs: (n: DescribeTarget) => boolean = (n) => n.status !== 'done'): Unit[] {
  const unitOf = new Map<string, string>();
  const units = new Map<string, Unit>();
  for (const n of nodes) {
    const id = n.sccId ?? n.id;
    unitOf.set(n.id, id);
    const unit = units.get(id) ?? { id, members: [], needsWork: false, dependsOn: new Set() };
    unit.members.push(n);
    if (needs(n)) unit.needsWork = true;
    units.set(id, unit);
  }
  for (const e of edges) {
    const from = unitOf.get(e.from);
    const to = unitOf.get(e.to);
    if (from && to && from !== to && !e.isBackEdge) units.get(from)!.dependsOn.add(to);
  }
  return [...units.values()];
}

/** Runs each unit after the units it depends on. Dependencies that need no work count as done. */
async function runInOrder(todo: Unit[], run: (unit: Unit) => Promise<void>): Promise<void> {
  const pending = new Map(todo.map((u) => [u.id, u]));
  const waitingOn = new Map(todo.map((u) => [u.id, new Set([...u.dependsOn].filter((d) => pending.has(d)))]));
  const running = new Map<string, Promise<void>>();
  while (pending.size || running.size) {
    for (const [id, unit] of pending) {
      if (waitingOn.get(id)!.size === 0) {
        pending.delete(id);
        running.set(
          id,
          run(unit).then(() => {
            running.delete(id);
            for (const deps of waitingOn.values()) deps.delete(id);
          }),
        );
      }
    }
    if (!running.size) {
      // Only possible with a dependency cycle between units (shouldn't happen: cycles are grouped).
      for (const deps of waitingOn.values()) deps.clear();
      continue;
    }
    await Promise.race(running.values());
  }
}

// ---- one function ----

async function describeOne(
  options: DescribeOptions,
  node: DescribeTarget,
  edges: EdgeInfo[],
  summaries: ReturnType<LlmStore['nodeSummaries']>,
): Promise<number> {
  const { text, calls } = await nodeContext(options.root, node, edges, summaries);
  const reply = await options.llm.json<Description>(
    {
      purpose: 'describe_node',
      targetId: node.id,
      model: options.model,
      system: [NODE_SYSTEM, `App brief:\n${options.brief}`],
      messages: [{ role: 'user', content: `${text}\n\nDescribe this function.` }],
      maxTokens: 6_000,
      effort: 'low',
      signal: options.signal,
    },
    NODE_SCHEMA,
  );
  return save(options.store, node, reply, calls) ? 1 : 0;
}

async function describeGroup(
  options: DescribeOptions,
  members: DescribeTarget[],
  allMembers: DescribeTarget[],
  edges: EdgeInfo[],
  summaries: ReturnType<LlmStore['nodeSummaries']>,
): Promise<number> {
  const parts: string[] = [];
  const callLists: EdgeInfo[][] = [];
  for (let i = 0; i < members.length; i++) {
    const { text, calls } = await nodeContext(options.root, members[i], edges, summaries);
    parts.push(`# Member ${i + 1}\n${text}`);
    callLists.push(calls);
  }
  const others = allMembers.filter((m) => !members.includes(m));
  const intro = `These ${members.length} functions call each other (a cycle), so they're described together.${
    others.length ? ` Other members of the same cycle, described separately: ${others.map((o) => `${o.name} ${o.signature ?? ''}`).join('; ')}.` : ''
  }`;
  const reply = await options.llm.json<{ members: (Description & { member: number })[] }>(
    {
      purpose: 'describe_group',
      targetId: members[0].sccId,
      model: options.model,
      system: [NODE_SYSTEM, `App brief:\n${options.brief}`],
      messages: [{ role: 'user', content: `${intro}\n\n${parts.join('\n\n')}\n\nDescribe every member, numbered as above.` }],
      maxTokens: 12_000,
      effort: 'low',
      signal: options.signal,
    },
    GROUP_SCHEMA,
  );
  let written = 0;
  members.forEach((m, i) => {
    const d = reply.members?.find((x) => x.member === i + 1);
    if (d && save(options.store, m, d, callLists[i])) written++;
    else options.store.markDescriptionFailed(m.id);
  });
  return written;
}

/** The prompt text for one function, and its outgoing call edges in the numbered order shown. */
async function nodeContext(
  root: string,
  node: DescribeTarget,
  edges: EdgeInfo[],
  summaries: ReturnType<LlmStore['nodeSummaries']>,
): Promise<{ text: string; calls: EdgeInfo[] }> {
  const code = node.filePath && node.startLine ? await numberedRange(root, node.filePath, node.startLine, node.endLine ?? node.startLine, MAX_CODE_LINES) : null;
  const calls = edges.filter((e) => e.from === node.id).sort((a, b) => a.seq - b.seq);
  const callers = edges.filter((e) => e.to === node.id).slice(0, 12);
  const line = (id: string) => {
    const s = summaries.get(id);
    if (!s) return '?';
    return `${s.name}${s.kind === 'db' ? ' (database)' : s.kind === 'external' ? ' (external service)' : ''}${s.description ? `: ${s.description}` : ''}`;
  };
  const text = [
    `Function: ${node.name} (${node.kind})`,
    `File: ${node.filePath ?? '?'}${node.startLine ? `, lines ${node.startLine}-${node.endLine ?? node.startLine}` : ''}`,
    node.signature ? `Signature: ${node.signature}` : '',
    node.throws.length ? `Raises: ${node.throws.join(', ')}` : '',
    code ? `Code:\n\`\`\`\n${code}\n\`\`\`` : 'Code: (not available)',
    calls.length
      ? `Calls, in order:\n${calls.map((c, i) => `${i + 1}. ${line(c.to)}\n   at line ${c.callLine ?? '?'}: ${c.callText ?? ''}${c.fireAndForget ? ' (not awaited: runs later)' : ''}`).join('\n')}`
      : 'Calls: nothing else on the map.',
    callers.length ? `Called by: ${callers.map((c) => summaries.get(c.from)?.name ?? '?').join(', ')}` : 'Called by: nothing on the map (an entry point, or called from outside the parsed code).',
  ]
    .filter(Boolean)
    .join('\n');
  return { text, calls };
}

function save(store: LlmStore, node: DescribeTarget, d: Description, calls: EdgeInfo[]): boolean {
  if (!d || typeof d.description !== 'string' || !d.description.trim()) return false;
  store.writeDescription(node.id, {
    description: d.description.trim(),
    inputs: Array.isArray(d.inputs) ? d.inputs : [],
    outputs: Array.isArray(d.outputs) ? d.outputs : [],
    bodyHash: node.bodyHash,
  });
  for (const c of Array.isArray(d.calls) ? d.calls : []) {
    const edge = calls[c.call - 1];
    if (edge && typeof c.data === 'string' && c.data.trim()) store.writeEdgeData(edge.id, c.data.trim());
  }
  return true;
}

// ---- flows ----

async function summarizeFlow(
  options: DescribeOptions,
  flow: { routeId: string; name: string },
  edges: EdgeInfo[],
  summaries: ReturnType<LlmStore['nodeSummaries']>,
): Promise<void> {
  const steps = options.store.flowSteps(flow.routeId);
  const byId = new Map(edges.map((e) => [e.id, e]));
  const lines = steps.map((s) => {
    const e = byId.get(s.edgeId);
    const target = e ? summaries.get(e.to) : undefined;
    const role = e && e.kind !== 'call' ? ` [${e.kind}]` : '';
    const flags = `${e?.fireAndForget ? ' (runs later)' : ''}${e?.isBackEdge ? ' (loops back)' : ''}`;
    return `${'  '.repeat(s.depth)}- ${target?.name ?? '?'}${role}${flags}${target?.description ? `: ${target.description}` : ''}`;
  });
  const route = summaries.get(flow.routeId);
  const reply = await options.llm.json<{ summary: string }>(
    {
      purpose: 'describe_flow',
      targetId: flow.routeId,
      model: options.model,
      system: [FLOW_SYSTEM, `App brief:\n${options.brief}`],
      messages: [
        {
          role: 'user',
          content: `Route: ${flow.name}${route?.filePath ? ` (registered in ${route.filePath})` : ''}\n\nSteps, in order (indented steps are called by the step above):\n${lines.join('\n') || '(no steps found)'}\n\nSummarize this flow.`,
        },
      ],
      maxTokens: 4_000,
      effort: 'low',
      signal: options.signal,
    },
    FLOW_SCHEMA,
  );
  if (!reply.summary?.trim()) throw new Error('Empty flow summary');
  options.store.writeFlowSummary(flow.routeId, reply.summary.trim());
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
