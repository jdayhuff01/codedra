// How each kind of node looks on the map: label, size and legend text.
import type { MapNode, NodeKind } from '../../../src/shared/protocol';

export const KIND_LABEL: Record<NodeKind, string> = {
  route: 'Route',
  middleware: 'Middleware',
  dependency: 'Dependency',
  function: 'Function',
  method: 'Method',
  job: 'Job',
  db: 'Database',
  external: 'Service',
};

/** Short tag shown in the corner of each box. */
export const KIND_TAG: Record<NodeKind, string> = {
  route: 'route',
  middleware: 'mw',
  dependency: 'dep',
  function: 'fn',
  method: 'fn',
  job: 'job',
  db: 'db',
  external: 'ext',
};

export const NODE_WIDTH: Record<NodeKind, number> = {
  route: 230,
  middleware: 220,
  dependency: 220,
  function: 250,
  method: 250,
  job: 250,
  db: 180,
  external: 180,
};

/** Box height. The layout and the rendered box use the same numbers, so arrows meet the boxes. */
export function nodeSize(node: MapNode): { width: number; height: number } {
  const width = NODE_WIDTH[node.kind];
  if (node.kind === 'db' || node.kind === 'external') return { width, height: 48 };
  if (node.kind === 'route') return { width, height: 56 };
  return { width, height: node.description ? 96 : 70 };
}

/** `(userId, items, paymentMethodId) → Promise<Order>`, shortened to fit a box. */
export function paramsLine(node: MapNode): string {
  const params = (node.params ?? []).map((p) => p.name).join(', ');
  const returns = node.returnsType ? ` → ${node.returnsType}` : '';
  return `(${params})${returns}`;
}

export function fileLine(node: MapNode): string {
  if (!node.filePath) return node.kind === 'db' ? 'database' : 'outside the app';
  return `${node.filePath}${node.startLine ? `:${node.startLine}` : ''}`;
}
