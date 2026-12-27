// Screen 5: CodedraMap (spec §2). React Flow canvas laid out by ELK. Views: the Groups overview
// (one box per feature group), Everything, one group, or one route's flow. Search, highlight of
// everything connected to the selection, and a legend.
import {
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeOverlay, DescriptionsState, FeatureGroup, GroupsOverview, MapEdge, MapGraph, MapOverview, PlanOverlay, SearchHit, Walkthrough, WalkthroughStep } from '../../../src/shared/protocol';
import type { Nav } from '../App';
import { formatNumber } from '../format';
import { arrowMarks, changeMarks, changeShape, changesInGroup, diffPathOf, groupCounts, withChange } from '../map/change';
import { ChangePanel } from '../map/ChangePanel';
import { CodeNode, type CodeFlowNode } from '../map/CodeNode';
import { FlowEdge, type Packet } from '../map/FlowEdge';
import { connected, isLit, layout, layoutBoxes, linkedTo, visibleGraph, type Highlight } from '../map/graph';
import {
  DB_BOX_HEIGHT,
  DB_BOX_WIDTH,
  DatabaseBox,
  GROUP_HEIGHT,
  GROUP_WIDTH,
  GroupNode,
  SCREEN_BOX_HEIGHT,
  SCREEN_BOX_WIDTH,
  ScreenBox,
  type DatabaseBoxFlowNode,
  type GroupFlowNode,
  type ScreenBoxFlowNode,
} from '../map/GroupNode';
import { isFrontendKind, KIND_LABEL, nodeSize, tableSize } from '../map/kinds';
import { PlannedNode, plannedNodes, planSteps, stepIds } from '../map/plan';
import { TableNode, type TableFlowNode } from '../map/TableNode';
import { UpdateStatus } from '../map/UpdateStatus';
import { WalkthroughPanel } from '../map/WalkthroughPanel';
import { onEvent, request } from '../rpc';

// Not 'group': React Flow has a built-in node type with that name and its own styling.
const nodeTypes = { code: CodeNode, featureGroup: GroupNode, screenBox: ScreenBox, databaseBox: DatabaseBox, table: TableNode, planned: PlannedNode };
const edgeTypes = { flow: FlowEdge };

type View =
  | { kind: 'groups' }
  | { kind: 'all' }
  | { kind: 'screens' }
  | { kind: 'group'; id: string }
  | { kind: 'route'; id: string }
  | { kind: 'screen'; id: string }
  /** One database's tables and how they link (Database Schema plan). */
  | { kind: 'schema'; id: string }
  /** One box and everything connected to it: what leads to it and what it calls. */
  | { kind: 'focus'; id: string }
  /** The walkthrough with this number, on every box it could pass through. */
  | { kind: 'walkthrough'; id: string };

/** Keeps what's fitted clear of the walkthrough panel on the right. */
const BESIDE_PANEL = { top: '50px', bottom: '50px', left: '50px', right: '340px' } as const;

const encode = (v: View) => ('id' in v ? `${v.kind}:${v.id}` : v.kind);
const decode = (s: string): View => {
  const [kind, id] = s.split(/:(.*)/);
  if (kind === 'group' || kind === 'route' || kind === 'screen' || kind === 'schema' || kind === 'focus' || kind === 'walkthrough') return { kind, id };
  return kind === 'groups' ? { kind: 'groups' } : kind === 'screens' ? { kind: 'screens' } : { kind: 'all' };
};

/**
 * Where a second click on a box takes the user (the zoomed-in view of that box), with the hint the
 * expanded box shows. Null when there's nothing closer to show.
 */
function zoomOf(n: Node): { view: View; hint: string } | null {
  if (n.type === 'featureGroup') return { view: { kind: 'group', id: n.id }, hint: 'Click again to open the group' };
  if (n.type === 'screenBox') {
    return (n as ScreenBoxFlowNode).data.screen.kind === 'app'
      ? { view: { kind: 'screens' }, hint: 'Click again to see its parts' }
      : { view: { kind: 'screen', id: n.id }, hint: 'Click again to see it end to end' };
  }
  if (n.type === 'databaseBox') return { view: { kind: 'schema', id: n.id }, hint: 'Click again to see its tables' };
  if ((n as CodeFlowNode).data.node.database) return { view: { kind: 'schema', id: n.id }, hint: 'Click again to see its tables' };
  if (n.type === 'table') return { view: { kind: 'focus', id: n.id }, hint: 'Click again to see the code that reads and writes it' };
  switch ((n as CodeFlowNode).data.node.kind) {
    case 'route':
      return { view: { kind: 'route', id: n.id }, hint: 'Click again to open its flow' };
    case 'screen':
    case 'component':
      return { view: { kind: 'screen', id: n.id }, hint: 'Click again to see it end to end' };
    case 'app':
      return { view: { kind: 'screens' }, hint: 'Click again to see its parts' };
    case 'missing':
    case 'ui_helper':
      return null;
    default:
      return { view: { kind: 'focus', id: n.id }, hint: 'Click again to see everything connected to it' };
  }
}

/** What's on the canvas: the code map for a view, or the Groups overview. */
type Laid =
  | { mode: 'code'; graph: MapGraph; nodes: (CodeFlowNode | TableFlowNode)[]; edges: MapEdge[]; hidden: number }
  | { mode: 'groups'; overview: GroupsOverview; nodes: (GroupFlowNode | ScreenBoxFlowNode | DatabaseBoxFlowNode)[]; edges: Edge[] };

export function MapScreen(props: { nav: Nav; initialRouteId: string | null }) {
  return (
    <ReactFlowProvider>
      <MapCanvas {...props} />
    </ReactFlowProvider>
  );
}

