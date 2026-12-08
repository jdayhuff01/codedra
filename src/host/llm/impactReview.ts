// ImpactReviewer (spec §5): keeps descriptions current after code changes with as few LLM calls as
// possible. One conservative review call per batch looks at the changed functions (with code) and
// their neighbours up and down the call chain (descriptions only), and says what is now wrong.
// Changed functions are kept or rewritten in that same call; flagged neighbours and flows are marked
// stale for the Describer. No cascade: rewrites never start another review.
import type { DescribeTarget, EdgeInfo, LlmStore } from '../store/llmStore';
import { LlmCancelledError, LlmFatalError, type LlmClient } from './client';
import { numberedRange } from './code';

const MAX_NEIGHBORS_PER_CALL = 40;
const MAX_CODE_LINES = 200;

const SYSTEM = `You keep Codedra's descriptions of a codebase accurate after code changes. Some functions changed. You see their new code and current descriptions, and the descriptions of the functions around them (no code).

Your default answer is "keep". Say "rewrite" only when a current description is now factually wrong or misleading: it says the code does something it no longer does, or it misses a change in inputs, outputs, side effects (database writes, external calls, queued work), errors raised, or which databases or services are reached.

Never rewrite for wording, style, internal refactors, renamed local variables or performance changes.

For a changed function marked "rewrite", give the new description (1-3 plain sentences in the app's terms, not starting with "This function"), what each input means, its outputs, and what each numbered call passes. For "keep", leave those empty.

A neighbour or flow needs rewriting only if the change is visible from its point of view. Most callers don't care about a callee's internal changes. Give a one-line reason for each "rewrite".`;

const IO_ITEM = { type: 'object', additionalProperties: false, required: ['name', 'meaning'], properties: { name: { type: 'string' }, meaning: { type: 'string' } } };
const VERDICT = { type: 'string', enum: ['keep', 'rewrite'] };
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['changed', 'neighbors', 'flows'],
  properties: {
    changed: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'verdict', 'description', 'inputs', 'outputs', 'calls'],
        properties: {
          id: { type: 'string', description: 'C1, C2, …' },
          verdict: VERDICT,
          description: { type: 'string', description: 'Empty for "keep".' },
          inputs: { type: 'array', items: IO_ITEM },
          outputs: { type: 'array', items: IO_ITEM },
          calls: {
            type: 'array',
            items: { type: 'object', additionalProperties: false, required: ['call', 'data'], properties: { call: { type: 'integer' }, data: { type: 'string' } } },
          },
        },
      },
    },
    neighbors: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['id', 'verdict', 'reason'], properties: { id: { type: 'string' }, verdict: VERDICT, reason: { type: 'string' } } },
    },
    flows: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['id', 'verdict', 'reason'], properties: { id: { type: 'string' }, verdict: VERDICT, reason: { type: 'string' } } },
    },
  },
};

interface Reply {
  changed: { id: string; verdict: 'keep' | 'rewrite'; description: string; inputs: { name: string; meaning: string }[]; outputs: { name: string; meaning: string }[]; calls: { call: number; data: string }[] }[];
  neighbors: { id: string; verdict: 'keep' | 'rewrite'; reason: string }[];
  flows: { id: string; verdict: 'keep' | 'rewrite'; reason: string }[];
}

export interface ImpactSet {
  /** Neighbour id → distance from the nearest changed function (1 = direct caller or callee). */
  neighbors: Map<string, number>;
  /** Routes upstream of a change: their flow summaries are checked too. */
  routes: Set<string>;
}

/**
 * Step 1 (no LLM): every caller of a changed function up to the routes, the direct callees one level
 * down, and members of the same cycle. Back edges aren't followed, so cycles can't loop.
 */
