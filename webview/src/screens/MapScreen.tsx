// Screen 5: the code map (spec §2). React Flow canvas laid out by ELK. Views: the Groups overview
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
import type { DescriptionsState, FeatureGroup, GroupsOverview, MapEdge, MapGraph, MapOverview, SearchHit } from '../../../src/shared/protocol';
import type { Nav } from '../App';
import { formatNumber } from '../format';
import { CodeNode, type CodeFlowNode } from '../map/CodeNode';
import { connected, isLit, layout, layoutBoxes, visibleGraph, type Highlight } from '../map/graph';
import { GROUP_HEIGHT, GROUP_WIDTH, GroupNode, type GroupFlowNode } from '../map/GroupNode';
import { KIND_LABEL, nodeSize } from '../map/kinds';
import { onEvent, request } from '../rpc';

// Not 'group': React Flow has a built-in node type with that name and its own styling.
const nodeTypes = { code: CodeNode, featureGroup: GroupNode };

type View = { kind: 'groups' } | { kind: 'all' } | { kind: 'group'; id: string } | { kind: 'route'; id: string };

const encode = (v: View) => (v.kind === 'group' || v.kind === 'route' ? `${v.kind}:${v.id}` : v.kind);
const decode = (s: string): View => {
  const [kind, id] = s.split(/:(.*)/);
  if (kind === 'group' || kind === 'route') return { kind, id };
  return kind === 'groups' ? { kind: 'groups' } : { kind: 'all' };
};

