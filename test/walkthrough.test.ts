import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MapTools } from '../src/host/agent/mapTools';
import { blockedInPlanMode } from '../src/host/agent/plan';
import { isReadOnlyTool } from '../src/host/agent/tools';
import { MapReader } from '../src/host/store/mapReader';
import { Store } from '../src/host/store/store';
import { Walkthroughs } from '../src/host/walkthrough';
import type { Walkthrough } from '../src/shared/protocol';
import { FIXTURES, scanInto } from './helpers';

/** map_show, on the Express fixture with the React web fixture as its frontend. */

let dir: string;
let store: Store;
let reader: MapReader;
let projectId: string;
let tools: MapTools;
let walkthroughs: Walkthroughs;
let revealed: number;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'codedra-walkthrough-'));
  const root = path.join(dir, 'repo');
  cpSync(path.join(FIXTURES, 'express-app'), path.join(root, 'server'), { recursive: true });
  cpSync(path.join(FIXTURES, 'react-web'), path.join(root, 'web'), { recursive: true });
  // A component inside a screen, making its own backend call.
  const src = path.join(root, 'web', 'src');
  mkdirSync(path.join(src, 'components'));
  writeFileSync(
    path.join(src, 'components', 'WhoAmI.tsx'),
    "import { me } from '../api';\n\nexport function WhoAmI() {\n  return <button onClick={() => void me()}>Who am I?</button>;\n}\n",
  );
  const page = path.join(src, 'pages', 'CheckoutPage.tsx');
  writeFileSync(
    page,
    `import { WhoAmI } from '../components/WhoAmI';\n${readFileSync(page, 'utf8').replace('<button type="submit">', '<WhoAmI />\n      <button type="submit">')}`,
  );
  store = new Store(path.join(dir, 'codedra.db'));
  projectId = store.getOrCreateProject(root, 'shop').id;
  await scanInto(store, projectId, root, ['express']);
  reader = new MapReader(store.sql);
});

afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  revealed = 0;
  walkthroughs = new Walkthroughs(reader, projectId, () => {}, () => revealed++);
  tools = new MapTools(store, projectId, () => null, (request) => walkthroughs.show(request));
});

const map = () => reader.graph(projectId, null, null, { view: 'combined' });
const nodeId = (name: string): string => {
  const n = map().nodes.find((x) => x.name === name || x.name.endsWith(`.${name}`));
  if (!n) throw new Error(`no box named ${name}`);
  return n.id;
};
const show = (...names: string[]) => tools.show('A path', names.map((n) => ({ node_id: nodeId(n), note: `${n} runs.` })));
const links = (w: Walkthrough) => w.steps.map((s) => s.link);

describe('map_show', () => {
  it('keeps each step\'s example data, and says which way it travelled', () => {
    const [a, b] = [nodeId('createOrder'), map().edges.find((e) => e.from === nodeId('createOrder'))!.to];
    tools.show('A path', [{ node_id: a, note: 'a' }, { node_id: b, note: 'b', example: ' { "id": 7 } ' }, { node_id: a, note: 'c' }]);
    const steps = walkthroughs.current()!.steps;
    expect(steps.map((s) => s.example)).toEqual([null, '{ "id": 7 }', null]);
    expect(steps.map((s) => s.path)).toEqual([[], [a, b], [b, a]]);
  });

  it('rejects unknown IDs by name, and shows nothing', () => {
    const r = tools.show('A path', [{ node_id: nodeId('createOrder'), note: 'a' }, { node_id: 'nope-1', note: 'b' }, { node_id: 'nope-2', note: 'c' }]);
    expect(r.isError).toBe(true);
    expect(r.content).toContain('nope-1, nope-2');
    expect(walkthroughs.current()).toBeNull();
    expect(revealed).toBe(0);
  });

  it('joins a step to any earlier one, so a flow can branch', () => {
    // createOrder calls both; save doesn't follow from charge.
    const r = show('createOrder', 'charge', 'save');
    expect(r.isError).toBeUndefined();
    expect(links(walkthroughs.current()!)).toEqual(['start', 'parser', 'parser']);
    expect(r.content).not.toContain('not confirmed');
    expect(revealed).toBe(1);
  });

  it('marks a step no arrow joins, and draws nothing for it', () => {
    const r = show('createOrder', 'sendEmail');
    expect(r.content).toMatch(/2\. sendEmail \[not confirmed by the parser/);
    const shown = walkthroughs.current()!;
    expect(links(shown)).toEqual(['start', 'unconfirmed']);
    expect(shown.boxIds).toEqual([nodeId('createOrder'), nodeId('sendEmail')]);
  });

  it('confirms a call from a screen straight to a route', () => {
    const boxes = new Map(map().nodes.map((n) => [n.id, n]));
    const call = map().edges.find((e) => e.kind === 'http' && boxes.get(e.from)!.kind === 'screen' && boxes.get(e.to)!.kind === 'route')!;
    tools.show('A path', [{ node_id: call.from, note: 'a' }, { node_id: call.to, note: 'b' }]);
    expect(links(walkthroughs.current()!)).toEqual(['start', 'parser']);
    expect(walkthroughs.current()!.withScreens).toBe(true);
  });

  it('confirms a screen-to-route call made inside a component, and lights the component', () => {
    const component = nodeId('Who am I');
    const call = map().edges.find((e) => e.kind === 'http' && e.from === component)!;
    const screen = map().edges.find((e) => e.kind === 'renders' && e.to === component)!.from;
    // Either way round.
    for (const [first, second] of [[screen, call.to], [call.to, screen]]) {
      tools.show('A path', [{ node_id: first, note: 'a' }, { node_id: second, note: 'b' }]);
      const shown = walkthroughs.current()!;
      expect(links(shown)).toEqual(['start', 'parser']);
      expect(shown.steps[1].via).toEqual(['Who am I']);
      expect(shown.boxIds).toContain(component);
    }
  });

  it('says when the joining arrow was inferred by the AI', () => {
    const edge = map().edges.find((e) => e.from === nodeId('createOrder') && e.to === nodeId('charge'))!;
    store.sql.run("UPDATE edges SET source = 'llm_inferred' WHERE id = ?", [edge.id]);
    expect(show('createOrder', 'charge').content).toContain('the AI inferred');
    store.sql.run("UPDATE edges SET source = 'parser' WHERE id = ?", [edge.id]);
  });

  it('keeps a step whose box a rescan removed', () => {
    show('createOrder', 'charge');
    walkthroughs.show({ title: 'A path', steps: [{ nodeId: nodeId('createOrder'), note: 'a' }, { nodeId: 'gone', note: 'b', name: 'oldHelper' }] });
    expect(walkthroughs.current()!.steps[1]).toMatchObject({ name: 'oldHelper', onMap: false });
  });

  it('is allowed in plan mode', () => {
    expect(blockedInPlanMode('map_show', {}, () => false)).toBe(false);
    expect(isReadOnlyTool('map_show')).toBe(true);
  });

  it('closes', () => {
    show('createOrder');
    walkthroughs.close();
    expect(walkthroughs.current()).toBeNull();
  });
});
