// One feature group in the Groups view: name, description, and how much is in it.
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { memo } from 'react';
import type { FeatureGroup } from '../../../src/shared/protocol';

export const GROUP_WIDTH = 260;
export const GROUP_HEIGHT = 96;

export type GroupNodeData = { group: FeatureGroup };
export type GroupFlowNode = Node<GroupNodeData, 'featureGroup'>;

function GroupNodeView({ data }: NodeProps<GroupFlowNode>) {
  const g = data.group;
  return (
    <div className={`fm-group group-c${g.color % GROUP_COLORS} kind-${g.kind}`} style={{ width: GROUP_WIDTH, height: GROUP_HEIGHT }} title={g.description ?? g.name}>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="fm-group-name">{g.name}</div>
      {g.description && <div className="fm-group-desc">{g.description}</div>}
      <div className="fm-group-counts">
        {g.routeCount > 0 && `${g.routeCount} ${g.routeCount === 1 ? 'route' : 'routes'} · `}
        {g.nodeCount} {g.nodeCount === 1 ? 'function' : 'functions'}
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

/** Number of group colours in styles.css (group-c0 … group-c7). */
export const GROUP_COLORS = 8;

export const GroupNode = memo(GroupNodeView);
