// GapFillAgent and Validator (spec §4): the LLM proposes targets for calls the parser couldn't link,
// and values for `{?}` route prefixes. Every proposal must cite a file, line and the exact text there;
// the Validator re-reads the file and rejects anything that doesn't check out. Nothing unchecked is
// ever drawn.
import type { DescribeTarget, LlmStore, UnresolvedRow } from '../store/llmStore';
import { LlmCancelledError, LlmFatalError, type LlmClient } from './client';
import { numberedRange, textNearLine } from './code';

const BATCH = 12;

const SYSTEM = `You are helping FlowMap complete a map of a codebase. The parser found these calls (or route prefixes) but couldn't work out where they go. For each item, decide from the code shown:

- "edge": the call goes to one of the listed candidate functions (or, for an HTTP request from the frontend, one of the listed backend routes). Give the candidate's key exactly as listed.
- "prefix": for a route prefix computed at runtime, its value is a constant or default you can see in the code (e.g. an environment variable with a default, or a config constant).
- "none": you can't tell from the code shown. This is the right answer whenever you're unsure.

Every "edge" or "prefix" must cite evidence: a file, a line number, and the exact text on that line that proves it (an import, an assignment, a registration). FlowMap checks the evidence against the file and discards anything that doesn't match, so copy the text exactly. Never guess.`;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['results'],
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['item', 'decision', 'target', 'prefix', 'evidence_file', 'evidence_line', 'evidence_text', 'reason'],
        properties: {
          item: { type: 'integer' },
          decision: { type: 'string', enum: ['edge', 'prefix', 'none'] },
          target: { type: ['string', 'null'], description: 'Candidate key, for "edge".' },
          prefix: { type: ['string', 'null'], description: 'The prefix value starting with "/", for "prefix".' },
          evidence_file: { type: ['string', 'null'] },
          evidence_line: { type: ['integer', 'null'] },
          evidence_text: { type: ['string', 'null'] },
          reason: { type: 'string', description: 'One short sentence.' },
        },
      },
    },
  },
};

interface Proposal {
  item: number;
  decision: 'edge' | 'prefix' | 'none';
  target: string | null;
  prefix: string | null;
  evidence_file: string | null;
  evidence_line: number | null;
  evidence_text: string | null;
  reason: string;
}

export interface GapFillResult {
  inferred: number;
  rejected: number;
  gaveUp: number;
}

interface Candidate {
  key: string;
  nodeId: string;
  name: string;
  filePath: string;
  line: number;
  signature: string | null;
}

export async function runGapFill(options: {
  llm: LlmClient;
  store: LlmStore;
  projectId: string;
  root: string;
  model: string;
  brief: string;
  routePaths: Map<string, string>;
  /** Backend routes, the candidates for frontend HTTP calls whose URL the parser couldn't follow. */
  routes?: RouteCandidate[];
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}): Promise<GapFillResult> {
  const { store, projectId } = options;
  // Only calls not settled yet: earlier answers (and their inferred edges) are kept by applyParserMap.
  const work = store.openUnresolved(projectId);
  const result: GapFillResult = { inferred: 0, rejected: 0, gaveUp: 0 };
  if (!work.length) return result;

  const functions = store.codeNodes(projectId).filter((n) => n.filePath && n.startLine);
  const batches: UnresolvedRow[][] = [];
  for (let i = 0; i < work.length; i += BATCH) batches.push(work.slice(i, i + BATCH));
  let done = 0;

  await Promise.all(
    batches.map(async (batch) => {
      const candidates = batch.map((u) => (u.reason === 'dynamic_url' ? routeCandidates(options.routes ?? []) : candidatesFor(u, functions)));
      const prompt = await describeBatch(options.root, batch, candidates);
      let proposals: Proposal[] = [];
      try {
        const reply = await options.llm.json<{ results: Proposal[] }>(
          {
            purpose: 'gap_fill',
            targetId: batch[0].fromNodeId,
            model: options.model,
            system: [SYSTEM, `App brief:\n${options.brief}`],
            messages: [{ role: 'user', content: prompt }],
            maxTokens: 8_000,
            effort: 'medium',
            signal: options.signal,
          },
          SCHEMA,
        );
        proposals = reply.results ?? [];
      } catch (err) {
        if (options.signal?.aborted || isFatal(err)) throw err;
        // One failed batch leaves its calls unresolved; the rest carry on.
      }
      for (let i = 0; i < batch.length; i++) {
        const u = batch[i];
        const p = proposals.find((x) => x.item === i + 1);
        const verdict = p ? await validate(options.root, u, p, candidates[i], options.routePaths) : null;
        if (verdict?.kind === 'edge') {
          store.insertInferredEdge(projectId, {
            from: u.fromNodeId,
            to: verdict.target,
            callLine: u.callLine,
            callText: u.callText,
            kind: u.reason === 'dynamic_url' ? 'http' : 'call',
          });
          store.setUnresolvedStatus(u.id, 'resolved');
          result.inferred++;
        } else if (verdict?.kind === 'prefix') {
          store.fillRoutePrefix(u.fromNodeId, verdict.path, verdict.line);
          store.setUnresolvedStatus(u.id, 'resolved');
          result.inferred++;
        } else {
          store.setUnresolvedStatus(u.id, 'gave_up');
          if (p && p.decision !== 'none') result.rejected++;
          else result.gaveUp++;
        }
      }
      done += batch.length;
      options.onProgress?.(done, work.length);
    }),
  );
  store.renumberCallEdges(projectId);
  return result;
}

export interface RouteCandidate {
  id: string;
  method: string;
  path: string;
  filePath: string | null;
  line: number | null;
}