export function impactSet(changed: readonly string[], edges: readonly EdgeInfo[], sccOf: ReadonlyMap<string, string>, isRoute: (id: string) => boolean): ImpactSet {
  const changedSet = new Set(changed);
  const neighbors = new Map<string, number>();
  const routes = new Set<string>();
  const callers = new Map<string, string[]>();
  for (const e of edges) {
    if (e.isBackEdge) continue;
    callers.set(e.to, [...(callers.get(e.to) ?? []), e.from]);
  }
  const add = (id: string, distance: number) => {
    if (changedSet.has(id)) return;
    if (isRoute(id)) {
      routes.add(id);
      return;
    }
    const current = neighbors.get(id);
    if (current === undefined || distance < current) neighbors.set(id, distance);
  };
  // Up the chain, breadth first so the nearest distance wins.
  let frontier = [...changed];
  const seen = new Set(changed);
  for (let distance = 1; frontier.length; distance++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const caller of callers.get(id) ?? []) {
        if (seen.has(caller)) continue;
        seen.add(caller);
        add(caller, distance);
        if (!isRoute(caller)) next.push(caller);
      }
    }
    frontier = next;
  }
  // Down one level.
  for (const e of edges) if (changedSet.has(e.from) && !e.isBackEdge) add(e.to, 1);
  // Same cycle.
  const changedSccs = new Set(changed.map((id) => sccOf.get(id)).filter(Boolean));
  for (const [id, scc] of sccOf) if (changedSccs.has(scc)) add(id, 1);
  return { neighbors, routes };
}

export interface ReviewResult {
  kept: number;
  rewritten: number;
  /** Changed functions the review didn't settle: left stale for the Describer. */
  unsettled: number;
  flaggedNeighbors: number;
  flaggedFlows: number;
  calls: number;
}

