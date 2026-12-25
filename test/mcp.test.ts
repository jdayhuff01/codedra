import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MapTools } from '../src/host/agent/mapTools';
import { MCP_PATH, startMcpServer, type McpWorkspace, type RunningMcpServer } from '../src/host/mcp/server';
import { MapReader } from '../src/host/store/mapReader';
import { Store } from '../src/host/store/store';
import { Walkthroughs } from '../src/host/walkthrough';
import { FIXTURES, scanInto } from './helpers';

/** The MCP server over real HTTP, with the official client, on the Express fixture. */

const TOKEN = 'a'.repeat(64);
let dir: string;
let store: Store;
let reader: MapReader;
let projectId: string;
let server: RunningMcpServer;
let client: Client;
let walkthroughs: Walkthroughs;
let selection: string | null = null;
let hasMap = true;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'codedra-mcp-'));
  const root = path.join(FIXTURES, 'express-app');
  store = new Store(path.join(dir, 'codedra.db'));
  projectId = store.getOrCreateProject(root, 'express-app').id;
  await scanInto(store, projectId, root, ['express']);
  reader = new MapReader(store.sql);
  walkthroughs = new Walkthroughs(reader, projectId, () => {});
  const workspace = (): McpWorkspace => ({
    map: new MapTools(store, projectId, () => null, (r) => walkthroughs.show(r)),
    hasMap,
    selection,
  });
  server = await startMcpServer({ port: 0, token: TOKEN, version: '0.0.0', workspace });
  client = await connect(TOKEN);
});

afterAll(async () => {
  await client.close();
  await server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function connect(token: string): Promise<Client> {
  const c = new Client({ name: 'test', version: '1.0.0' });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}${MCP_PATH}`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  return c;
}

/** A raw POST, for headers a client wouldn't send. */
function post(headers: Record<string, string>, url = MCP_PATH): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.port, path: url, method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on('error', reject);
    req.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
  });
}

const id = (name: string): string => reader.graph(projectId, null).nodes.find((n) => n.name === name || n.name.endsWith(`.${name}`))!.id;

async function call(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const r = await client.callTool({ name, arguments: args });
  return { text: (r.content as { text: string }[])[0].text, isError: Boolean(r.isError) };
}

describe('the MCP server', () => {
  it('needs the token on every request', async () => {
    expect(await post({})).toBe(401);
    expect(await post({ authorization: 'Bearer wrong' })).toBe(401);
    expect(await post({ authorization: TOKEN })).toBe(401);
    await expect(connect('wrong')).rejects.toThrow();
  });

  it('refuses any request with an Origin, or for another host name, even with the token', async () => {
    const auth = { authorization: `Bearer ${TOKEN}` };
    expect(await post({ ...auth, origin: 'https://example.com' })).toBe(403);
    expect(await post({ ...auth, origin: `http://127.0.0.1:${server.port}` })).toBe(403);
    expect(await post({ ...auth, origin: 'null' })).toBe(403);
    expect(await post({ ...auth, host: `example.com:${server.port}` })).toBe(403);
    expect(await post(auth, '/elsewhere')).toBe(404);
  });

  it('offers only tools that read or display', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'map_changes', 'map_get_flow', 'map_get_node', 'map_get_selection', 'map_impact', 'map_search', 'map_show',
    ]);
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
    await expect(client.callTool({ name: 'map_add_link', arguments: {} })).rejects.toThrow();
  });

  it('answers each tool', async () => {
    expect((await call('map_search', { query: 'create order' })).text).toContain('createOrder');
    expect((await call('map_get_node', { id: id('createOrder') })).text).toContain('Calls:');
    expect((await call('map_get_flow', { route_id: id('POST /api/orders') })).text).toContain('createOrder');
    expect((await call('map_impact', { id: id('createOrder') })).text).toContain('Routes that reach it:');
    expect((await call('map_changes')).text).toContain('Nothing on the map differs');
    const shown = await call('map_show', { title: 'Orders', steps: [{ node_id: id('createOrder'), note: 'Creates it.' }] });
    expect(shown.isError).toBe(false);
    expect(walkthroughs.current()?.title).toBe('Orders');
    expect((await call('map_get_selection')).text).toBe('Nothing is selected on the map.');
    selection = id('charge');
    expect((await call('map_get_selection')).text).toContain('PaymentService.charge (method)');
  });

  it('turns bad input into an error, not a crash', async () => {
    expect((await call('map_show', { title: 'x', steps: [{ node_id: 'nope', note: 'n' }] })).isError).toBe(true);
    const bad = await client.callTool({ name: 'map_get_node', arguments: {} }).then((r) => Boolean(r.isError), () => true);
    expect(bad).toBe(true);
  });

  it('keeps secrets out of what it answers', async () => {
    const node = id('createOrder');
    const key = `sk-ant-api03-${'x'.repeat(40)}`;
    store.sql.run('UPDATE nodes SET description = ? WHERE id = ?', [`Uses ${key}.`, node]);
    expect((await call('map_get_node', { id: node })).text).not.toContain(key);
    store.sql.run('UPDATE nodes SET description = NULL WHERE id = ?', [node]);
  });

  it('says when there is no map yet', async () => {
    hasMap = false;
    const r = await call('map_search', { query: 'order' });
    hasMap = true;
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toContain('Scan Workspace');
  });

  it('reports only clients that have the token', async () => {
    let seen = 0;
    const other = await startMcpServer({ port: 0, token: TOKEN, version: '0.0.0', workspace: () => null, onClient: () => seen++ });
    const send = (token: string) => fetch(`http://127.0.0.1:${other.port}${MCP_PATH}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '{}' });
    await send('wrong');
    expect(seen).toBe(0);
    await send(TOKEN);
    expect(seen).toBe(1);
    await other.close();
  });

  it('reports a port that is taken, and frees its own when closed', async () => {
    const options = { token: TOKEN, version: '0.0.0', workspace: () => null };
    await expect(startMcpServer({ ...options, port: server.port })).rejects.toMatchObject({ code: 'EADDRINUSE' });
    const other = await startMcpServer({ ...options, port: 0 });
    await other.close();
    await (await startMcpServer({ ...options, port: other.port })).close();
  });
});