/** Every backend route, keyed `METHOD /path` (spec §4e step 5.6). */
function routeCandidates(routes: RouteCandidate[]): Candidate[] {
  return routes.slice(0, 200).map((r) => ({
    key: `${r.method} ${r.path}`,
    nodeId: r.id,
    name: `${r.method} ${r.path}`,
    filePath: r.filePath ?? '',
    line: r.line ?? 0,
    signature: null,
  }));
}

/** Project functions whose name matches what's being called (`x.charge(...)` → every `charge`). */
function candidatesFor(u: UnresolvedRow, functions: DescribeTarget[]): Candidate[] {
  if (u.reason === 'dynamic_route_prefix') return [];
  const called = /([A-Za-z_$][\w$]*)\s*\(/.exec(u.callText.split('(')[0] + '(')?.[1] ?? '';
  const name = called.toLowerCase();
  return functions
    .filter((f) => f.id !== u.fromNodeId && f.name.split(/[./]/).pop()!.replace(/~\d+$/, '').toLowerCase() === name)
    .slice(0, 15)
    .map((f) => ({ key: `${f.filePath}#${f.name}`, nodeId: f.id, name: f.name, filePath: f.filePath!, line: f.startLine!, signature: f.signature }));
}

async function describeBatch(root: string, batch: UnresolvedRow[], candidates: Candidate[][]): Promise<string> {
  const parts: string[] = [];
  for (let i = 0; i < batch.length; i++) {
    const u = batch[i];
    const isPrefix = u.reason === 'dynamic_route_prefix';
    const isUrl = u.reason === 'dynamic_url';
    // A screen can be long: for its HTTP calls, the code around the call is what matters.
    const start = isPrefix ? u.callLine - 25 : isUrl ? u.callLine - 30 : u.startLine ?? u.callLine - 20;
    const end = isPrefix ? u.callLine + 5 : isUrl ? u.callLine + 10 : u.endLine ?? u.callLine + 20;
    const code = u.filePath ? await numberedRange(root, u.filePath, start, end, 120) : null;
    const imports = u.filePath ? await numberedRange(root, u.filePath, 1, 40, 40) : null;
    parts.push(
      [
        `## Item ${i + 1}`,
        isPrefix
          ? `A route path segment computed at runtime: ${u.callText} (route ${u.fromName}, ${u.filePath}:${u.callLine}). What value does it have?`
          : isUrl
            ? `In ${u.fromName} (${u.filePath}), line ${u.callLine}: \`${u.callText}\` sends an HTTP request, but its URL is built where FlowMap couldn't follow it. Which backend route does it call? The evidence must be the line where the path is written.`
            : `In ${u.fromName} (${u.filePath}), line ${u.callLine}: \`${u.callText}\`. Which function does this call?`,
        candidates[i].length
          ? `Candidates:\n${candidates[i].map((c) => (isUrl ? `- ${c.key}` : `- ${c.key}  (${c.filePath}:${c.line})  ${c.signature ?? ''}`)).join('\n')}`
          : isPrefix
            ? ''
            : 'Candidates: none found in the project, so the answer is probably "none".',
        imports ? `Top of ${u.filePath}:\n\`\`\`\n${imports}\n\`\`\`` : '',
        code ? `Code around the call:\n\`\`\`\n${code}\n\`\`\`` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }
  return `${parts.join('\n\n')}\n\nAnswer every item, numbered as above.`;
}

type Verdict = { kind: 'edge'; target: string } | { kind: 'prefix'; path: string; line: number } | null;

/** The Validator: a proposal survives only if its evidence is really in the file. */
export async function validate(root: string, u: UnresolvedRow, p: Proposal, candidates: Candidate[], routePaths: Map<string, string>): Promise<Verdict> {
  if (p.decision === 'none' || !p.evidence_file || !p.evidence_line || !p.evidence_text?.trim()) return null;
  if (!(await textNearLine(root, p.evidence_file, p.evidence_line, p.evidence_text))) return null;
  if (p.decision === 'edge') {
    const target = candidates.find((c) => c.key === p.target);
    if (!target || !u.filePath) return null;
    // The call itself must still be where the parser saw it.
    if (!(await textNearLine(root, u.filePath, u.callLine, u.callText.split('(')[0], 1))) return null;
    if (u.reason === 'dynamic_url') {
      // The evidence must show part of the route's path as written text (`'/orders'`), not just a name.
      const statics = target.key.split(' ')[1]?.split('/').filter((s) => s && !/^[{:]/.test(s)) ?? [];
      if (statics.length && !statics.some((s) => p.evidence_text!.includes(s))) return null;
    }
    return { kind: 'edge', target: target.nodeId };
  }
  if (p.decision === 'prefix' && u.reason === 'dynamic_route_prefix') {
    const value = (p.prefix ?? '').trim();
    if (!/^\/[\w\-./]*$/.test(value) || value.includes('{?}')) return null;
    // The evidence must contain the value as a string literal (e.g. `API_VERSION ?? 'v1'` for "/v1"),
    // not just a variable name that happens to read like one.
    const bare = value.replace(/^\/+|\/+$/g, '');
    const literal = new RegExp(`(['"\`])/?${bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/?\\1`);
    if (!bare || !literal.test(p.evidence_text)) return null;
    const current = routePaths.get(u.fromNodeId);
    if (!current || !current.includes('{?}')) return null;
    const replaced = current.replace('{?}', value.replace(/^\/+|\/+$/g, ''));
    return { kind: 'prefix', path: replaced.replace(/\/{2,}/g, '/'), line: p.evidence_line };
  }
  return null;
}

function isFatal(err: unknown): boolean {
  return err instanceof LlmFatalError || err instanceof LlmCancelledError;
}
