// The agent's plan drawn on the map (Phase 2 spec §5): a numbered badge on each box a step touches,
// and a dashed placeholder for each box the plan will create.
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { memo } from 'react';
import type { AgentPlan, PlanBox } from '../../../src/shared/protocol';

export const PLANNED_WIDTH = 230;
export const PLANNED_HEIGHT = 64;
const GAP = 24;

/** The step numbers on a box, drawn over its top-left corner. */
export function PlanBadges({ steps }: { steps?: number[] }) {
  if (!steps?.length) return null;
  return (
    <div className="fm-plan-badges">
      {steps.map((n) => (
        <span key={n} className="fm-plan-badge">
          {n}
        </span>
      ))}
    </div>
  );
}

export type PlannedNodeData = { box: PlanBox; planSteps: number[] };
export type PlannedFlowNode = Node<PlannedNodeData, 'planned'>;

function PlannedNodeView({ data }: NodeProps<PlannedFlowNode>) {
  const { box } = data;
  return (
    <>
      <PlanBadges steps={data.planSteps} />
      <div className="fm-planned" style={{ width: PLANNED_WIDTH, height: PLANNED_HEIGHT }} title="The plan creates this. It doesn't exist yet.">
        <Handle type="target" position={Position.Left} isConnectable={false} />
        <div className="fm-planned-name">
          <span className="fm-tag">new</span> {box.name}
        </div>
        <div className="muted fm-node-file">{box.filePath}</div>
        <Handle type="source" position={Position.Right} isConnectable={false} />
      </div>
    </>
  );
}

export const PlannedNode = memo(PlannedNodeView);

/** Which steps (numbered from 1) touch each box, and each group. */
export function planSteps(plan: AgentPlan): { nodes: Map<string, number[]>; groups: Map<string, number[]> } {
  const nodes = new Map<string, number[]>();
  const groups = new Map<string, number[]>();
  const add = (map: Map<string, number[]>, id: string, step: number) => {
    const steps = map.get(id) ?? [];
    if (!steps.includes(step)) map.set(id, [...steps, step]);
  };
  plan.steps.forEach((s, i) => {
    for (const box of s.boxes) {
      if (box.nodeId) add(nodes, box.nodeId, i + 1);
      if (box.groupId) add(groups, box.groupId, i + 1);
    }
  });
  return { nodes, groups };
}

const plannedId = (box: PlanBox) => `planned:${box.filePath}:${box.name}`;

/**
 * Placeholders for the boxes the plan will create, each below the boxes of its feature group (or below
 * the whole map when its group isn't on screen). `onlyGroup`: a group's view shows only its own.
 */
export function plannedNodes(plan: AgentPlan, shown: Node[], onlyGroup: string | null): PlannedFlowNode[] {
  const fresh = new Map<string, { box: PlanBox; steps: number[] }>();
  plan.steps.forEach((s, i) => {
    for (const box of s.boxes) {
      if (box.nodeId || (onlyGroup && box.groupId !== onlyGroup)) continue;
      const entry = fresh.get(plannedId(box)) ?? { box, steps: [] };
      if (!entry.steps.includes(i + 1)) entry.steps.push(i + 1);
      fresh.set(plannedId(box), entry);
    }
  });
  /** How many placeholders are already stacked under each group. */
  const stacked = new Map<string, number>();
  return [...fresh].map(([id, { box, steps }]) => {
    const own = shown.filter((n) => box.groupId && (n.data as { node?: { groupId: string | null } }).node?.groupId === box.groupId);
    const near = own.length ? own : shown;
    const key = own.length ? box.groupId! : '';
    const below = stacked.get(key) ?? 0;
    stacked.set(key, below + 1);
    const x = near.length ? Math.min(...near.map((n) => n.position.x)) : 0;
    const bottom = near.length ? Math.max(...near.map((n) => n.position.y + (n.height ?? PLANNED_HEIGHT))) : 0;
    return {
      id,
      type: 'planned',
      position: { x, y: bottom + GAP + below * (PLANNED_HEIGHT + GAP) },
      width: PLANNED_WIDTH,
      height: PLANNED_HEIGHT,
      data: { box, planSteps: steps },
    };
  });
}

/** The IDs on the map of one step's boxes: existing ones, their placeholders, and their groups. */
export function stepIds(plan: AgentPlan, step: number): { boxes: Set<string>; groups: Set<string> } {
  const boxes = new Set<string>();
  const groups = new Set<string>();
  for (const box of plan.steps[step - 1]?.boxes ?? []) {
    boxes.add(box.nodeId ?? plannedId(box));
    if (box.groupId) groups.add(box.groupId);
  }
  return { boxes, groups };
}