export async function reviewChanges(options: {
  llm: LlmClient;
  store: LlmStore;
  projectId: string;
  root: string;
  model: string;
  brief: string;
  /** Changed functions that already have a description. */
  changed: DescribeTarget[];
  signal?: AbortSignal;
}): Promise<ReviewResult> {
  const { store, projectId, changed } = options;
  const result: ReviewResult = { kept: 0, rewritten: 0, unsettled: 0, flaggedNeighbors: 0, flaggedFlows: 0, calls: 0 };
  if (!changed.length) return result;

  const nodes = store.codeNodes(projectId);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = store.edges(projectId);
  const summaries = store.nodeSummaries(projectId);
  const sccOf = new Map(nodes.filter((n) => n.sccId).map((n) => [n.id, n.sccId!]));
  const set = impactSet(
    changed.map((c) => c.id),
    edges,
    sccOf,
    (id) => summaries.get(id)?.kind === 'route',
  );
  // Only neighbours that have a description to check; databases and services have fixed ones.
  const neighbors = [...set.neighbors]
    .filter(([id]) => byId.get(id)?.description && byId.get(id)?.status === 'done')
    .sort((a, b) => a[1] - b[1]);
  const flows = [...set.routes].map((id) => ({ id, name: summaries.get(id)?.name ?? '?', summary: store.flowSummary(id) })).filter((f) => f.summary);

  // The changed functions, with code: shared by every chunk.
  const changedText: string[] = [];
  const callsOf = new Map<string, EdgeInfo[]>();
  for (let i = 0; i < changed.length; i++) {
    const c = changed[i];
    const calls = edges.filter((e) => e.from === c.id).sort((a, b) => a.seq - b.seq);
    callsOf.set(c.id, calls);
    const code = c.filePath && c.startLine ? await numberedRange(options.root, c.filePath, c.startLine, c.endLine ?? c.startLine, MAX_CODE_LINES) : null;
    changedText.push(
      [
        `## C${i + 1}: ${c.name} (${c.filePath ?? '?'}${c.startLine ? `:${c.startLine}` : ''})`,
        `Current description: ${c.description}`,
        c.inputsDesc.length ? `Current inputs: ${c.inputsDesc.map((x) => `${x.name}: ${x.meaning}`).join('; ')}` : '',
        c.outputsDesc.length ? `Current outputs: ${c.outputsDesc.map((x) => `${x.name}: ${x.meaning}`).join('; ')}` : '',
        code ? `New code:\n\`\`\`\n${code}\n\`\`\`` : 'New code: (not available)',
        calls.length
          ? `Calls, in order:\n${calls.map((e, j) => `${j + 1}. ${summaries.get(e.to)?.name ?? '?'}${summaries.get(e.to)?.description ? `: ${summaries.get(e.to)!.description}` : ''} (line ${e.callLine ?? '?'}: ${e.callText ?? ''})`).join('\n')}`
          : 'Calls: nothing on the map.',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }
  const changedIds = new Set(changed.map((c) => c.id));
  const connection = (id: string) => {
    const direct = edges.find((e) => (e.from === id && changedIds.has(e.to)) || (e.to === id && changedIds.has(e.from)));
    if (!direct) return 'upstream of a changed function';
    const ref = (nodeId: string) => `C${changed.findIndex((c) => c.id === nodeId) + 1}`;
    return direct.from === id ? `calls ${ref(direct.to)}: \`${direct.callText ?? ''}\`` : `called by ${ref(direct.from)}: \`${direct.callText ?? ''}\``;
  };

  const chunks: [string, number][][] = [];
  for (let i = 0; i < Math.max(1, neighbors.length); i += MAX_NEIGHBORS_PER_CALL) chunks.push(neighbors.slice(i, i + MAX_NEIGHBORS_PER_CALL));

  const settled = new Set<string>();
  for (let ci = 0; ci < chunks.length; ci++) {
    const chunk = chunks[ci];
    const first = ci === 0;
    const neighborText = chunk.map(([id, distance], j) => {
      const n = byId.get(id)!;
      return `N${j + 1}: ${n.name}${n.signature ? ` — ${n.signature}` : ''}\n   ${connection(id)} (distance ${distance})\n   Current description: ${n.description}`;
    });
    const flowText = first ? flows.map((f, j) => `F${j + 1}: ${f.name}\n   Current summary: ${f.summary}`) : [];
    let reply: Reply;
    try {
      result.calls++;
      reply = await options.llm.json<Reply>(
        {
          purpose: 'impact_review',
          targetId: changed[0].id,
          model: options.model,
          system: [SYSTEM, `App brief:\n${options.brief}`],
          messages: [
            {
              role: 'user',
              content: [
                `# Changed functions\n\n${changedText.join('\n\n')}`,
                neighborText.length ? `# Neighbours (descriptions only)\n\n${neighborText.join('\n')}` : '# Neighbours\n\n(none)',
                flowText.length ? `# Flows that pass through the change\n\n${flowText.join('\n')}` : '',
                first ? 'Give a verdict for every changed function, neighbour and flow.' : 'The changed functions were already reviewed: give verdicts for the neighbours only (leave "changed" empty).',
              ]
                .filter(Boolean)
                .join('\n\n'),
            },
          ],
          maxTokens: 12_000,
          effort: 'medium',
          signal: options.signal,
        },
        SCHEMA,
      );
    } catch (err) {
      if (err instanceof LlmFatalError || err instanceof LlmCancelledError || options.signal?.aborted) throw err;
      // A failed review leaves the changed functions stale: the Describer rewrites them from scratch.
      continue;
    }

    if (first) {
      for (const v of reply.changed ?? []) {
        const c = changed[Number(v.id.replace(/^C/, '')) - 1];
        if (!c || settled.has(c.id)) continue;
        if (v.verdict === 'keep') {
          store.confirmDescription(c.id, c.bodyHash);
          result.kept++;
          settled.add(c.id);
        } else if (v.description?.trim()) {
          store.writeDescription(c.id, { description: v.description.trim(), inputs: v.inputs ?? [], outputs: v.outputs ?? [], bodyHash: c.bodyHash });
          const calls = callsOf.get(c.id) ?? [];
          for (const call of v.calls ?? []) {
            const edge = calls[call.call - 1];
            if (edge && call.data?.trim()) store.writeEdgeData(edge.id, call.data.trim());
          }
          result.rewritten++;
          settled.add(c.id);
        }
      }
      for (const v of reply.flows ?? []) {
        const f = flows[Number(v.id.replace(/^F/, '')) - 1];
        if (f && v.verdict === 'rewrite') {
          store.markFlowStale(f.id);
          result.flaggedFlows++;
        }
      }
    }
    for (const v of reply.neighbors ?? []) {
      const entry = chunk[Number(v.id.replace(/^N/, '')) - 1];
      if (entry && v.verdict === 'rewrite') {
        store.markStale(entry[0], 'neighbor_changed');
        result.flaggedNeighbors++;
      }
    }
  }
  result.unsettled = changed.length - settled.size;
  return result;
}
