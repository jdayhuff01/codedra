// NodeMatcher (spec §1a): maps freshly parsed nodes onto existing node IDs so renamed functions and
// moved files keep their ID, description and arrows.
//   1. Exact symbol_key.
//   2. Same body_hash (moves and renames with no code change).
//   3. Same file, kind and parent scope, with body similarity ≥ 0.8 (renames with small edits).
//   4. Otherwise: old node deleted, new node created.
import { randomUUID } from 'node:crypto';
import { signatureSimilarity } from '../parser/fingerprint';
import type { GraphNode } from './model';

export interface ExistingNode {
  id: string;
  symbolKey: string;
  kind: string;
  filePath: string | null;
  bodyHash: string | null;
  bodySig: string | null;
}

export interface NodeMatch {
  id: string;
  isNew: boolean;
  /** Matched, and its code changed (body_hash differs). */
  bodyChanged: boolean;
  matchedBy: 'key' | 'body' | 'similar' | null;
}

export interface MatchResult {
  /** New symbol_key → match. */
  matches: Map<string, NodeMatch>;
  deletedIds: string[];
}

export const SIMILARITY_THRESHOLD = 0.8;

export function matchNodes(existing: readonly ExistingNode[], fresh: Iterable<GraphNode>): MatchResult {
  const matches = new Map<string, NodeMatch>();
  const oldByKey = new Map(existing.map((n) => [n.symbolKey, n]));
  const unmatchedOld = new Set(existing);
  const unmatchedNew: GraphNode[] = [];

  // 1. Exact key.
  for (const node of fresh) {
    const old = oldByKey.get(node.symbolKey);
    if (old && unmatchedOld.has(old)) {
      unmatchedOld.delete(old);
      matches.set(node.symbolKey, { id: old.id, isNew: false, bodyChanged: old.bodyHash !== node.bodyHash, matchedBy: 'key' });
    } else unmatchedNew.push(node);
  }

  // 2. Same body.
  const oldByBody = new Map<string, ExistingNode[]>();
  for (const old of unmatchedOld) {
    if (!old.bodyHash) continue;
    const list = oldByBody.get(old.bodyHash) ?? [];
    list.push(old);
    oldByBody.set(old.bodyHash, list);
  }
  const stillNew: GraphNode[] = [];
  for (const node of unmatchedNew) {
    const candidates = node.bodyHash ? (oldByBody.get(node.bodyHash) ?? []).filter((o) => unmatchedOld.has(o) && o.kind === node.kind) : [];
    // Prefer the same file when several functions have identical bodies.
    const old = candidates.find((o) => o.filePath === node.filePath) ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (old) {
      unmatchedOld.delete(old);
      matches.set(node.symbolKey, { id: old.id, isNew: false, bodyChanged: false, matchedBy: 'body' });
    } else stillNew.push(node);
  }

  // 3. Similar body, same file, kind and parent scope. Best pairs first.
  const pairs: { node: GraphNode; old: ExistingNode; score: number }[] = [];
  for (const node of stillNew) {
    if (!node.bodySig) continue;
    for (const old of unmatchedOld) {
      if (!old.bodySig || old.filePath !== node.filePath || !sameKindFamily(old.kind, node.kind)) continue;
      if (parentScope(old.symbolKey) !== parentScope(node.symbolKey)) continue;
      const score = signatureSimilarity(old.bodySig, node.bodySig);
      if (score >= SIMILARITY_THRESHOLD) pairs.push({ node, old, score });
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  for (const { node, old } of pairs) {
    if (matches.has(node.symbolKey) || !unmatchedOld.has(old)) continue;
    unmatchedOld.delete(old);
    matches.set(node.symbolKey, { id: old.id, isNew: false, bodyChanged: old.bodyHash !== node.bodyHash, matchedBy: 'similar' });
  }

  // 4. No match.
  for (const node of stillNew) {
    if (!matches.has(node.symbolKey)) matches.set(node.symbolKey, { id: randomUUID(), isNew: true, bodyChanged: false, matchedBy: null });
  }
  return { matches, deletedIds: [...unmatchedOld].map((o) => o.id) };
}

/** `src/a.ts#OrderService.createOrder` → `OrderService`; `src/a.ts#outer/cb.arg[0]` → `outer`. */
export function parentScope(symbolKey: string): string {
  const hash = symbolKey.indexOf('#');
  if (hash === -1) return '';
  // Route handler keys contain the route path (`route(GET /a.json).handler[0]`), so drop it first.
  const key = symbolKey.slice(hash + 1).replace(/~\d+$/, '').replace(/route\([^)]*\)/g, 'route');
  const slash = key.lastIndexOf('/');
  if (slash !== -1) return key.slice(0, slash);
  const dot = key.lastIndexOf('.');
  return dot === -1 ? '' : key.slice(0, dot);
}

/** A function used as middleware is still the same function: kinds that differ only by role match. */
function sameKindFamily(a: string, b: string): boolean {
  const family = (k: string) => (k === 'function' || k === 'method' || k === 'middleware' || k === 'dependency' ? 'code' : k);
  return family(a) === family(b);
}
