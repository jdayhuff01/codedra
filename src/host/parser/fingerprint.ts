// body_hash and body_sig (spec §1a).
// body_hash: sha256 of the function's tokens with comments and whitespace removed, so formatting
//   and comment edits never count as code changes.
// body_sig: a MinHash signature of the same tokens, so a renamed-and-edited function can still be
//   matched by similarity after its old source is gone.
import { createHash } from 'node:crypto';
import type { Node } from 'web-tree-sitter';

const SIG_SIZE = 32;
const SHINGLE = 3;
// Fixed seeds so signatures are stable across runs and versions. Never change these.
const SEEDS = Array.from({ length: SIG_SIZE }, (_, i) => (Math.imul(i + 1, 0x9e3779b1) ^ 0x85ebca6b) >>> 0);

/** Leaf tokens of a node, skipping comments and (optionally) one docstring node. */
export function tokensOf(node: Node, skip?: Node | null): string[] {
  const tokens: string[] = [];
  const visit = (n: Node) => {
    if (n.type === 'comment' || (skip && n.id === skip.id)) return;
    if (n.childCount === 0) {
      if (n.text) tokens.push(n.text);
      return;
    }
    for (const child of n.children) visit(child);
  };
  visit(node);
  return tokens;
}

export function bodyHash(tokens: readonly string[]): string {
  return createHash('sha256').update(tokens.join('\u0001')).digest('hex');
}

export function bodySignature(tokens: readonly string[]): string {
  const mins = new Array<number>(SIG_SIZE).fill(0xffffffff);
  const count = Math.max(1, tokens.length - SHINGLE + 1);
  for (let i = 0; i < count; i++) {
    const h = fnv1a(tokens.slice(i, i + SHINGLE).join('\u0001'));
    for (let s = 0; s < SIG_SIZE; s++) {
      const v = mix(h ^ SEEDS[s]);
      if (v < mins[s]) mins[s] = v;
    }
  }
  return mins.map((m) => m.toString(36)).join('.');
}

/** Estimated Jaccard similarity of two bodies' token shingles, 0 to 1. */
export function signatureSimilarity(a: string, b: string): number {
  const x = a.split('.');
  const y = b.split('.');
  if (x.length !== y.length || x.length === 0) return 0;
  let same = 0;
  for (let i = 0; i < x.length; i++) if (x[i] === y[i]) same++;
  return same / x.length;
}

function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** murmur3 finaliser: spreads the bits so each seed acts like an independent hash function. */
function mix(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}