function MapCanvas({ nav, initialRouteId }: { nav: Nav; initialRouteId: string | null }) {
  const flow = useReactFlow();
  const [overview, setOverview] = useState<MapOverview | null>(null);
  const [groups, setGroups] = useState<FeatureGroup[]>([]);
  const [databases, setDatabases] = useState<GroupsOverview['databases']>([]);
  const [view, setView] = useState<View | null>(
    initialRouteId === 'screens'
      ? { kind: 'screens' }
      : initialRouteId?.startsWith('screen:')
      ? { kind: 'screen', id: initialRouteId.slice('screen:'.length) }
      : initialRouteId?.startsWith('schema:')
      ? { kind: 'schema', id: initialRouteId.slice('schema:'.length) }
      : initialRouteId
        ? { kind: 'route', id: initialRouteId }
        : null,
  );
  const [showAll, setShowAll] = useState(false);
  /** Screens view: also draw which screen opens which (off by default, spec §4e step 11). */
  const [screenLinks, setScreenLinks] = useState(false);
  const [laid, setLaid] = useState<Laid | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  /**
   * The box clicked once: it shows its whole description and what it's connected to is lit. A second
   * click zooms in on it (zoomOf).
   */
  const [expanded, setExpanded] = useState<string | null>(null);
  useEffect(() => setExpanded(null), [view]);
  /** Views zoomed out of, for the Back button. */
  const [history, setHistory] = useState<View[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [legend, setLegend] = useState(false);
  const descriptions = useDescriptionsState();
  const [reloadKey, setReloadKey] = useState(0);
  /** Node to centre on once the current layout is on screen. */
  const centreOn = useRef<string | null>(null);
  /** The box last clicked on the map itself: selecting it doesn't move the view. */
  const clicked = useRef<string | null>(null);
  /** The walkthrough on the map (map_show). While it's open, it alone decides what's lit and faded. */
  const [walkthrough, setWalkthrough] = useState<Walkthrough | null>(null);
  /** Its step being looked at, from 0. */
  const [step, setStep] = useState<number | null>(null);
  /** The view to go back to when it closes. */
  const beforeWalkthrough = useRef<View | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  const walkthroughBoxes = walkthrough?.boxIds.join() ?? '';
  /** The agent's plan, while it's shown on the map. */
  const [plan, setPlan] = useState<PlanOverlay | null>(null);
  /** The plan step whose boxes are lit; clicking the map puts it out. */
  const [planStep, setPlanStep] = useState<number | null>(null);
  /** The last "show on map" request that has been brought into view. */
  const shownPlan = useRef<string | null>(null);
  /** Which view `laid` was made for. */
  const laidFor = useRef('');
  /** What differs from the branch on GitHub, drawn on top of the map unless its box is unticked. */
  const [change, setChange] = useState<ChangeOverlay | null>(null);
  const [showChange, setShowChange] = useState(true);
  const diff = showChange && !walkthrough ? change?.diff ?? null : null;
  const diffRef = useRef(diff);
  diffRef.current = diff;
  const shape = diff ? changeShape(diff) : '';
  /** The last "show on map" request for the change that has been brought into view. */
  const shownChange = useRef(0);
  /** Fade what didn't change, so the changes stand out. */
  const [spotlight, setSpotlight] = useState(true);
  /** The box last picked in the list of changes. */
  const [focused, setFocused] = useState<string | null>(null);

  // Route list and groups; reloaded whenever the map changes.
  useEffect(() => {
    Promise.all([request('map.getOverview'), request('map.getGroups')]).then(
      ([o, g]) => {
        setOverview(o);
        setGroups(g.groups);
        setDatabases(g.databases);
        // First open: start on the Groups view once groups exist.
        setView((v) => v ?? (g.groups.length > 0 ? { kind: 'groups' } : { kind: 'all' }));
      },
      (err: Error) => setError(err.message),
    );
  }, [reloadKey]);

  // Also asked for on opening, and after a rescan (which may have removed some of its boxes).
  useEffect(() => {
    void request('walkthrough.get').then(setWalkthrough);
  }, [reloadKey]);

  // A new walkthrough takes over the view; closing it goes back.
  const walkthroughId = walkthrough?.id ?? null;
  useEffect(() => {
    const current = viewRef.current;
    if (walkthroughId === null) {
      if (current?.kind !== 'walkthrough') return;
      setView(beforeWalkthrough.current ?? (groups.length ? { kind: 'groups' } : { kind: 'all' }));
      return;
    }
    if (current?.kind !== 'walkthrough') beforeWalkthrough.current = current;
    centreOn.current = null;
    setStep(null);
    setExpanded(null);
    setPlanStep(null);
    setFocused(null);
    setView({ kind: 'walkthrough', id: String(walkthroughId) });
  }, [walkthroughId]);

  /** The user moved to another view: the walkthrough is over. */
  const leaveWalkthrough = () => {
    if (!walkthrough) return;
    setWalkthrough(null);
    void request('walkthrough.close');
  };

  useEffect(() => {
    const offs = [
      onEvent('walkthrough.overlay', setWalkthrough),
      onEvent('scan.completed', () => setReloadKey((k) => k + 1)),
      onEvent('map.updated', () => setReloadKey((k) => k + 1)),
      onEvent('map.focusRoute', ({ routeId }) => {
        // Asking for something else ends a walkthrough.
        void request('walkthrough.close');
        setView({ kind: 'route', id: routeId });
      }),
      onEvent('map.focusScreen', ({ screenId }) => {
        void request('walkthrough.close');
        setView({ kind: 'screen', id: screenId });
      }),
      onEvent('map.focusDatabase', ({ databaseId }) => {
        void request('walkthrough.close');
        setView({ kind: 'schema', id: databaseId });
      }),
      onEvent('plan.overlay', setPlan),
      onEvent('change.overlay', setChange),
      onEvent('selection.changed', ({ nodeId }) => {
        setSelected(nodeId);
        if (nodeId) setPlanStep(null);
        // Something else selected (search, Inspector, editor): the expanded box closes.
        setExpanded((e) => (e === nodeId ? e : null));
        // Selected somewhere else (search, Inspector, routes list, editor): bring it into view.
        centreOn.current = nodeId && nodeId !== clicked.current ? nodeId : null;
        clicked.current = null;
      }),
    ];
    void request('plan.getOverlay').then(setPlan);
    void request('change.getOverlay').then(setChange);
    // Opening the map with something already selected: centre on it.
    request('selection.get').then(({ nodeId }) => {
      setSelected(nodeId);
      centreOn.current = nodeId;
    });
    return () => offs.forEach((off) => off());
  }, []);

  const focusNode = useCallback(
    (id: string) => {
      centreOn.current = null;
      void flow.fitView({ nodes: [{ id }], padding: 1.2, maxZoom: 1.1, duration: 300 });
    },
    [flow],
  );

  // Fetch and lay out the current view.
  useEffect(() => {
    if (!view) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      let next: Laid;
      if (view.kind === 'groups') {
        const g = await request('map.getGroups');
        // Screens on the left (column 0), the backend groups they call to the right.
        // Databases in a column on the far right (Database Schema plan).
        const withScreens = g.screens.length > 0;
        const withDatabases = g.databases.length > 0;
        const partitioned = withScreens || withDatabases;
        const groupColumn = withScreens ? 1 : 0;
        const boxes = [
          ...g.screens.map((s) => ({ id: s.id, width: SCREEN_BOX_WIDTH, height: SCREEN_BOX_HEIGHT, partition: 0 })),
          ...g.groups.map((group) => ({ id: group.id, width: GROUP_WIDTH, height: GROUP_HEIGHT, ...(partitioned ? { partition: groupColumn } : {}) })),
          ...g.databases.map((d) => ({ id: d.id, width: DB_BOX_WIDTH, height: DB_BOX_HEIGHT, partition: groupColumn + 1 })),
        ];
        const allLinks = [...g.screenLinks, ...g.links];
        const links = [...allLinks, ...g.databaseLinks].map((l) => ({ id: `${l.from}>${l.to}`, from: l.from, to: l.to }));
        const positions = await layoutBoxes(boxes, links, { between: 120, within: 40 }, partitioned);
        const at = (id: string) => ({ x: positions.get(id)?.x ?? 0, y: positions.get(id)?.y ?? 0 });
        const screenIds = new Set(g.screens.map((s) => s.id));
        next = {
          mode: 'groups',
          overview: g,
          nodes: [
            ...g.screens.map(
              (screen): ScreenBoxFlowNode => ({
                id: screen.id,
                type: 'screenBox',
                position: at(screen.id),
                width: SCREEN_BOX_WIDTH,
                height: SCREEN_BOX_HEIGHT,
                data: { screen },
              }),
            ),
            ...g.groups.map(
              (group): GroupFlowNode => ({
                id: group.id,
                type: 'featureGroup',
                position: at(group.id),
                width: GROUP_WIDTH,
                height: GROUP_HEIGHT,
                data: { group },
              }),
            ),
            ...g.databases.map(
              (database): DatabaseBoxFlowNode => ({
                id: database.id,
                type: 'databaseBox',
                position: at(database.id),
                width: DB_BOX_WIDTH,
                height: DB_BOX_HEIGHT,
                data: { database },
              }),
            ),
          ],
          edges: [
            ...allLinks.map((l) => ({
              id: `${l.from}>${l.to}`,
              source: l.from,
              target: l.to,
              type: 'default',
              className: `fm-edge group-link ${screenIds.has(l.from) ? 'kind-http screen-link' : 'kind-call'}`,
              label: `${l.calls} ${l.calls === 1 ? 'call' : 'calls'}`,
              labelBgPadding: [4, 2] as [number, number],
              labelBgBorderRadius: 3,
              markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: 'var(--fm-edge)' },
              style: { strokeWidth: Math.min(1 + Math.log2(l.calls + 1), 5) },
            })),
            // A group's reads and writes into a database's tables.
            ...g.databaseLinks.map((l) => ({
              id: `${l.from}>${l.to}`,
              source: l.from,
              target: l.to,
              type: 'default',
              className: 'fm-edge group-link kind-db-link',
              label: accessLabel(l.reads, l.writes, l.calls),
              labelBgPadding: [4, 2] as [number, number],
              labelBgBorderRadius: 3,
              markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: 'var(--fm-edge)' },
              style: { strokeWidth: Math.min(1 + Math.log2(l.calls + 1), 5) },
            })),
          ],
        };
      } else if (view.kind === 'schema') {
        // One database: its tables, foreign keys, and relations joined in code. No columns: links go any way.
        const graph = await request('map.getGraph', { databaseId: view.id });
        const positions = await layoutBoxes(
          graph.nodes.map((n) => ({ id: n.id, ...tableSize(n) })),
          graph.edges.map((e) => ({ id: e.id, from: e.from, to: e.to })),
          { between: 90, within: 36 },
        );
        next = {
          mode: 'code',
          graph,
          hidden: 0,
          edges: graph.edges,
          nodes: graph.nodes.map(
            (node): TableFlowNode => ({
              id: node.id,
              type: 'table',
              position: { x: positions.get(node.id)?.x ?? 0, y: positions.get(node.id)?.y ?? 0 },
              ...tableSize(node),
              data: { node, emphasis: 'none' },
            }),
          ),
        };
      } else {
        const walk = view.kind === 'walkthrough' ? walkthrough : null;
        let graph = await request('map.getGraph', {
          routeId: view.kind === 'route' ? view.id : null,
          groupId: view.kind === 'group' ? view.id : null,
          view: view.kind === 'screens' ? 'screens' : walk?.withScreens ? 'combined' : null,
          screenId: view.kind === 'screen' ? view.id : null,
        });
        if (walk) {
          // What the routes reach and the screens, plus the walkthrough's own boxes wherever they are.
          const keep = new Set([...visibleGraph(graph, false, true).nodes.map((n) => n.id), ...walk.boxIds]);
          for (const n of graph.nodes) if (isFrontendKind(n.kind)) keep.add(n.id);
          const lights = new Set(walk.boxIds);
          graph = {
            ...graph,
            nodes: graph.nodes.filter((n) => keep.has(n.id)),
            edges: graph.edges.filter((e) => keep.has(e.from) && keep.has(e.to) && (e.kind !== 'navigates' || (lights.has(e.from) && lights.has(e.to)))),
          };
        }
        if (view.kind === 'focus') {
          // One box zoomed in: it, everything upstream of it (up to the routes) and everything it calls.
          const around = connected(view.id, graph.edges).nodes;
          around.add(view.id);
          graph = { ...graph, nodes: graph.nodes.filter((n) => around.has(n.id)), edges: graph.edges.filter((e) => around.has(e.from) && around.has(e.to)) };
        }
        const seen = visibleGraph(graph, showAll || view.kind === 'focus' || view.kind === 'walkthrough', screenLinks || view.kind === 'walkthrough');
        const open = diffRef.current;
        const visible = open ? { ...withChange(graph, seen, open, view), hidden: seen.hidden } : seen;
        const positions = await layout(visible.nodes, visible.edges);
        const colour = new Map(graph.groups.map((g) => [g.id, { name: g.name, color: g.color }]));
        const context = new Set(graph.contextNodeIds);
        next = {
          mode: 'code',
          graph,
          hidden: visible.hidden,
          edges: visible.edges,
          nodes: visible.nodes.map((node) => ({
            id: node.id,
            type: 'code',
            position: { x: positions.get(node.id)?.x ?? 0, y: positions.get(node.id)?.y ?? 0 },
            // Known sizes, so fitting the view works before React Flow has measured the boxes.
            ...nodeSize(node),
            data: { node, emphasis: 'none', group: node.groupId ? colour.get(node.groupId) ?? null : null, context: context.has(node.id) },
          })),
        };
      }
      if (cancelled) return;
      laidFor.current = `${encode(view)}|${showAll}|${shape}`;
      setLaid(next);
      setLoading(false);
      requestAnimationFrame(() => {
        const target = centreOn.current;
        if (view.kind === 'walkthrough' && walkthrough) {
          centreOn.current = null;
          void flow.fitView({ nodes: walkthrough.boxIds.map((id) => ({ id })), padding: BESIDE_PANEL, maxZoom: 1.1, duration: 250 });
        } else if (target && next.nodes.some((n) => n.id === target)) focusNode(target);
        else void flow.fitView({ padding: 0.12, duration: 250 });
      });
    })().catch((err: Error) => {
      if (!cancelled) {
        setError(err.message);
        setLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [view, showAll, screenLinks, reloadKey, shape, walkthroughBoxes]);

  // When the selection is something not on screen, switch to a view that has it, then centre on it.
  useEffect(() => {
    if (!laid || !selected || centreOn.current !== selected || view?.kind === 'walkthrough') return;
    if (laid.nodes.some((n) => n.id === selected)) {
      focusNode(selected);
      return;
    }
    // A database's schema view shows its tables, not the database itself.
    if (view?.kind === 'schema' && view.id === selected) return;
    if (laid.mode === 'groups') {
      // Open the selected box's group, or a database's schema.
      void request('node.get', { nodeId: selected }).then((d) => {
        setView(
          d?.node.database
            ? { kind: 'schema', id: d.node.id }
            : d?.node.groupId
              ? { kind: 'group', id: d.node.groupId }
              : { kind: 'all' },
        );
      });
      return;
    }
    const inGraph = laid.graph.nodes.some((n) => n.id === selected);
    if (inGraph && !showAll) {
      setShowAll(true);
      return;
    }
    if (inGraph) return;
    // Screens and components live in the Screens view; everything else in Everything.
    void request('node.get', { nodeId: selected }).then((d) => {
      const kind = d?.node.kind;
      if (d?.node.database) setView({ kind: 'schema', id: d.node.id });
      else if (kind === 'screen' || kind === 'component' || kind === 'app') {
        if (view?.kind !== 'screens') setView({ kind: 'screens' });
      } else if (view?.kind !== 'all') setView({ kind: 'all' });
      else if (!showAll) setShowAll(true);
    });
  }, [selected, laid, view, showAll, focusNode]);

  // Emphasis: the selection and everything connected to it stand out; the rest fades.
  const codeEdges = laid?.mode === 'code' ? laid.edges : null;
  const lit = useMemo<Highlight | null>(() => {
    if (walkthrough) {
      // Its boxes, and the arrows between them.
      const boxes = new Set(walkthrough.boxIds);
      return { nodes: boxes, up: boxes, down: boxes };
    }
    return codeEdges && selected ? connected(selected, codeEdges) : null;
  }, [codeEdges, selected, walkthrough]);
  const currentBox = step === null ? null : walkthrough?.steps[step]?.nodeId ?? null;
  // Groups view: everything linked to the expanded box (for a screen, the groups it reaches).
  const groupFlow = useMemo(() => (laid?.mode === 'groups' && expanded ? linkedTo(expanded, laid.overview) : null), [laid, expanded]);
  /** The expanded box grows to fit (no fixed height), sits above its neighbours, and says what a second click does. */
  const grow = useCallback(
    <T extends Node>(n: T): T => {
      const zoom = zoomOf(n);
      const here = zoom && view && encode(zoom.view) === encode(view);
      return { ...n, height: undefined, zIndex: 10, data: { ...n.data, expanded: true, hint: zoom && !here ? zoom.hint : null } };
    },
    [view],
  );
  const viewNodes = useMemo<Node[]>(() => {
    if (!laid) return [];
    if (laid.mode === 'groups') {
      if (!groupFlow) return laid.nodes;
      return laid.nodes.map((n): Node => (n.id === expanded ? grow(n) : { ...n, className: groupFlow.nodes.has(n.id) ? 'fm-lit' : 'fm-dim' }));
    }
    return laid.nodes.map((n) => {
      const flowNode = { ...n, data: { ...n.data, emphasis: !lit ? 'none' : n.id === (walkthrough ? currentBox : selected) ? 'selected' : lit.nodes.has(n.id) ? 'lit' : 'dim' } } as
        | CodeFlowNode
        | TableFlowNode;
      return n.id === expanded ? grow(flowNode) : flowNode;
    });
  }, [laid, lit, selected, groupFlow, expanded, grow, walkthrough, currentBox]);

  // The changes on top: boxes marked added, edited, removed or reached by it; counts on groups.
  const changedNodes = useMemo<Node[]>(() => {
    if (!diff) return viewNodes;
    const marks = changeMarks(diff);
    const counts = groupCounts(diff);
    return viewNodes.map((n): Node => {
      if (n.type === 'featureGroup') return counts.has(n.id) ? { ...n, data: { ...n.data, changes: counts.get(n.id) } } : n;
      return marks.has(n.id) ? { ...n, data: { ...n.data, change: marks.get(n.id) } } : n;
    });
  }, [viewNodes, diff]);

  // The plan on top: step numbers on its boxes and groups, placeholders for new ones, one step lit.
  const nodes = useMemo<Node[]>(() => {
    if (walkthrough) {
      return changedNodes.map((n): Node => {
        const numbers = walkthrough.steps.flatMap((s, i) => (s.nodeId === n.id ? [i + 1] : []));
        if (!numbers.length) return n;
        const classes = [n.className, walkthrough.steps.some((s) => s.nodeId === n.id && s.link === 'unconfirmed') && 'fm-unconfirmed', n.id === currentBox && 'fm-focused'];
        return { ...n, className: classes.filter(Boolean).join(' '), data: { ...n.data, planSteps: numbers } };
      });
    }
    if (!plan || !laid) return changedNodes;
    const steps = planSteps(plan.plan);
    const badged = changedNodes.map((n): Node => {
      const numbers = (n.type === 'featureGroup' ? steps.groups : steps.nodes).get(n.id);
      return numbers ? { ...n, data: { ...n.data, planSteps: numbers } } : n;
    });
    const kind = view?.kind;
    // A placeholder goes once the change has the real box.
    const built = new Set(diff?.added.map((b) => `${b.filePath}:${b.name}`));
    const planned = (laid.mode === 'code' && (kind === 'all' || kind === 'group') ? plannedNodes(plan.plan, laid.nodes, view?.kind === 'group' ? view.id : null) : []).filter(
      (n) => !built.has(`${n.data.box.filePath}:${n.data.box.name}`),
    );
    const all: Node[] = [...badged, ...planned];
    if (!planStep || lit || groupFlow) return all;
    const { boxes, groups } = stepIds(plan.plan, planStep);
    return all.map((n): Node => {
      const on = boxes.has(n.id) || (n.type === 'featureGroup' && groups.has(n.id));
      if (n.type === 'code' || n.type === 'table') return { ...n, data: { ...n.data, emphasis: on ? 'lit' : 'dim' } };
      return { ...n, className: on ? 'fm-lit' : 'fm-dim' };
    });
  }, [changedNodes, diff, plan, planStep, laid, view, lit, groupFlow, walkthrough, currentBox]);

  const marks = useMemo(() => (diff ? changeMarks(diff) : null), [diff]);
  // Only fade when this view has a change to show, and nothing else is being lit.
  const fading = useMemo(() => {
    if (!diff || !marks || !laid || !spotlight || lit || groupFlow || planStep) return false;
    const counts = groupCounts(diff);
    return laid.nodes.some((n) => counts.has(n.id) || (marks.has(n.id) && marks.get(n.id) !== 'impact'));
  }, [diff, marks, laid, spotlight, lit, groupFlow, planStep]);
  const changedGroups = useMemo(() => new Set(diff ? groupCounts(diff).keys() : []), [diff]);
  const shownNodes = useMemo<Node[]>(() => {
    if (!marks) return nodes;
    return nodes.map((n): Node => {
      const mark = marks.get(n.id);
      const classes: string[] = [];
      // Boxes of the code map draw their own mark; the Groups view's are marked from outside.
      if (n.type === 'featureGroup' && changedGroups.has(n.id)) classes.push('fm-change-changed');
      else if ((n.type === 'screenBox' || n.type === 'databaseBox') && mark) classes.push(`fm-change-${mark}`);
      else if (fading && n.type !== 'planned' && n.id !== expanded && n.id !== focused) {
        if (!mark) classes.push('fm-quiet');
        else if (mark === 'impact') classes.push('fm-near');
      }
      if (n.id === focused) classes.push('fm-focused');
      return classes.length ? { ...n, className: [n.className, ...classes].filter(Boolean).join(' ') } : n;
    });
  }, [nodes, marks, changedGroups, fading, expanded, focused]);

  // A box picked in the list of changes: bring it into view, switching to Everything if need be.
  const showChanged = useCallback(
    (id: string) => {
      setFocused(id);
      setExpanded(null);
      setPlanStep(null);
      if (selected) void request('selection.set', { nodeId: null });
      if (laid?.nodes.some((n) => n.id === id)) {
        focusNode(id);
        return;
      }
      centreOn.current = id;
      if (view?.kind !== 'all') {
        setHistory([]);
        setView({ kind: 'all' });
      }
      setShowAll(true);
    },
    [laid, view, selected, focusNode],
  );

  // "Show on map" for the change: tick the box, and fit what it touches, in Everything if need be.
  useEffect(() => {
    if (walkthrough || !change || change.focusSeq === shownChange.current) return;
    if (!showChange) {
      setShowChange(true);
      return;
    }
    if (!laid || !view || laidFor.current !== `${encode(view)}|${showAll}|${shape}`) return;
    const touched = [...change.diff.added, ...change.diff.changed, ...change.diff.removed];
    const ids = new Set(touched.map((b) => b.id));
    const groupIds = new Set(touched.map((b) => b.groupId));
    const present = nodes.filter((n) => ids.has(n.id) || (n.type === 'featureGroup' && groupIds.has(n.id)));
    const complete = laid.mode === 'groups' ? present.length > 0 : present.length >= ids.size;
    if (!complete && !(view.kind === 'all' && showAll)) {
      setHistory([]);
      setShowAll(true);
      setView({ kind: 'all' });
      return;
    }
    shownChange.current = change.focusSeq;
    centreOn.current = null;
    setExpanded(null);
    setPlanStep(null);
    if (selected) void request('selection.set', { nodeId: null });
    requestAnimationFrame(() => {
      if (present.length) void flow.fitView({ nodes: present.map((n) => ({ id: n.id })), padding: 0.4, maxZoom: 1.1, duration: 300 });
    });
  }, [change, showChange, laid, view, showAll, shape, nodes, selected, flow, walkthrough]);

  // "Show on map" from the chat: bring the step's boxes (or the whole plan's) into view, switching to
  // Everything when this view doesn't have them all.
  useEffect(() => {
    if (walkthrough || !plan || !laid || !view || laidFor.current !== `${encode(view)}|${showAll}|${shape}`) return;
    const asked = `${plan.sessionId}:${plan.focusSeq}`;
    if (shownPlan.current === asked) return;
    const numbers = plan.focusStep ? [plan.focusStep] : plan.plan.steps.map((_, i) => i + 1);
    const wanted = numbers.map((n) => stepIds(plan.plan, n));
    const boxes = new Set(wanted.flatMap((w) => [...w.boxes]));
    const groupIds = new Set(wanted.flatMap((w) => [...w.groups]));
    const present = nodes.filter((n) => boxes.has(n.id) || (n.type === 'featureGroup' && groupIds.has(n.id)));
    const complete = laid.mode === 'groups' ? present.length > 0 || boxes.size === 0 : [...boxes].every((id) => present.some((n) => n.id === id));
    if (!complete && !(view.kind === 'all' && showAll)) {
      setHistory([]);
      setShowAll(true);
      setView({ kind: 'all' });
      return;
    }
    shownPlan.current = asked;
    centreOn.current = null;
    setExpanded(null);
    setPlanStep(plan.focusStep);
    if (selected) void request('selection.set', { nodeId: null });
    requestAnimationFrame(() => {
      if (present.length) void flow.fitView({ nodes: present.map((n) => ({ id: n.id })), padding: 0.4, maxZoom: 1.1, duration: 300 });
    });
  }, [plan, laid, view, showAll, shape, nodes, selected, flow, walkthrough]);
  const edges = useMemo<Edge[]>(() => {
    if (!laid) return [];
    if (laid.mode === 'groups') {
      if (!groupFlow) {
        if (!fading) return laid.edges;
        return laid.edges.map((e) => (changedGroups.has(e.source) || changedGroups.has(e.target) ? e : { ...e, className: `${e.className} quiet` }));
      }
      return laid.edges.map((e) => {
        const on = groupFlow.edges.has(e.id);
        const edge = { ...e, className: `${e.className} ${on ? 'lit' : 'dim'}`, zIndex: on ? 1 : 0 };
        return on ? flowing(edge) : edge;
      });
    }
    const changed = diff ? arrowMarks(diff) : null;
    return laid.edges.map((e) => {
      const base = toFlowEdge(e, lit, view?.kind === 'route');
      // Dots run along what's lit, and along a whole route flow. A removed call carries nothing.
      // On a walkthrough's step, only the arrows bringing its data move.
      const at = step === null ? undefined : walkthrough?.steps[step];
      const packet = at && packetFor(e, at);
      const on = at ? Boolean(packet) : lit ? isLit(e, lit) : view?.kind === 'route' && !fading;
      const carries = packet || (e.kind !== 'references' && e.kind !== 'navigates');
      const edge = on && carries && changed?.get(`${e.from}>${e.to}`) !== 'removed' ? flowing(base, packet) : base;
      const mark = changed?.get(`${e.from}>${e.to}`);
      if (!mark) return fading ? { ...edge, className: `${edge.className} quiet` } : edge;
      const color = `var(--fm-change-${mark})`;
      return { ...edge, className: `${edge.className} change-${mark}`, zIndex: 1, markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color } };
    });
  }, [laid, lit, view, groupFlow, diff, fading, changedGroups, walkthrough, step]);

  const [walking, setWalking] = useState(false);
  const [walkError, setWalkError] = useState<string | null>(null);
  const walkThroughChanges = () => {
    setWalking(true);
    setWalkError(null);
    request('walkthrough.uncommitted')
      .catch((err: Error) => setWalkError(err.message))
      .finally(() => setWalking(false));
  };

  const showStep = (index: number) => {
    setStep(index);
    const at = walkthrough?.steps[index];
    // The box, and where its data comes from, so the whole trip is in view.
    if (at?.onMap) void flow.fitView({ nodes: [...new Set([...at.path, at.nodeId])].map((id) => ({ id })), padding: BESIDE_PANEL, maxZoom: 1.1, duration: 300 });
  };

  const routes = overview?.routes ?? [];
  const screens = overview?.screens ?? [];
  const totals = overview?.totals;

  if (overview && totals && totals.routes + totals.functions + totals.middleware + totals.dependencies === 0) {
    return (
      <section className="app screen">
        <h1>No map yet</h1>
        <p className="muted">Scan this workspace to build its CodedraMap.</p>
        <button onClick={() => nav.go('preflight')}>Scan workspace</button>
      </section>
    );
  }

  const groupName = (id: string | null) => groups.find((g) => g.id === id)?.name;

  return (
    <div className="map-screen">
      <div className="map-toolbar">
        {history.length > 0 && !walkthrough && (
          <button
            className="secondary"
            onClick={() => {
              leaveWalkthrough();
              setView(history[history.length - 1]);
              setHistory((h) => h.slice(0, -1));
            }}
            title="Back to the view before you zoomed in"
          >
            ← Back
          </button>
        )}
        {view && view.kind !== 'groups' && groups.length > 0 && (
          <button
            className="secondary"
            onClick={() => {
              leaveWalkthrough();
              setHistory([]);
              setView({ kind: 'groups' });
            }}
            title="Back to the Groups view"
          >
            ← Groups
          </button>
        )}
        <select
          value={view ? encode(view) : ''}
          onChange={(e) => {
            leaveWalkthrough();
            setHistory([]);
            setView(decode(e.target.value));
          }}
          title="What to show on the map"
        >
          {view?.kind === 'focus' && (
            <option value={encode(view)}>
              Around {laid?.mode === 'code' ? laid.graph.nodes.find((n) => n.id === view.id)?.name ?? 'one box' : 'one box'}
            </option>
          )}
          {view?.kind === 'walkthrough' && <option value={encode(view)}>Walkthrough: {walkthrough?.title}</option>}
          {groups.length > 0 && <option value="groups">Groups overview ({groups.length})</option>}
          {screens.length > 0 && <option value="screens">Screens ({screens.length}) and the routes they call</option>}
          <option value="all">Everything{routes.length ? ` (${routes.length} routes)` : ''}</option>
          {screens.length > 0 && (
            <optgroup label="Screens">
              {screens.map((s) => (
                <option key={s.id} value={`screen:${s.id}`}>
                  {s.name} · {s.callCount} backend {s.callCount === 1 ? 'call' : 'calls'}
                  {s.suggested ? ' · suggested' : ''}
                </option>
              ))}
            </optgroup>
          )}
          {groups.length > 0 && (
            <optgroup label="Groups">
              {groups.map((g) => (
                <option key={g.id} value={`group:${g.id}`}>
                  {g.name} · {g.routeCount} routes, {g.nodeCount} functions
                </option>
              ))}
            </optgroup>
          )}
          {databases.length > 0 && (
            <optgroup label="Databases (schema from code)">
              {databases.map((d) => (
                <option key={d.id} value={`schema:${d.id}`}>
                  {d.name} · {d.tables} {d.tables === 1 ? 'table' : 'tables'}
                </option>
              ))}
            </optgroup>
          )}
          {routes.length > 0 && (
            <optgroup label="Routes">
              {routes.map((r) => (
                <option key={r.id} value={`route:${r.id}`}>
                  {r.method} {r.path} · {r.stepCount} steps{r.groupId && groupName(r.groupId) ? ` · ${groupName(r.groupId)}` : ''}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        <Search />
        <button
          className="secondary"
          disabled={walking}
          onClick={walkThroughChanges}
          title="The agent shows what you haven't committed yet, step by step. Uses your Anthropic API key."
        >
          {walking ? 'Starting…' : 'Walk me through uncommitted changes'}
        </button>
        {change && !walkthrough && (
          <label className="map-check" title={`Show what differs from ${change.base}: added, edited and removed, committed or not. Click a marked box to see its diff.`}>
            <input type="checkbox" checked={showChange} onChange={(e) => setShowChange(e.target.checked)} />
            Changes vs {change.base} ({change.diff.added.length + change.diff.changed.length + change.diff.removed.length})
          </label>
        )}
        {plan && !walkthrough && (
          <span className="map-plan">
            <select
              value={planStep ?? ''}
              onChange={(e) => void request('plan.showOnMap', { sessionId: plan.sessionId, step: e.target.value ? Number(e.target.value) : null })}
              title="The agent's plan. Numbers on the boxes are its steps."
            >
              <option value="">{plan.plan.approved ? 'Plan' : 'Proposed plan'}: all steps</option>
              {plan.plan.steps.map((s, i) => (
                <option key={i} value={i + 1}>
                  {i + 1}. {s.title}
                  {s.status === 'done' ? ' ✓' : ''}
                </option>
              ))}
            </select>
            <button className="secondary" onClick={() => void request('plan.hide')} title="Take the plan off the map">
              Hide plan
            </button>
          </span>
        )}
        {view?.kind === 'all' && laid?.mode === 'code' && (laid.hidden > 0 || showAll) && (
          <label className="map-check" title="Functions that no route reaches, such as migrations, scripts or validators the framework calls">
            <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
            Show unreached ({formatNumber(showAll ? laid.graph.nodes.length - visibleGraph(laid.graph, false).nodes.length : laid.hidden)})
          </label>
        )}
        {view?.kind === 'screens' && (
          <label className="map-check" title="Arrows from each screen to the screens it opens">
            <input type="checkbox" checked={screenLinks} onChange={(e) => setScreenLinks(e.target.checked)} />
            Screen links
          </label>
        )}
        {view?.kind === 'screen' && (
          <button
            className="secondary"
            onClick={() => {
              setHistory([]);
              setView({ kind: 'screens' });
            }}
            title="Back to every screen"
          >
            ← Screens
          </button>
        )}
        <span className="map-spacer" />
        {laid && (
          <span className="muted map-count">
            {loading
              ? 'Laying out…'
              : laid.mode === 'groups'
                ? laid.overview.screens.length
                  ? `${formatNumber(laid.overview.screens.length)} screens · ${formatNumber(laid.overview.groups.length)} groups · click a box to see what it connects to, again to open it`
                  : `${formatNumber(laid.nodes.length)} groups · click a group to see what it connects to, again to open it`
                : laid.graph.schemaView
                  ? `${formatNumber(laid.nodes.length)} tables · read from the models in the code, not the live database · click a table again to see the code that uses it`
                  : `${formatNumber(laid.nodes.length)} boxes · ${formatNumber(laid.edges.length)} arrows · click a box to see what it connects to, again to zoom in`}
          </span>
        )}
        <button className="secondary" onClick={() => void flow.fitView({ padding: 0.12, duration: 250 })} title="Fit the whole map in view">
          Fit
        </button>
        <button className={`secondary ${legend ? 'pressed' : ''}`} onClick={() => setLegend((v) => !v)}>
          Legend
        </button>
        <UpdateButton state={descriptions} />
        <button
          className="secondary"
          onClick={async () => {
            const { scanId } = await request('scan.rescan');
            nav.go('progress', { scanId });
          }}
          title="Scan the whole workspace again. Only boxes that are new or changed are sent to the AI."
        >
          Rescan
        </button>
      </div>

      {walkError && (
        <p className="error map-walk-error" role="alert">
          {walkError}{' '}
          <button className="link" onClick={() => setWalkError(null)}>
            Dismiss
          </button>
        </p>
      )}
      <UpdateStatus state={descriptions} />
      {error && <p className="error map-message">{error}</p>}

      <div className="map-canvas">
        <ReactFlow
          nodes={shownNodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodeClick={(event, n) => {
            // The second click of a double-click: the double-click opens the code instead.
            if (event.detail > 1) return;
            // A box the plan will create has nothing to open yet.
            if (n.type === 'planned') return;
            // In a walkthrough a box's click goes to its step (the next one, if it has several).
            if (walkthrough) {
              const own = walkthrough.steps.flatMap((s, i) => (s.nodeId === n.id ? [i] : []));
              if (own.length) showStep(own.find((i) => i > (step ?? -1)) ?? own[0]);
              if (n.id !== 'missing-route') void request('selection.set', { nodeId: n.id });
              return;
            }
            setPlanStep(null);
            setFocused(null);
            // A box with changes opens its diff.
            const file = diff && diffPathOf(diff, n.id);
            if (file && change && expanded !== n.id) void request('change.openDiff', { path: file });
            // A removed box, or one the map hasn't caught up with, only expands.
            if (n.id.startsWith('removed:') || n.id.startsWith('change:')) {
              setExpanded(n.id);
              return;
            }
            if (n.type === 'code' && (n as CodeFlowNode).data.node.kind === 'missing') return;
            // First click: the box shows its whole description and what it's connected to lights up.
            if (expanded !== n.id) {
              setExpanded(n.id);
              if (n.type !== 'featureGroup') {
                clicked.current = n.id;
                void request('selection.set', { nodeId: n.id });
              }
              return;
            }
            // Second click: zoom in on it.
            const zoom = zoomOf(n);
            if (!zoom || !view || encode(zoom.view) === encode(view)) return;
            setHistory((h) => [...h, view]);
            // Centre on the box in its new view (a group's view doesn't have a box for the group).
            if (n.type !== 'featureGroup') centreOn.current = n.id;
            setView(zoom.view);
          }}
          onNodeDoubleClick={(_, n) => {
            if (n.type === 'code' || n.type === 'table' || n.type === 'databaseBox') {
              void request('node.openInEditor', { nodeId: n.id }).catch(() => undefined);
            }
          }}
          onPaneClick={() => {
            setPlanStep(null);
            setFocused(null);
            setExpanded(null);
            void request('selection.set', { nodeId: null });
          }}
          nodesConnectable={false}
          edgesFocusable={false}
          onlyRenderVisibleElements
          minZoom={0.05}
          maxZoom={2}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={18} size={1} />
          <Controls showInteractive={false} />
          <MiniMap
            pannable
            zoomable
            nodeClassName={(n) =>
              marks?.has(n.id) && marks.get(n.id) !== 'impact'
                ? `mini change-${marks.get(n.id)}`
                : n.type === 'planned'
                ? 'mini'
                : n.type === 'featureGroup'
                ? 'mini kind-group'
                : n.type === 'databaseBox' || n.type === 'table'
                  ? 'mini kind-db'
                  : n.type === 'screenBox'
                  ? `mini kind-${(n as ScreenBoxFlowNode).data.screen.kind}`
                  : `mini kind-${(n as CodeFlowNode).data.node.kind}`
            }
          />
        </ReactFlow>
        {diff && (
          <ChangePanel
            diff={view?.kind === 'group' ? changesInGroup(diff, view.id) : diff}
            inGroup={view?.kind === 'group'}
            current={focused}
            spotlight={spotlight}
            onSpotlight={setSpotlight}
            onShow={showChanged}
            onDiff={(path) => void request('change.openDiff', { path })}
          />
        )}
        {walkthrough && (
          <WalkthroughPanel
            walkthrough={walkthrough}
            current={step}
            onSelect={showStep}
            onClose={() => {
              setWalkthrough(null);
              void request('walkthrough.close');
            }}
          />
        )}
        {legend && <Legend frontend={screens.length > 0} schema={databases.length > 0} />}
        {loading && !laid && <p className="muted map-message">Laying out the map…</p>}
      </div>
    </div>
  );
}

/** The same arrow with dots running along it (FlowEdge). */
function flowing(e: Edge, packet?: Packet | null): Edge {
  return packet
    ? // Above the other arrows, so the packet isn't hidden.
      { ...e, type: 'flow', zIndex: 2, data: { curve: e.type, packet } }
    : { ...e, type: 'flow', data: { curve: e.type } };
}

/** The data this arrow carries on a walkthrough step, or null when it isn't on the way there. */
function packetFor(e: MapEdge, step: WalkthroughStep): Packet | null {
  for (let i = 1; i < step.path.length; i++) {
    const [from, to] = [step.path[i - 1], step.path[i]];
    const forward = e.from === from && e.to === to;
    if (forward || (e.from === to && e.to === from)) {
      const line = step.example?.replace(/\s+/g, ' ').trim() ?? '';
      return { text: line.length > 28 ? `${line.slice(0, 27)}…` : line || null, reverse: !forward };
    }
  }
  return null;
}

function toFlowEdge(e: MapEdge, lit: Highlight | null, routeView: boolean): Edge {
  const emphasis = !lit ? '' : isLit(e, lit) ? 'lit' : 'dim';
  const classes = ['fm-edge', `kind-${e.kind}`, emphasis];
  if (e.isBackEdge) classes.push('back');
  if (e.fireAndForget) classes.push('later');
  if (e.source === 'llm_inferred' || e.match === 'unresolved') classes.push('inferred');
  if (e.match === 'none' || e.match === 'unresolved') classes.push('missing');
  const isCall = e.kind === 'http' && e.match !== undefined;
  if (isCall && !e.label) classes.push('on-open');
  // Schema view: a foreign key, or a relation joined in code with no foreign key (dashed).
  const isReference = e.kind === 'references';
  if (e.custom) classes.push('custom');
  if (e.access) classes.push(`access-${e.access}`);
  const chainStep = routeView && e.kind !== 'call';
  const label = e.isBackEdge
    ? 'loops back'
    : e.fireAndForget
      ? 'later'
      : isCall
        ? e.label ?? 'on open'
        : e.kind === 'navigates' || isReference
          ? e.label ?? undefined
          : e.access
            ? (e.access === 'read' ? 'reads' : 'writes')
            : chainStep
              ? String(e.seq)
              : undefined;
  return {
    id: e.id,
    source: e.from,
    target: e.to,
    type: e.isBackEdge || e.kind === 'navigates' || isReference ? 'default' : 'smoothstep',
    className: classes.join(' '),
    markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: 'var(--fm-edge)' },
    label,
    labelBgPadding: [4, 2],
    labelBgBorderRadius: 3,
    zIndex: emphasis === 'lit' ? 1 : 0,
  };
}

/** A Groups-view arrow into a database: "reads 4 · writes 2". */
function accessLabel(reads: number, writes: number, calls: number): string {
  const parts = [];
  if (reads) parts.push(`reads ${reads}`);
  if (writes) parts.push(`writes ${writes}`);
  const other = calls - reads - writes;
  if (other > 0) parts.push(`${other} other`);
  return parts.join(' · ') || `${calls} ${calls === 1 ? 'call' : 'calls'}`;
}

function useDescriptionsState(): DescriptionsState | null {
  const [state, setState] = useState<DescriptionsState | null>(null);
  useEffect(() => {
    void request('descriptions.getState').then(setState);
    return onEvent('descriptions.state', setState);
  }, []);
  return state;
}

/**
 * The Update button. Saving a file only updates the map's structure; this runs the AI on the boxes
 * that are new or changed since they were described, and nothing else.
 */
function UpdateButton({ state }: { state: DescriptionsState | null }) {
  if (!state) return null;
  const { outdated, running, detail } = state;
  return (
    <button
      className={outdated > 0 && !running ? '' : 'secondary'}
      disabled={running || outdated === 0}
      onClick={() => void request('descriptions.update')}
      title={
        running
          ? detail ?? 'Updating…'
          : outdated > 0
            ? `${outdated} ${outdated === 1 ? 'box is' : 'boxes are'} new or changed since ${outdated === 1 ? 'it was' : 'they were'} described. Describe ${outdated === 1 ? 'it' : 'them'} now (uses your API key).`
            : 'Every description is up to date.'
      }
    >
      {running ? 'Updating…' : outdated > 0 ? `Update (${outdated})` : 'Up to date'}
    </button>
  );
}

/** Search box: matching functions and routes; picking one selects it on the map. */
function Search() {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);

  useEffect(() => {
    if (!q.trim()) {
      setHits([]);
      return;
    }
    const timer = setTimeout(() => {
      request('search.query', { q }).then((h) => {
        setHits(h);
        setActive(0);
      });
    }, 150);
    return () => clearTimeout(timer);
  }, [q]);

  const pick = (hit: SearchHit | undefined) => {
    if (!hit) return;
    void request('selection.set', { nodeId: hit.id });
    setOpen(false);
    setQ('');
  };

  return (
    <div className="map-search">
      <input
        type="search"
        placeholder="Search functions and routes"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') setActive((i) => Math.min(i + 1, hits.length - 1));
          else if (e.key === 'ArrowUp') setActive((i) => Math.max(i - 1, 0));
          else if (e.key === 'Enter') pick(hits[active]);
          else if (e.key === 'Escape') setOpen(false);
        }}
        spellCheck={false}
      />
      {open && hits.length > 0 && (
        <ul className="map-search-results" role="listbox">
          {hits.map((hit, i) => (
            <li
              key={hit.id}
              role="option"
              aria-selected={i === active}
              className={i === active ? 'active' : ''}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(hit);
              }}
            >
              <span className="hit-name">{hit.name}</span>
              <span className="muted hit-meta">
                {KIND_LABEL[hit.kind]}
                {hit.filePath ? ` · ${hit.filePath}${hit.startLine ? `:${hit.startLine}` : ''}` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Legend({ frontend, schema }: { frontend: boolean; schema: boolean }) {
  const kinds = ['route', 'middleware', 'dependency', 'function', 'db', 'external'] as const;
  const frontendKinds = ['screen', 'component', 'app', 'missing'] as const;
  return (
    <div className="map-legend">
      <div className="legend-section">
        {kinds.map((k) => (
          <div key={k} className="legend-row">
            <span className={`legend-swatch kind-${k}`} />
            {KIND_LABEL[k]}
          </div>
        ))}
        {frontend &&
          frontendKinds.map((k) => (
            <div key={k} className="legend-row">
              <span className={`legend-swatch kind-${k}`} />
              {KIND_LABEL[k]}
            </div>
          ))}
      </div>
      {frontend && (
        <div className="legend-section">
          <div className="legend-row">
            <svg width="34" height="10"><line x1="0" y1="5" x2="34" y2="5" className="legend-line http" /></svg>
            Backend call, labelled with the action that makes it
          </div>
          <div className="legend-row">
            <svg width="34" height="10"><line x1="0" y1="5" x2="34" y2="5" className="legend-line renders" /></svg>
            Shows a component
          </div>
          <div className="legend-row">
            <svg width="34" height="10"><line x1="0" y1="5" x2="34" y2="5" className="legend-line navigates" /></svg>
            Opens another screen (Screen links)
          </div>
          <div className="legend-row">
            <svg width="34" height="10"><line x1="0" y1="5" x2="34" y2="5" className="legend-line missing" /></svg>
            Calls a path no route matches
          </div>
        </div>
      )}
      <div className="legend-section">
        <div className="legend-row">
          <svg width="34" height="10"><line x1="0" y1="5" x2="34" y2="5" className="legend-line" /></svg>
          Calls (found in the code)
        </div>
        <div className="legend-row">
          <svg width="34" height="10"><line x1="0" y1="5" x2="34" y2="5" className="legend-line inferred" /></svg>
          Inferred by the AI, checked against the code
        </div>
        <div className="legend-row">
          <svg width="34" height="10"><line x1="0" y1="5" x2="34" y2="5" className="legend-line later" /></svg>
          Runs later (not awaited)
        </div>
        <div className="legend-row">
          <svg width="34" height="10"><line x1="0" y1="5" x2="34" y2="5" className="legend-line back" /></svg>
          Loops back (cycle)
        </div>
      </div>
      {schema && (
        <div className="legend-section">
          <div className="legend-row">
            <svg width="34" height="10"><line x1="0" y1="5" x2="34" y2="5" className="legend-line" /></svg>
            “reads” / “writes”: what a call does to a table
          </div>
          <div className="legend-row">
            <svg width="34" height="10"><line x1="0" y1="5" x2="34" y2="5" className="legend-line references" /></svg>
            Foreign key (schema view), labelled with its column
          </div>
          <div className="legend-row">
            <svg width="34" height="10"><line x1="0" y1="5" x2="34" y2="5" className="legend-line custom" /></svg>
            Linked in code, no foreign key in the database
          </div>
          <div className="muted">
            🔑 primary key · ↗ foreign key · ? optional · tables and columns are read from the models in the code, not the live database
          </div>
        </div>
      )}
      <div className="legend-section muted">
        <div>
          <span className="fm-badge cycle">⟲</span> in a cycle · <span className="fm-badge unresolved">{'{?}'}</span> path not fully resolved ·{' '}
          <span className="fm-badge stale">stale</span> description out of date
        </div>
        <div>The coloured tag on a box is its feature group. In a group's view, faded boxes belong to other groups.</div>
        <div>Click a box to inspect it and light up what it connects to; click it again to zoom in. Double-click to open its code.</div>
      </div>
    </div>
  );
}
