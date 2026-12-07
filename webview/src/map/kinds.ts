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
  screen: 'Screen',
  component: 'Component',
  app: 'App-wide',
  ui_helper: 'Helper',
  missing: 'No matching route',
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
  screen: 'screen',
  component: 'ui',
  app: 'app',
  ui_helper: 'fn',
  missing: '!',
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
  screen: 250,
  component: 220,
  app: 230,
  ui_helper: 220,
  missing: 200,
};

/** Box height. The layout and the rendered box use the same numbers, so arrows meet the boxes. */
export function nodeSize(node: MapNode): { width: number; height: number } {
  const width = NODE_WIDTH[node.kind];
  if (node.kind === 'db' || node.kind === 'external' || node.kind === 'missing') return { width, height: 48 };
  if (node.kind === 'route') return { width, height: node.notCalledByApp ? 70 : 56 };
  if (node.kind === 'screen' || node.kind === 'app') return { width, height: node.description ? 96 : 64 };
  if (node.kind === 'component') return { width, height: node.description ? 90 : 60 };
  return { width, height: node.description ? 96 : 70 };
}

// ---- Schema view: a table box lists its columns (Database Schema plan) ----

export const TABLE_WIDTH = 270;
/** Columns listed in a table box before "+N more"; the Inspector has them all. */
export const TABLE_MAX_COLUMNS = 12;
const TABLE_HEAD = 50;
const TABLE_ROW = 19;

export function tableSize(node: MapNode): { width: number; height: number } {
  const count = node.table?.columns.length ?? 0;
  const rows = Math.min(count, TABLE_MAX_COLUMNS) + (count > TABLE_MAX_COLUMNS ? 1 : 0);
  return { width: TABLE_WIDTH, height: TABLE_HEAD + Math.max(rows, 1) * TABLE_ROW + 26 };
}

/** `(userId, items, paymentMethodId) → Promise<Order>`, shortened to fit a box. */
export function paramsLine(node: MapNode): string {
  const params = (node.params ?? []).map((p) => p.name).join(', ');
  const returns = node.returnsType ? ` → ${node.returnsType}` : '';
  return `(${params})${returns}`;
}

export function fileLine(node: MapNode): string {
  if (node.kind === 'app') return 'runs on every screen';
  if (node.kind === 'missing') return 'not in the backend';
  if (!node.filePath) return node.kind === 'db' ? 'database' : 'outside the app';
  if (node.database) return `${node.database.tables} ${node.database.tables === 1 ? 'table' : 'tables'} · schema from code`;
  return `${node.filePath}${node.startLine ? `:${node.startLine}` : ''}`;
}

export const isFrontendKind = (kind: NodeKind): boolean =>
  kind === 'screen' || kind === 'component' || kind === 'app' || kind === 'ui_helper' || kind === 'missing';
