// One table in a database's schema view (Database Schema plan): its name, its columns with their keys
// and marks, and how much code reads and writes it. Read from the models, never from the database.
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { memo } from 'react';
import type { MapNode, SchemaColumnView } from '../../../src/shared/protocol';
import { TABLE_MAX_COLUMNS, tableSize } from './kinds';
import { ChangeTab } from './ChangePanel';
import { PlanBadges } from './plan';
import type { ChangeMark } from './change';

export type TableNodeData = {
  node: MapNode;
  emphasis: 'none' | 'selected' | 'lit' | 'dim';
  expanded?: boolean;
  hint?: string | null;
  planSteps?: number[];
  change?: ChangeMark;
};
export type TableFlowNode = Node<TableNodeData, 'table'>;

function TableNodeView({ data }: NodeProps<TableFlowNode>) {
  const { node, emphasis, expanded } = data;
  const table = node.table;
  const columns = table?.columns ?? [];
  const shown = columns.slice(0, TABLE_MAX_COLUMNS);
  const size = tableSize(node);
  const status =
    node.descriptionStatus === 'stale'
      ? { text: 'stale', title: 'Its columns changed since it was described. Click Update to describe it again.' }
      : node.descriptionStatus !== 'done'
        ? { text: 'new', title: 'Not described yet. Click Update to describe it.' }
        : null;

  return (
    <>
    <PlanBadges steps={data.planSteps} />
    <ChangeTab mark={data.change} />
    <div
      className={`fm-node fm-table kind-db emphasis-${emphasis}${expanded ? ' expanded' : ''}${data.change ? ` change-${data.change}` : ''}`}
      style={{ width: size.width, ...(expanded ? { minHeight: size.height } : { height: size.height }) }}
      title={expanded ? undefined : node.description ?? node.name}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="fm-node-head">
        <span className="fm-tag" title="Table">
          table
        </span>
        <span className="fm-name">{node.name}</span>
        {status && (
          <span className="fm-badge stale" title={status.title}>
            {status.text}
          </span>
        )}
        {table?.unused && (
          <span className="fm-badge unused" title="No code on the map reads or writes this table">
            unused
          </span>
        )}
      </div>
      <div className="fm-node-sub mono">{table?.tableName ?? node.signature}</div>
      {expanded && (
        <div className={`fm-node-desc full${node.description ? '' : ' muted'}`}>{node.description ?? 'Not described yet: run Update to describe it.'}</div>
      )}
      <ul className="fm-columns">
        {shown.map((c) => (
          <ColumnRow key={c.name} column={c} />
        ))}
        {columns.length > shown.length && <li className="fm-column more muted">+{columns.length - shown.length} more (see CodedraMap in the sidebar)</li>}
        {columns.length === 0 && <li className="fm-column muted">No columns found in the code</li>}
      </ul>
      <div className="fm-node-foot">
        <span className="fm-node-file">
          {table && !table.unused ? accessLine(table.reads, table.writes) : `${node.filePath ?? ''}${node.startLine ? `:${node.startLine}` : ''}`}
        </span>
      </div>
      {expanded && data.hint && <div className="fm-click-hint">{data.hint}</div>}
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
    </>
  );
}

function ColumnRow({ column: c }: { column: SchemaColumnView }) {
  const key = c.primaryKey ? { icon: '🔑', title: 'Primary key' } : c.foreignKey ? { icon: '↗', title: `Points at ${c.foreignKey.table}` } : null;
  const marks = [
    c.nullable && !c.primaryKey ? '?' : null,
    c.unique && !c.primaryKey ? 'unique' : null,
    c.from ? `from ${c.from}` : null,
  ].filter(Boolean);
  return (
    <li className={`fm-column${c.from ? ' inherited' : ''}`} title={columnTitle(c)}>
      <span className="fm-column-key" title={key?.title}>
        {key?.icon ?? ''}
      </span>
      <span className="fm-column-name mono">{c.name}</span>
      <span className="fm-column-type mono">{c.type ?? ''}</span>
      {marks.length > 0 && <span className="fm-column-marks">{marks.join(' · ')}</span>}
    </li>
  );
}

/** The full story of a column, for its tooltip. */
export function columnTitle(c: SchemaColumnView): string {
  const parts = [`${c.name}${c.type ? `: ${c.type}` : ''}`];
  if (c.attr) parts.push(`${c.attr} in the code`);
  if (c.primaryKey) parts.push('primary key');
  if (c.foreignKey) parts.push(`points at ${c.foreignKey.table}${c.foreignKey.column ? `.${c.foreignKey.column}` : ''}${c.foreignKey.onDelete ? ` (on delete ${c.foreignKey.onDelete.toLowerCase()})` : ''}`);
  parts.push(c.nullable ? 'optional' : 'required');
  if (c.unique) parts.push('unique');
  if (c.indexed) parts.push('indexed');
  if (c.default) parts.push(`defaults to ${c.default}`);
  if (c.from) parts.push(`from ${c.from}`);
  return parts.join(' · ');
}

export function accessLine(reads: number, writes: number): string {
  const parts = [];
  if (reads) parts.push(`read in ${reads} ${reads === 1 ? 'place' : 'places'}`);
  if (writes) parts.push(`written in ${writes}`);
  return parts.join(' · ') || 'used';
}

export const TableNode = memo(TableNodeView);
