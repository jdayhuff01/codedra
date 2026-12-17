// One feature group in the Groups view: name, description, and how much is in it.
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { memo } from 'react';
import type { FeatureGroup, GroupsOverview } from '../../../src/shared/protocol';
import { PlanBadges } from './plan';

export const GROUP_WIDTH = 260;
export const GROUP_HEIGHT = 96;

/** `expanded`: clicked once, so it shows its whole description; `hint` says what a second click does. */
export type GroupNodeData = { group: FeatureGroup; expanded?: boolean; hint?: string | null; planSteps?: number[]; changes?: string };
export type GroupFlowNode = Node<GroupNodeData, 'featureGroup'>;

function GroupNodeView({ data }: NodeProps<GroupFlowNode>) {
  const g = data.group;
  return (
    <>
    <PlanBadges steps={data.planSteps} />
    <div
      className={`fm-group group-c${g.color % GROUP_COLORS} kind-${g.kind}${data.expanded ? ' expanded' : ''}`}
      style={{ width: GROUP_WIDTH, ...(data.expanded ? { minHeight: GROUP_HEIGHT } : { height: GROUP_HEIGHT }) }}
      title={data.expanded ? undefined : g.description ?? g.name}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="fm-group-name">{g.name}</div>
      {g.description && <div className="fm-group-desc">{g.description}</div>}
      <div className="fm-group-counts">
        {g.routeCount > 0 && `${g.routeCount} ${g.routeCount === 1 ? 'route' : 'routes'} · `}
        {g.nodeCount} {g.nodeCount === 1 ? 'function' : 'functions'}
        {data.changes && <span className="fm-group-change"> · {data.changes}</span>}
      </div>
      {data.expanded && data.hint && <div className="fm-click-hint">{data.hint}</div>}
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
    </>
  );
}

/** Number of group colours in styles.css (group-c0 … group-c7). */
export const GROUP_COLORS = 8;

export const GroupNode = memo(GroupNodeView);

// ---- A screen on the left of the Groups view (spec §4e) ----

export const SCREEN_BOX_WIDTH = 220;
export const SCREEN_BOX_HEIGHT = 64;

/** `expanded`: clicked once, so it shows its description; a second click opens it. */
export type ScreenBoxData = { screen: GroupsOverview['screens'][number]; expanded?: boolean; hint?: string | null; planSteps?: number[] };
export type ScreenBoxFlowNode = Node<ScreenBoxData, 'screenBox'>;

function ScreenBoxView({ data }: NodeProps<ScreenBoxFlowNode>) {
  const s = data.screen;
  const isApp = s.kind === 'app';
  return (
    <>
    <PlanBadges steps={data.planSteps} />
    <div
      className={`fm-screen-box kind-${s.kind}${data.expanded ? ' expanded' : ''}`}
      style={{ width: SCREEN_BOX_WIDTH, ...(data.expanded ? { minHeight: SCREEN_BOX_HEIGHT } : { height: SCREEN_BOX_HEIGHT }) }}
      title={data.expanded ? undefined : s.description ?? (isApp ? 'Code that runs whichever screen is open' : s.name)}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="fm-screen-box-name">
        <span className="fm-tag">{isApp ? 'app' : 'screen'}</span> {s.name}
      </div>
      {data.expanded && (
        <div className={`fm-screen-box-desc${s.description ? '' : ' muted'}`}>
          {s.description ?? (isApp ? 'Code that runs whichever screen is open. ' : '') + 'Not described yet: run Update to describe it.'}
        </div>
      )}
      <div className="fm-group-counts">
        {s.calls} backend {s.calls === 1 ? 'call' : 'calls'}
      </div>
      {data.expanded && data.hint && <div className="fm-click-hint">{data.hint}</div>}
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
    </>
  );
}

export const ScreenBox = memo(ScreenBoxView);

// ---- A database on the right of the Groups view (Database Schema plan) ----

export const DB_BOX_WIDTH = 230;
export const DB_BOX_HEIGHT = 84;

export type DatabaseBoxData = { database: GroupsOverview['databases'][number]; expanded?: boolean; hint?: string | null; planSteps?: number[] };
export type DatabaseBoxFlowNode = Node<DatabaseBoxData, 'databaseBox'>;

function DatabaseBoxView({ data }: NodeProps<DatabaseBoxFlowNode>) {
  const d = data.database;
  return (
    <>
    <PlanBadges steps={data.planSteps} />
    <div
      className={`fm-db-box${data.expanded ? ' expanded' : ''}`}
      style={{ width: DB_BOX_WIDTH, ...(data.expanded ? { minHeight: DB_BOX_HEIGHT } : { height: DB_BOX_HEIGHT }) }}
      title={data.expanded ? undefined : d.description ?? `${d.name}: ${d.tableNames.join(', ')}`}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="fm-screen-box-name">
        <span className="fm-tag">db</span> {d.name}
      </div>
      {data.expanded ? (
        <div className={`fm-screen-box-desc${d.description ? '' : ' muted'}`}>{d.description ?? 'Not described yet: run Update to describe it.'}</div>
      ) : (
        <div className="fm-db-box-tables mono">{d.tableNames.join(', ')}</div>
      )}
      <div className="fm-group-counts">
        {d.tables} {d.tables === 1 ? 'table' : 'tables'} · schema from code
      </div>
      {data.expanded && data.hint && <div className="fm-click-hint">{data.hint}</div>}
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
    </>
  );
}

export const DatabaseBox = memo(DatabaseBoxView);
