// One box on the map: kind tag, name, inputs and outputs, file, and badges.
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { memo } from 'react';
import type { MapNode } from '../../../src/shared/protocol';
import { GROUP_COLORS } from './GroupNode';
import { fileLine, KIND_LABEL, KIND_TAG, nodeSize, paramsLine } from './kinds';

export type CodeNodeData = {
  node: MapNode;
  /** `lit` = connected to the selection; `dim` = not connected while something is selected. */
  emphasis: 'none' | 'selected' | 'lit' | 'dim';
  /** The box's feature group, for its colour tag. */
  group: { name: string; color: number } | null;
  /** In a group view: a box from elsewhere that the group calls, shown faded. */
  context: boolean;
};

export type CodeFlowNode = Node<CodeNodeData, 'code'>;

function CodeNodeView({ data }: NodeProps<CodeFlowNode>) {
  const { node, emphasis, group, context } = data;
  const size = nodeSize(node);
  const badges: { text: string; title: string; cls: string }[] = [];
  if (node.sccId) badges.push({ text: '⟲', title: 'Part of a cycle: functions that call each other', cls: 'cycle' });
  if (node.descriptionStatus === 'stale') badges.push({ text: 'stale', title: 'Changed since it was described. Click Update to describe it again.', cls: 'stale' });
  else if (node.descriptionStatus !== 'done' && node.kind !== 'db' && node.kind !== 'external') {
    badges.push({ text: 'new', title: 'Not described yet. Click Update to describe it.', cls: 'stale' });
  }
  if (node.routePathResolved === false) badges.push({ text: '{?}', title: "Part of this path couldn't be worked out from the code", cls: 'unresolved' });
  if (node.unresolvedCount > 0 && node.kind !== 'route') {
    badges.push({ text: `${node.unresolvedCount} ?`, title: `${node.unresolvedCount} calls inside couldn't be linked`, cls: 'unresolved' });
  }
  if (node.source === 'llm_inferred') badges.push({ text: 'inferred', title: 'Found by the AI, checked against the code', cls: 'inferred' });

  return (
    <div
      className={`fm-node kind-${node.kind} emphasis-${emphasis}${context ? ' context' : ''}`}
      style={{ width: size.width, height: size.height }}
      title={node.signature ?? node.name}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="fm-node-head">
        {node.kind === 'route' ? (
          <span className={`fm-method method-${(node.httpMethod ?? '').toLowerCase()}`}>{node.httpMethod}</span>
        ) : (
          <span className="fm-tag" title={KIND_LABEL[node.kind]}>
            {KIND_TAG[node.kind]}
          </span>
        )}
        <span className="fm-name">{node.kind === 'route' ? node.routePath : node.name}</span>
        {badges.map((b) => (
          <span key={b.text} className={`fm-badge ${b.cls}`} title={b.title}>
            {b.text}
          </span>
        ))}
      </div>
      {node.kind !== 'route' && node.kind !== 'db' && node.kind !== 'external' && (
        <div className="fm-node-sub mono">
          {node.isAsync ? 'async ' : ''}
          {paramsLine(node)}
        </div>
      )}
      {/* A route's description is its flow summary: too long for the box, shown in the Inspector. */}
      {node.description && node.kind !== 'route' && node.kind !== 'db' && node.kind !== 'external' && (
        <div className="fm-node-desc">{node.description}</div>
      )}
      <div className="fm-node-foot">
        <span className="fm-node-file">{fileLine(node)}</span>
        {group && (
          <span className={`fm-group-tag group-c${group.color % GROUP_COLORS}`} title={`Group: ${group.name}`}>
            {group.name}
          </span>
        )}
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

export const CodeNode = memo(CodeNodeView);
