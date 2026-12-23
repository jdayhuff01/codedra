// One box on the map: kind tag, name, inputs and outputs, file, and badges.
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { memo } from 'react';
import type { MapNode } from '../../../src/shared/protocol';
import { GROUP_COLORS } from './GroupNode';
import { fileLine, KIND_LABEL, KIND_TAG, nodeSize, paramsLine } from './kinds';
import { PlanBadges } from './plan';
import type { ChangeMark } from './change';

export type CodeNodeData = {
  node: MapNode;
  /** `lit` = connected to the selection; `dim` = not connected while something is selected. */
  emphasis: 'none' | 'selected' | 'lit' | 'dim';
  /** The box's feature group, for its colour tag. */
  group: { name: string; color: number } | null;
  /** In a group view: a box from elsewhere that the group calls, shown faded. */
  context: boolean;
  /** Clicked once: the box grows to show its whole description, and `hint` says what a second click does. */
  expanded?: boolean;
  hint?: string | null;
  /** The agent's plan steps that touch this box. */
  planSteps?: number[];
  /** How this box differs from the branch on GitHub. */
  change?: ChangeMark;
};

export type CodeFlowNode = Node<CodeNodeData, 'code'>;

function CodeNodeView({ data }: NodeProps<CodeFlowNode>) {
  const { node, emphasis, group, context, expanded } = data;
  const size = nodeSize(node);
  const badges: { text: string; title: string; cls: string }[] = [];
  if (data.change === 'added') badges.push({ text: 'new', title: 'Not on GitHub yet. Click to see the code.', cls: 'change-added' });
  if (data.change === 'changed') badges.push({ text: 'edited', title: 'Differs from GitHub. Click to see what changed.', cls: 'change-changed' });
  if (data.change === 'removed') badges.push({ text: 'removed', title: 'Removed: still on GitHub.', cls: 'change-removed' });
  /** Tables and databases read from the models are described by the AI; other database boxes aren't. */
  const fromSchema = Boolean(node.table || node.database);
  if (node.sccId) badges.push({ text: '⟲', title: 'Part of a cycle: functions that call each other', cls: 'cycle' });
  if (data.change === 'removed' || (data.change === 'added' && node.descriptionStatus !== 'done')) {
    // Already badged, and there may be nothing to describe or update.
  } else if (node.descriptionStatus === 'stale') badges.push({ text: 'stale', title: 'Changed since it was described. Click Update to describe it again.', cls: 'stale' });
  else if (node.descriptionStatus !== 'done' && ((node.kind !== 'db' && node.kind !== 'external') || fromSchema)) {
    badges.push({ text: 'new', title: 'Not described yet. Click Update to describe it.', cls: 'stale' });
  }
  if (node.routePathResolved === false) badges.push({ text: '{?}', title: "Part of this path couldn't be worked out from the code", cls: 'unresolved' });
  if (node.unresolvedCount > 0 && node.kind !== 'route') {
    badges.push({ text: `${node.unresolvedCount} ?`, title: `${node.unresolvedCount} calls inside couldn't be linked`, cls: 'unresolved' });
  }
  if (node.source === 'llm_inferred') badges.push({ text: 'inferred', title: 'Found by the AI, checked against the code', cls: 'inferred' });
  if (node.unused) badges.push({ text: 'unused', title: 'No screen shows or uses this', cls: 'unused' });
  if (node.table?.unused) badges.push({ text: 'unused', title: 'No code on the map reads or writes this table', cls: 'unused' });
  if (node.suggested) badges.push({ text: 'suggested', title: "Picked as a screen by its name or folder: Codedra couldn't read this app's navigation", cls: 'inferred' });
  if (node.kind === 'component' && (node.usedOnScreens ?? 0) > 1) {
    badges.push({ text: `${node.usedOnScreens} screens`, title: `Shown on ${node.usedOnScreens} screens`, cls: 'shared' });
  }
  const sub = subLine(node);
  const plainBox = node.kind !== 'route' && node.kind !== 'db' && node.kind !== 'external' && node.kind !== 'missing';

  return (
    <>
    <PlanBadges steps={data.planSteps} />
    <div
      className={`fm-node kind-${node.kind} emphasis-${emphasis}${context ? ' context' : ''}${expanded ? ' expanded' : ''}${data.change ? ` change-${data.change}` : ''}`}
      style={{ width: size.width, ...(expanded ? { minHeight: size.height } : { height: size.height }) }}
      title={expanded ? undefined : node.signature ?? node.name}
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
        {/* A command shows its palette title ("Codedra: Rescan"); its ID is in the tooltip. */}
        <span className="fm-name" title={node.httpMethod === 'CMD' ? node.routePath ?? undefined : undefined}>
          {node.kind === 'route' ? (node.httpMethod === 'CMD' ? node.name : node.routePath) : node.name}
        </span>
        {badges.map((b) => (
          <span key={b.text} className={`fm-badge ${b.cls}`} title={b.title}>
            {b.text}
          </span>
        ))}
      </div>
      {plainBox && sub !== null && <div className="fm-node-sub mono">{sub}</div>}
      {/* A route's description is its flow summary: too long for the box, so it shows only when expanded. */}
      {expanded ? (
        node.kind !== 'missing' && (
          <div className={`fm-node-desc full${node.description ? '' : ' muted'}`}>
            {node.description ??
              ((node.kind === 'db' || node.kind === 'external') && !fromSchema
                ? (node.signature ?? KIND_LABEL[node.kind])
                : 'Not described yet: run Update to describe it.')}
          </div>
        )
      ) : (
        node.description && plainBox && <div className="fm-node-desc">{node.description}</div>
      )}
      <div className="fm-node-foot">
        <span className="fm-node-file">{fileLine(node)}</span>
        {node.notCalledByApp && (
          <span className="fm-quiet-tag" title="No screen in the app calls this route. Often fine: admin, webhooks, health checks.">
            not called by the app
          </span>
        )}
        {group && (
          <span className={`fm-group-tag group-c${group.color % GROUP_COLORS}`} title={`Group: ${group.name}`}>
            {group.name}
          </span>
        )}
      </div>
      {expanded && data.hint && <div className="fm-click-hint">{data.hint}</div>}
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
    </>
  );
}

export const CodeNode = memo(CodeNodeView);

/** The line under the name: inputs for code, registered names for a screen, members for App-wide. */
function subLine(node: MapNode): string | null {
  if (node.kind === 'screen') return node.screenNames?.length ? node.screenNames.join(', ') : node.suggested ? 'screen (by its name)' : 'screen';
  if (node.kind === 'app') return node.signature;
  if (node.kind === 'component') return node.params?.length ? paramsLine({ ...node, returnsType: null }) : null;
  return `${node.isAsync ? 'async ' : ''}${paramsLine(node)}`;
}