/** What's on the canvas: the code map for a view, or the Groups overview. */
type Laid =
  | { mode: 'code'; graph: MapGraph; nodes: CodeFlowNode[]; edges: MapEdge[]; hidden: number }
  | { mode: 'groups'; overview: GroupsOverview; nodes: GroupFlowNode[]; edges: Edge[] };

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
  const [view, setView] = useState<View | null>(initialRouteId ? { kind: 'route', id: initialRouteId } : null);
  const [showAll, setShowAll] = useState(false);
  const [laid, setLaid] = useState<Laid | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [legend, setLegend] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  /** Node to centre on once the current layout is on screen. */
  const centreOn = useRef<string | null>(null);
  /** The box last clicked on the map itself: selecting it doesn't move the view. */
  const clicked = useRef<string | null>(null);

  // Route list and groups; reloaded whenever the map changes.
  useEffect(() => {
    Promise.all([request('map.getOverview'), request('map.getGroups')]).then(
      ([o, g]) => {
        setOverview(o);
        setGroups(g.groups);
        // First open: start on the Groups view once groups exist.
        setView((v) => v ?? (g.groups.length > 0 ? { kind: 'groups' } : { kind: 'all' }));
      },
      (err: Error) => setError(err.message),
    );
  }, [reloadKey]);

  useEffect(() => {
    const offs = [
      onEvent('scan.completed', () => setReloadKey((k) => k + 1)),
      onEvent('map.updated', () => setReloadKey((k) => k + 1)),
      onEvent('map.focusRoute', ({ routeId }) => setView({ kind: 'route', id: routeId })),
      onEvent('selection.changed', ({ nodeId }) => {
        setSelected(nodeId);
        // Selected somewhere else (search, Inspector, routes list, editor): bring it into view.
        centreOn.current = nodeId && nodeId !== clicked.current ? nodeId : null;
        clicked.current = null;
      }),
    ];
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
        const boxes = g.groups.map((group) => ({ id: group.id, width: GROUP_WIDTH, height: GROUP_HEIGHT }));
        const links = g.links.map((l) => ({ id: `${l.from}>${l.to}`, from: l.from, to: l.to }));
        const positions = await layoutBoxes(boxes, links, { between: 120, within: 40 });
        next = {
          mode: 'groups',
          overview: g,
          nodes: g.groups.map((group) => ({
            id: group.id,
            type: 'featureGroup',
            position: { x: positions.get(group.id)?.x ?? 0, y: positions.get(group.id)?.y ?? 0 },
            width: GROUP_WIDTH,
            height: GROUP_HEIGHT,
            data: { group },
          })),
          edges: g.links.map((l) => ({
            id: `${l.from}>${l.to}`,
            source: l.from,
            target: l.to,
            type: 'default',
            className: 'fm-edge kind-call group-link',
            label: `${l.calls} ${l.calls === 1 ? 'call' : 'calls'}`,
            labelBgPadding: [4, 2] as [number, number],
            labelBgBorderRadius: 3,
            markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: 'var(--fm-edge)' },
            style: { strokeWidth: Math.min(1 + Math.log2(l.calls + 1), 5) },
          })),
        };
      } else {
        const graph = await request('map.getGraph', {
          routeId: view.kind === 'route' ? view.id : null,
          groupId: view.kind === 'group' ? view.id : null,
        });
        const visible = visibleGraph(graph, showAll);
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
      setLaid(next);
      setLoading(false);
      requestAnimationFrame(() => {
        const target = centreOn.current;
        if (target && next.nodes.some((n) => n.id === target)) focusNode(target);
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
  }, [view, showAll, reloadKey]);

  // When the selection is something not on screen, switch to a view that has it, then centre on it.
  useEffect(() => {
    if (!laid || !selected || centreOn.current !== selected) return;
    if (laid.nodes.some((n) => n.id === selected)) {
      focusNode(selected);
      return;
    }
    if (laid.mode === 'groups') {
      // Open the selected box's group.
      void request('node.get', { nodeId: selected }).then((d) => {
        setView(d?.node.groupId ? { kind: 'group', id: d.node.groupId } : { kind: 'all' });
      });
      return;
    }
    const inGraph = laid.graph.nodes.some((n) => n.id === selected);
    if (inGraph && !showAll) setShowAll(true);
    else if (!inGraph && view?.kind !== 'all') setView({ kind: 'all' });
    else if (!inGraph && !showAll) setShowAll(true);
  }, [selected, laid, view, showAll, focusNode]);

  // Emphasis: the selection and everything connected to it stand out; the rest fades.
  const codeEdges = laid?.mode === 'code' ? laid.edges : null;
  const lit = useMemo(() => (codeEdges && selected ? connected(selected, codeEdges) : null), [codeEdges, selected]);
  const nodes = useMemo<Node[]>(() => {
    if (!laid) return [];
    if (laid.mode === 'groups') return laid.nodes;
    return laid.nodes.map((n) => ({
      ...n,
      data: { ...n.data, emphasis: !lit ? 'none' : n.id === selected ? 'selected' : lit.nodes.has(n.id) ? 'lit' : 'dim' },
    }));
  }, [laid, lit, selected]);
  const edges = useMemo<Edge[]>(() => {
    if (!laid) return [];
    if (laid.mode === 'groups') return laid.edges;
    return laid.edges.map((e) => toFlowEdge(e, lit, view?.kind === 'route'));
  }, [laid, lit, view]);

  const routes = overview?.routes ?? [];
  const totals = overview?.totals;

  if (overview && totals && totals.routes + totals.functions + totals.middleware + totals.dependencies === 0) {
    return (
      <section className="app screen">
        <h1>No map yet</h1>
        <p className="muted">Scan this workspace to build its code map.</p>
        <button onClick={() => nav.go('preflight')}>Scan workspace</button>
      </section>
    );
  }

  const groupName = (id: string | null) => groups.find((g) => g.id === id)?.name;

  return (
    <div className="map-screen">
      <div className="map-toolbar">
        {view && view.kind !== 'groups' && groups.length > 0 && (
          <button className="secondary" onClick={() => setView({ kind: 'groups' })} title="Back to the Groups view">
            ← Groups
          </button>
        )}
        <select value={view ? encode(view) : ''} onChange={(e) => setView(decode(e.target.value))} title="What to show on the map">
          {groups.length > 0 && <option value="groups">Groups overview ({groups.length})</option>}
          <option value="all">Everything{routes.length ? ` (${routes.length} routes)` : ''}</option>
          {groups.length > 0 && (
            <optgroup label="Groups">
              {groups.map((g) => (
                <option key={g.id} value={`group:${g.id}`}>
                  {g.name} · {g.routeCount} routes, {g.nodeCount} functions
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
        {view?.kind === 'all' && laid?.mode === 'code' && (laid.hidden > 0 || showAll) && (
          <label className="map-check" title="Functions that no route reaches, such as migrations, scripts or validators the framework calls">
            <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
            Show unreached ({formatNumber(showAll ? laid.graph.nodes.length - visibleGraph(laid.graph, false).nodes.length : laid.hidden)})
          </label>
        )}
        <span className="map-spacer" />
        {laid && (
          <span className="muted map-count">
            {loading
              ? 'Laying out…'
              : laid.mode === 'groups'
                ? `${formatNumber(laid.nodes.length)} groups · click one to open it`
                : `${formatNumber(laid.nodes.length)} boxes · ${formatNumber(laid.edges.length)} arrows`}
          </span>
        )}
        <button className="secondary" onClick={() => void flow.fitView({ padding: 0.12, duration: 250 })} title="Fit the whole map in view">
          Fit
        </button>
        <button className={`secondary ${legend ? 'pressed' : ''}`} onClick={() => setLegend((v) => !v)}>
          Legend
        </button>
        <UpdateButton />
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

      {error && <p className="error map-message">{error}</p>}

      <div className="map-canvas">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodeClick={(_, n) => {
            if (n.type === 'featureGroup') {
              setView({ kind: 'group', id: n.id });
              return;
            }
            clicked.current = n.id;
            void request('selection.set', { nodeId: n.id });
          }}
          onNodeDoubleClick={(_, n) => {
            if (n.type === 'code') void request('node.openInEditor', { nodeId: n.id }).catch(() => undefined);
          }}
          onPaneClick={() => void request('selection.set', { nodeId: null })}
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
            nodeClassName={(n) => (n.type === 'featureGroup' ? 'mini kind-group' : `mini kind-${(n as CodeFlowNode).data.node.kind}`)}
          />
        </ReactFlow>
        {legend && <Legend />}
        {loading && !laid && <p className="muted map-message">Laying out the map…</p>}
      </div>
    </div>
  );
}

function toFlowEdge(e: MapEdge, lit: Highlight | null, routeView: boolean): Edge {
  const emphasis = !lit ? '' : isLit(e, lit) ? 'lit' : 'dim';
  const classes = ['fm-edge', `kind-${e.kind}`, emphasis];
  if (e.isBackEdge) classes.push('back');
  if (e.fireAndForget) classes.push('later');
  if (e.source === 'llm_inferred') classes.push('inferred');
  const chainStep = routeView && e.kind !== 'call';
  return {
    id: e.id,
    source: e.from,
    target: e.to,
    type: e.isBackEdge ? 'default' : 'smoothstep',
    className: classes.join(' '),
    markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: 'var(--fm-edge)' },
    label: e.isBackEdge ? 'loops back' : e.fireAndForget ? 'later' : chainStep ? String(e.seq) : undefined,
    labelBgPadding: [4, 2],
    labelBgBorderRadius: 3,
    zIndex: emphasis === 'lit' ? 1 : 0,
  };
}

/**
 * The Update button. Saving a file only updates the map's structure; this runs the AI on the boxes
 * that are new or changed since they were described, and nothing else.
 */
function UpdateButton() {
  const [state, setState] = useState<DescriptionsState | null>(null);
  useEffect(() => {
    request('descriptions.getState').then(setState);
    return onEvent('descriptions.state', setState);
  }, []);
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

function Legend() {
  const kinds = ['route', 'middleware', 'dependency', 'function', 'db', 'external'] as const;
  return (
    <div className="map-legend">
      <div className="legend-section">
        {kinds.map((k) => (
          <div key={k} className="legend-row">
            <span className={`legend-swatch kind-${k}`} />
            {KIND_LABEL[k]}
          </div>
        ))}
      </div>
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
      <div className="legend-section muted">
        <div>
          <span className="fm-badge cycle">⟲</span> in a cycle · <span className="fm-badge unresolved">{'{?}'}</span> path not fully resolved ·{' '}
          <span className="fm-badge stale">stale</span> description out of date
        </div>
        <div>The coloured tag on a box is its feature group. In a group's view, faded boxes belong to other groups.</div>
        <div>Click a box to inspect it. Double-click to open its code.</div>
      </div>
    </div>
  );
}
