// NodeMatcher (spec §1a).
import { describe, expect, it } from 'vitest';
import { bodySignature } from '../src/host/parser/fingerprint';
import { matchNodes, parentScope, type ExistingNode } from '../src/host/graph/matcher';
import type { GraphNode } from '../src/host/graph/model';

const tokens = (n: number, change = 0) => Array.from({ length: n }, (_, i) => (i < change ? `changed${i}` : `tok${i}`));

function fresh(symbolKey: string, filePath: string, body: string[], hash = body.join(' ')): GraphNode {
  return {
    symbolKey, kind: 'function', name: symbolKey, filePath, httpMethod: null, routePath: null, routePathResolved: null,
    startLine: 1, endLine: 2, signature: null, params: null, returnsType: null, throws: null, isAsync: false,
    isExported: false, bodyHash: hash, bodySig: bodySignature(body),
  };
}

function old(id: string, node: GraphNode): ExistingNode {
  return { id, symbolKey: node.symbolKey, kind: node.kind, filePath: node.filePath, bodyHash: node.bodyHash, bodySig: node.bodySig };
}

describe('matchNodes', () => {
  it('keeps the ID for the same key, and notices body changes', () => {
    const before = fresh('a.ts#f', 'a.ts', tokens(40));
    const after = fresh('a.ts#f', 'a.ts', tokens(40, 3));
    const { matches, deletedIds } = matchNodes([old('id1', before)], [after]);
    expect(matches.get('a.ts#f')).toMatchObject({ id: 'id1', isNew: false, bodyChanged: true, matchedBy: 'key' });
    expect(deletedIds).toEqual([]);
  });

  it('follows a function moved to another file with the same body', () => {
    const before = fresh('a.ts#f', 'a.ts', tokens(40));
    const after = fresh('b.ts#f', 'b.ts', tokens(40));
    const { matches, deletedIds } = matchNodes([old('id1', before)], [after]);
    expect(matches.get('b.ts#f')).toMatchObject({ id: 'id1', matchedBy: 'body', bodyChanged: false });
    expect(deletedIds).toEqual([]);
  });

  it('follows a rename with a small edit in the same file and scope', () => {
    const before = fresh('a.ts#Svc.charge', 'a.ts', tokens(60));
    const after = fresh('a.ts#Svc.chargeCard', 'a.ts', tokens(60, 2));
    const { matches } = matchNodes([old('id1', before)], [after]);
    expect(matches.get('a.ts#Svc.chargeCard')).toMatchObject({ id: 'id1', matchedBy: 'similar', bodyChanged: true });
  });

  it('does not match a rewritten function, or one in another scope', () => {
    const before = fresh('a.ts#Svc.charge', 'a.ts', tokens(60));
    const rewritten = fresh('a.ts#Svc.bill', 'a.ts', tokens(60, 40));
    const otherScope = fresh('a.ts#Other.charge2', 'a.ts', tokens(60, 2));
    const { matches, deletedIds } = matchNodes([old('id1', before)], [rewritten, otherScope]);
    expect(matches.get('a.ts#Svc.bill')!.isNew).toBe(true);
    expect(matches.get('a.ts#Other.charge2')!.isNew).toBe(true);
    expect(deletedIds).toEqual(['id1']);
  });

  it('finds the parent scope of keys', () => {
    expect(parentScope('a.ts#OrderService.createOrder')).toBe('OrderService');
    expect(parentScope('a.ts#start/queue.process.arg[0]')).toBe('start');
    // The route path is ignored, so every anonymous handler shares one scope.
    expect(parentScope('a.ts#route(GET /a/b.json).handler[0]')).toBe('route');
    expect(parentScope('a.ts#top')).toBe('');
  });
});
