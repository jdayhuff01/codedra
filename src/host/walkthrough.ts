// Walkthroughs (map_show): a path through the map that explains how something works. Each step is checked
// against the arrows the map draws, so it never claims a link the map doesn't have. No LLM call.
import type { EventMap, MapEdge, Walkthrough, WalkthroughStep } from '../shared/protocol';
import type { MapReader } from './store/mapReader';

export interface WalkthroughRequest {
  title: string;
  /** `name` is kept from when it was shown, for a box a rescan has since removed. */
  steps: { nodeId: string; note: string; example?: string; name?: string }[];
}

const SCREEN_KINDS = new Set(['screen', 'component', 'app']);
const isInferred = (e: MapEdge): boolean => e.source === 'llm_inferred' || e.match === 'unresolved';

/** The request checked against the map as it is now. */
export function resolveWalkthrough(reader: MapReader, projectId: string, request: WalkthroughRequest, id = 0): Walkthrough {
  const graph = reader.graph(projectId, null, null, { view: 'combined' });
  // The "No matching route" marker isn't a box anyone can be walked to.
  const boxes = new Map(graph.nodes.filter((n) => n.kind !== 'missing').map((n) => [n.id, n]));
  const lit = new Set<string>();
  const earlier: string[] = [];

  const steps: WalkthroughStep[] = request.steps.map((step, i) => {
    const box = boxes.get(step.nodeId);
    const base = {
      nodeId: step.nodeId, note: step.note, example: step.example || null, name: box?.name ?? step.name ?? step.nodeId,
      onMap: Boolean(box), via: [] as string[], path: [] as string[],
    };
    if (!box) return { ...base, link: i === 0 ? 'start' : 'unconfirmed' };
    const link = i === 0 ? { link: 'start' as const, via: [], path: [] } : join(graph.edges, step.nodeId, earlier);
    lit.add(step.nodeId);
    earlier.push(step.nodeId);
    for (const v of link.via) lit.add(v);
    return { ...base, link: link.link, via: link.via.map((v) => boxes.get(v)?.name ?? v), path: link.path };
  });

  return {
    id,
    title: request.title,
    steps,
    boxIds: [...lit],
    withScreens: [...lit].some((n) => SCREEN_KINDS.has(boxes.get(n)!.kind)),
  };
}

/**
 * How `id` joins the earlier steps: an arrow either way, or a call a screen makes from inside a component
 * it shows (the map draws that as screen → component → route). The latest step that joins it wins, so the
 * data is shown coming from the step just before wherever it can.
 */
function join(edges: MapEdge[], id: string, earlier: string[]): { link: 'parser' | 'inferred' | 'unconfirmed'; via: string[]; path: string[] } {
  const latest = [...new Set([...earlier].reverse())].filter((other) => other !== id);
  for (const other of latest) {
    const direct = edges.filter((e) => (e.from === id && e.to === other) || (e.to === id && e.from === other));
    if (direct.length) return { link: direct.every(isInferred) ? 'inferred' : 'parser', via: [], path: [other, id] };
  }
  // A box that appears again is already joined.
  if (earlier.includes(id)) return { link: 'parser', via: [], path: [] };

  for (const other of latest) {
    for (const [screen, target] of [[other, id], [id, other]]) {
      // Components under `screen`, nearest first, with the way down to each.
      const paths = new Map<string, string[]>([[screen, []]]);
      for (const [at, path] of paths) {
        const call = at !== screen && edges.find((e) => e.kind === 'http' && e.from === at && e.to === target);
        if (call) {
          const down = [screen, ...path, target];
          return { link: isInferred(call) ? 'inferred' : 'parser', via: path, path: screen === other ? down : down.reverse() };
        }
        for (const e of edges) if (e.kind === 'renders' && e.from === at && !paths.has(e.to)) paths.set(e.to, [...path, e.to]);
      }
    }
  }
  return { link: 'unconfirmed', via: [], path: [] };
}

/** The walkthrough on the map, if one is open. */
export class Walkthroughs {
  private shown: { id: number; request: WalkthroughRequest } | null = null;
  private count = 0;

  constructor(
    private readonly reader: MapReader,
    private readonly projectId: string,
    private readonly emit: <T extends keyof EventMap>(type: T, payload: EventMap[T]) => void,
    /** Opens the map, or brings it to the front. */
    private readonly reveal: () => void = () => {},
  ) {}

  show(request: WalkthroughRequest): void {
    this.shown = { id: ++this.count, request };
    // A map that is still loading asks for it when it's ready.
    this.reveal();
    this.emit('walkthrough.overlay', this.current());
  }

  close(): void {
    this.shown = null;
    this.emit('walkthrough.overlay', null);
  }

  current(): Walkthrough | null {
    return this.shown ? resolveWalkthrough(this.reader, this.projectId, this.shown.request, this.shown.id) : null;
  }
}
