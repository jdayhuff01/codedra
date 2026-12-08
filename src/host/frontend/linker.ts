// FrontendLinker (spec §4e steps 3-8): sorts frontend code into screens, components, App-wide and
// plumbing, folds handlers into their screen or component, links HTTP calls to backend routes, and
// works out what triggers each call. Runs on the parser graph before IDs are assigned.
import { createHash } from 'node:crypto';
import {
  FRONTEND_KINDS,
  fileNodeKey,
  type GraphEdge,
  type ParserGraph,
  type Trigger,
} from '../graph/model';
import { MODULE_KEY, type CallSite, type Expr, type FunctionInfo, type JsxRecord, type ParsedFile } from '../parser/types';
import { ENTRY_METHODS, MESSAGE_METHOD, type MessageSend } from '../messages/entryPoints';
import type { ProjectIndex } from '../resolve/project';
import { appKey, appOf, SUPPORTED_NAVIGATION, type FrontendApp } from './apps';
import {
  HTTP_METHODS,
  matchRoute,
  methodAt,
  methodFromObject,
  normalisePath,
  urlPieces,
  urlShape,
  type MethodSpec,
  type RouteRef,
} from './http';

/** One backend call a screen, component or App-wide can make, with what triggers it (spec §4e step 7). */
export interface FrontendCall {
  /** The screen, component or App-wide box (symbol key). */
  from: string;
  /** Route symbol key, when matched. */
  route: string | null;
  /** `db:`/`ext:` symbol key, for calls to outside services (Firebase, Supabase, …). */
  external: string | null;
  method: string | null;
  pathWritten: string | null;
  pattern: string | null;
  trigger: Trigger;
  /** Helper symbol keys the call passes through, outermost first (`albumsApi.get`, `req`). */
  via: string[];
  /** Where the trigger calls in, in the box's file. */
  callLine: number | null;
  /** Where the URL is written. */
  evidenceFile: string | null;
  evidenceLine: number | null;
  match: 'exact' | 'none' | 'unresolved' | 'external';
  /** The node that holds the URL (after folding), for matching a gap-fill answer later. */
  helper: string | null;
}

/** A message from the extension that a screen or component listens for (`onEvent('scan.progress', …)`). */
export interface FrontendListen {
  /** The screen, component or App-wide box. */
  from: string;
  name: string;
  file: string;
  line: number;
}

export interface FrontendMap {
  apps: FrontendApp[];
  calls: FrontendCall[];
  listens: FrontendListen[];
  /** Navigation calls whose target couldn't be worked out (dropped, spec §4e step 8). */
  droppedNavigations: number;
}

/** Packages that make a file backend code even inside a frontend app's folder. */
const BACKEND_PACKAGES = new Set(['express', 'fastify', 'koa', '@nestjs/core', '@nestjs/common', 'hono']);
/**
 * Modules only a server, script or editor extension can use, never a browser or phone: a file that
 * imports one isn't frontend code, even when the package.json beside it lists React (a VS Code
 * extension with a React panel, or Express and React in one package).
 */
const NODE_ONLY = new Set([
  'vscode', 'fs', 'fs/promises', 'path', 'os', 'child_process', 'crypto', 'http', 'https', 'http2', 'net', 'tls',
  'dgram', 'dns', 'cluster', 'worker_threads', 'stream', 'zlib', 'readline', 'module', 'v8', 'vm', 'perf_hooks',
  'process', 'tty', 'inspector', 'async_hooks',
]);
const isServerImport = (source: string) => source.startsWith('node:') || NODE_ONLY.has(source) || BACKEND_PACKAGES.has(source);

/**
 * Which JavaScript files are frontend code (spec §4e step 2). A file in a frontend app's folder is
 * frontend unless it is server-side: it holds route handlers, imports a Node or server-only module, or
 * is only imported by such files. Files the app's components import are frontend whatever else
 * imports them. Files nothing imports stay frontend, so unused frontend code is still found.
 */
export function frontendFiles(index: ProjectIndex, apps: readonly FrontendApp[], backendFiles: ReadonlySet<string>): ParsedFile[] {
  const candidates = new Map<string, ParsedFile>();
  for (const file of index.files.values()) {
    if (file.language !== 'python' && appOf(apps, file.path)) candidates.set(file.path, file);
  }
  const importsOf = (file: ParsedFile): string[] => {
    const out: string[] = [];
    const sources = [...file.imports.map((i) => i.source), ...file.exportStar];
    for (const e of Object.values(file.exports)) if ('from' in e) sources.push(e.from);
    for (const source of new Set(sources)) {
      const target = index.modules.resolveJs(file.path, source);
      if (target.k === 'file' && candidates.has(target.path)) out.push(target.path);
    }
    return out;
  };
  const serverOwn = (file: ParsedFile) => backendFiles.has(file.path) || file.imports.some((i) => isServerImport(i.source));
  const closure = (seeds: Iterable<string>, skip: ReadonlySet<string>): Set<string> => {
    const seen = new Set<string>();
    const queue = [...seeds].filter((p) => !skip.has(p));
    while (queue.length) {
      const p = queue.pop()!;
      if (seen.has(p)) continue;
      seen.add(p);
      for (const next of importsOf(candidates.get(p)!)) if (!seen.has(next) && !skip.has(next)) queue.push(next);
    }
    return seen;
  };
  const server = new Set([...candidates.values()].filter(serverOwn).map((f) => f.path));
  // What the components use, then what server code uses (unless the components use it too).
  const withUi = [...candidates.values()].filter((f) => !server.has(f.path) && (f.jsx?.length || f.functions.some((fn) => fn.returnsJsx)));
  const ui = closure(withUi.map((f) => f.path), server);
  const serverSide = closure(server, ui);
  return [...candidates.values()].filter((f) => !serverSide.has(f.path));
}
const HANDLER_PROP = /^on[A-Z]/;
const NAVIGATE_METHODS = new Set(['navigate', 'push', 'replace']);
const NAVIGATOR_OBJECT = /navigation|navigator|router|nav$/i;
const LINK_ELEMENTS = new Set(['Link', 'NavLink']);
const OPEN: Trigger = { kind: 'open', key: 'open', label: 'On open' };
const GENERIC_HTTP = new Set(['ext:http', 'ext:axios']);

interface Site {
  owner: string; // node key (file#fnKey)
  file: string;
  line: number;
  offset: number;
  text: string;
  method: string;
  shape: ReturnType<typeof urlShape>;
  wrappers: string[]; // wrapper node keys the call goes through
}

interface Wrapper {
  urlParam: number;
  method: MethodSpec;
  /** This wrapper and the wrappers inside it, outermost first. */
  chain: string[];
}

interface Registration {
  name: string;
  comp: string;
  /** The navigator (component) or router it's registered in. */
  owner: string;
  order: number;
}

/**
 * Messages from the extension that screens listen for. The panel's message file is the one that listens
 * on the window (`window.addEventListener('message', …)`); a function there that boxes call with a
 * fixed name and a callback (`onEvent('scan.progress', cb)`) is a listen helper. Sending helpers are
 * left out, so `request('x')` is never taken for a listener.
 */
function findListens(
  index: ProjectIndex,
  files: ReadonlyMap<string, { file: ParsedFile }>,
  boxOf: (owner: string) => string | null,
  sendHelpers: ReadonlySet<string>,
): FrontendListen[] {
  const listenFiles = new Set<string>();
  for (const { file } of files.values()) {
    const listensOnWindow = file.calls.some(
      (c) => c.callee.k === 'mem' && c.callee.prop === 'addEventListener' && c.callee.obj.k === 'id' && c.callee.obj.name === 'window' &&
        c.args[0]?.k === 'str' && c.args[0].value === 'message',
    );
    if (listensOnWindow) listenFiles.add(file.path);
  }
  if (!listenFiles.size) return [];
  const out: FrontendListen[] = [];
  const seen = new Set<string>();
  for (const { file } of files.values()) {
    for (const call of file.calls) {
      const name = call.args[0]?.k === 'str' ? call.args[0].value : null;
      const callback = call.args[1];
      if (!name || !callback || (callback.k !== 'fn' && callback.k !== 'id')) continue;
      const fn = call.owner === MODULE_KEY ? null : index.fn(file.path, call.owner) ?? null;
      const v = index.valueOf(file.path, call.callee, fn);
      if (v.k !== 'fn' || !listenFiles.has(v.file) || sendHelpers.has(fileNodeKey(v.file, v.key))) continue;
      const box = boxOf(fileNodeKey(file.path, call.owner));
      if (!box) continue;
      const k = `${box}|${name}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ from: box, name, file: file.path, line: call.line });
    }
  }
  return out;
}

/** Files holding route handlers, middleware or dependencies: backend code wherever it sits. */
export function backendFilesOf(graph: ParserGraph): Set<string> {
  const out = new Set<string>();
  for (const e of graph.edges) {
    if (e.kind === 'handler' || e.kind === 'middleware' || e.kind === 'dependency') {
      const file = graph.nodes.get(e.to)?.filePath;
      if (file) out.add(file);
    }
  }
  return out;
}

/** Messages the frontend sends to its extension, and the handler route for each name (Message Entry Points plan). */
export interface FrontendMessages {
  sends: readonly MessageSend[];
  routes: ReadonlyMap<string, string>;
}

export function linkFrontend(graph: ParserGraph, index: ProjectIndex, apps: readonly FrontendApp[], messages?: FrontendMessages): FrontendMap {
  const result: FrontendMap = { apps: [...apps], calls: [], listens: [], droppedNavigations: 0 };
  if (!apps.length) return result;

  // ---- which files are frontend ----
  const files = new Map<string, { file: ParsedFile; app: FrontendApp }>();
  for (const file of frontendFiles(index, apps, backendFilesOf(graph))) files.set(file.path, { file, app: appOf(apps, file.path)! });
  if (!files.size) return result;

  const topOf = (file: string, fnKey: string): string => {
    let fn = index.fn(file, fnKey);
    while (fn?.parentKey) {
      const parent = index.fn(file, fn.parentKey);
      if (!parent) break;
      fn = parent;
    }
    return fileNodeKey(file, fn?.key ?? fnKey);
  };

  // ---- components (step 4) ----
  const components = new Map<string, { file: string; fn: FunctionInfo; app: FrontendApp }>();
  for (const { file, app } of files.values()) {
    for (const fn of file.functions) {
      if (!fn.returnsJsx || fn.parentKey || fn.anonymous || fn.kind !== 'function') continue;
      const name = fn.key === 'default' ? baseName(file.path) : fn.key;
      if (!/^[A-Z]/.test(name)) continue;
      components.set(fileNodeKey(file.path, fn.key), { file: file.path, fn, app });
    }
  }
  const resolveComponent = (file: string, expr: Expr, owner: FunctionInfo | null): string | null => {
    const v = index.valueOf(file, expr, owner);
    if (v.k !== 'fn') return null;
    const key = fileNodeKey(v.file, v.key);
    return components.has(key) ? key : null;
  };

  // ---- renders, registrations, roots (steps 3-4) ----
  const renders = new Map<string, Map<string, { line: number; offset: number }>>(); // from top key → comp → where
  const navigators = new Set<string>();
  const registrations: Registration[] = [];
  const routerPaths: { path: string; comp: string }[] = [];
  const roots = new Set<string>();
  let order = 0;
  for (const { file } of files.values()) {
    const list = file.jsx ?? [];
    list.forEach((el, i) => {
      const ownerFn = el.owner === MODULE_KEY ? null : index.fn(file.path, el.owner) ?? null;
      const ownerTop = el.owner === MODULE_KEY ? null : topOf(file.path, el.owner);
      // A tab bar or stack (React Navigation), or a component that is only a set of routes (React Router).
      if ((el.name.endsWith('.Navigator') || el.name === 'Routes') && ownerTop) navigators.add(ownerTop);
      const target = el.name === 'Route' ? null : resolveComponent(file.path, nameExpr(el.name), ownerFn);
      if (target) {
        if (ownerTop && ownerTop !== target) {
          const m = renders.get(ownerTop) ?? new Map();
          if (!m.has(target)) m.set(target, { line: el.line, offset: el.offset });
          renders.set(ownerTop, m);
        } else if (!ownerTop) roots.add(target); // top-level JSX: root.render(<App />)
      }
      // React Navigation: <Stack.Screen name="X" component={C} />
      if (/\.Screen$/.test(el.name) && ownerTop) {
        const name = strProp(el, 'name');
        const compExpr = el.props.find((p) => p.name === 'component')?.value;
        const comp = compExpr ? resolveComponent(file.path, compExpr, ownerFn) : null;
        if (name && comp) registrations.push({ name, comp, owner: ownerTop, order: order++ });
      }
      // React Router: <Route path element={<C />} /> or { path, element, Component }
      if (el.name === 'Route') {
        const elementProp = el.props.find((p) => p.name === 'element' || p.name === 'component');
        let comp: string | null = null;
        if (elementProp?.value.k === 'jsx') comp = resolveComponent(file.path, nameExpr(elementProp.value.name), ownerFn);
        else if (elementProp) comp = resolveComponent(file.path, elementProp.value, ownerFn);
        if (comp) {
          const path = routePath(list, i);
          routerPaths.push({ path, comp });
          registrations.push({ name: path, comp, owner: ownerTop ?? `router:${file.path}`, order: order++ });
        }
      }
    });
    for (const call of file.calls) {
      // registerRootComponent(App), AppRegistry.registerComponent('x', () => App)
      const callee = exprText(call.callee);
      if (/(^|\.)registerRootComponent$/.test(callee) && call.args[0]) {
        const c = resolveComponent(file.path, call.args[0], null);
        if (c) roots.add(c);
      }
      if (/(^|\.)registerComponent$/.test(callee)) {
        const m = /=>\s*\(?\s*([A-Za-z_$][\w$]*)/.exec(call.text);
        const c = m ? resolveComponent(file.path, { k: 'id', name: m[1] }, null) : null;
        if (c) roots.add(c);
      }
    }
  }
  // App.tsx at an app's root, if nothing registers a root.
  if (!roots.size) {
    for (const [key, c] of components) {
      const rel = c.app.folder ? c.file.slice(c.app.folder.length + 1) : c.file;
      if (/^(src\/)?App\.[jt]sx?$/.test(rel) && (c.fn.key === 'App' || c.fn.key === 'default')) roots.add(key);
    }
  }

  // ---- classify (step 3-4) ----
  const screens = new Map<string, { names: string[]; source: 'navigation' | 'suggested' }>();
  for (const r of registrations) {
    if (navigators.has(r.comp)) continue;
    const s = screens.get(r.comp) ?? { names: [], source: 'navigation' as const };
    if (!s.names.includes(r.name)) s.names.push(r.name);
    screens.set(r.comp, s);
  }
  // Apps whose navigation Codedra can't read: suggest screens by name and folder.
  for (const app of apps) {
    const appHasScreens = [...screens.keys()].some((k) => components.get(k)?.app === app);
    if (appHasScreens && app.navigation && SUPPORTED_NAVIGATION.includes(app.navigation)) continue;
    if (appHasScreens) continue;
    for (const [key, c] of components) {
      if (c.app !== app || navigators.has(key)) continue;
      const name = c.fn.key === 'default' ? baseName(c.file) : c.fn.key;
      if (/(Screen|Page)$/.test(name) || /(^|\/)(screens|pages)\//.test(c.file) && name === baseName(c.file)) {
        screens.set(key, { names: [], source: 'suggested' });
      }
    }
  }
  const rendersOf = (key: string) => [...(renders.get(key)?.keys() ?? [])];
  // A root that shows no screen is a page of its own: a separate panel or window (the Inspector
  // sidebar beside a VS Code extension's main panel). A root that leads to the screens stays App-wide.
  if (roots.size > 1) {
    // Leading to the screens: rendering one, holding a navigator, or registering routes (a router
    // built from route objects in the component's file counts too).
    const regOwners = new Set(registrations.map((r) => r.owner));
    const leads = (c: string) =>
      screens.has(c) || navigators.has(c) || regOwners.has(c) || regOwners.has(`router:${components.get(c)?.file ?? ''}`);
    for (const root of roots) {
      if (leads(root)) continue;
      const seen = new Set<string>([root]);
      const queue = [root];
      let showsScreen = false;
      while (queue.length && !showsScreen) {
        for (const c of rendersOf(queue.shift()!)) {
          if (leads(c)) showsScreen = true;
          if (!seen.has(c)) {
            seen.add(c);
            queue.push(c);
          }
        }
      }
      if (!showsScreen) screens.set(root, { names: [], source: 'navigation' });
    }
  }
  // Components under the screens.
  const screenTree = new Set<string>();
  const stack = [...screens.keys()];
  while (stack.length) {
    const k = stack.pop()!;
    for (const c of rendersOf(k)) {
      if (screens.has(c) || screenTree.has(c)) continue;
      screenTree.add(c);
      stack.push(c);
    }
  }
  // App-wide: from the roots down to the navigation, plus every navigator.
  const appWide = new Set<string>();
  const appStack = [...roots, ...navigators];
  while (appStack.length) {
    const k = appStack.pop()!;
    if (appWide.has(k) || screens.has(k) || screenTree.has(k) && !navigators.has(k) && !roots.has(k)) continue;
    appWide.add(k);
    for (const c of rendersOf(k)) appStack.push(c);
  }
  // A context provider is App-wide even if no root renders it (e.g. no root found).
  for (const [key, c] of components) {
    if (!screens.has(key) && !screenTree.has(key) && (c.file.includes('context') || /Provider$/.test(c.fn.key))) {
      if ((files.get(c.file)?.file.jsx ?? []).some((el) => el.name.endsWith('.Provider'))) appWide.add(key);
    }
  }

  const appKeyOf = (compKey: string): string => appKey(components.get(compKey)!.app);
  /** The box a component's code belongs to. */
  const boxOfComponent = (compKey: string): string => (appWide.has(compKey) ? appKeyOf(compKey) : compKey);

  // ---- folding (step 4): every function inside a component belongs to its box ----
  const boxOf = new Map<string, string>(); // node key → box key
  const members = new Map<string, Set<string>>(); // box → node keys
  for (const { file } of files.values()) {
    for (const fn of file.functions) {
      const key = fileNodeKey(file.path, fn.key);
      const top = fn.key === MODULE_KEY ? key : topOf(file.path, fn.key);
      if (!components.has(top)) continue;
      const box = boxOfComponent(top);
      boxOf.set(key, box);
      const set = members.get(box) ?? new Set();
      set.add(key);
      members.set(box, set);
    }
  }
  const isFrontendNode = (key: string) => {
    const hash = key.indexOf('#');
    return hash > 0 && files.has(key.slice(0, hash));
  };

  // ---- HTTP (step 5) ----
  const routes: RouteRef[] = [];
  for (const n of graph.nodes.values()) {
    if (n.kind === 'route' && n.httpMethod && n.routePath && !ENTRY_METHODS.has(n.httpMethod)) {
      routes.push({ key: n.symbolKey, method: n.httpMethod.toUpperCase(), path: n.routePath });
    }
  }
  const wrappers = new Map<string, Wrapper>();
  const sites: Site[] = [];
  const baseCall = (file: ParsedFile, call: CallSite, fn: FunctionInfo | null): { url: Expr | undefined; method: MethodSpec; wrapper: string | null } | null => {
    const callee = call.callee;
    if (callee.k === 'id' && callee.name === 'fetch') {
      const v = index.valueOf(file.path, callee, fn);
      if (v.k === 'global') return { url: call.args[0], method: methodFromObject(call.args[1], 'method', fn), wrapper: null };
    }
    const v = index.valueOf(file.path, callee, fn);
    if (v.k === 'pkg' && v.pkg === 'axios') {
      const last = v.path[v.path.length - 1];
      if (last && HTTP_METHODS.has(last)) return { url: call.args[0], method: { fixed: last.toUpperCase() }, wrapper: null };
      if (v.path.length === 0 && call.args[0]?.k === 'obj') {
        const cfg = call.args[0];
        return { url: cfg.props?.url, method: methodFromObject(cfg, 'method', fn), wrapper: null };
      }
      return null;
    }
    if (v.k === 'fn') {
      const key = fileNodeKey(v.file, v.key);
      const w = wrappers.get(key);
      if (w) return { url: call.args[w.urlParam], method: methodAt(w.method, call.args, fn), wrapper: key };
    }
    return null;
  };
  // Wrappers to a fixed point, then the call sites.
  const frontendCalls: { file: ParsedFile; call: CallSite; fn: FunctionInfo | null; owner: string }[] = [];
  for (const { file } of files.values()) {
    for (const call of file.calls) {
      const fn = call.owner === MODULE_KEY ? null : index.fn(file.path, call.owner) ?? null;
      frontendCalls.push({ file, call, fn, owner: fileNodeKey(file.path, call.owner) });
    }
  }
  for (let round = 0; round < 6; round++) {
    let added = false;
    for (const { file, call, fn, owner } of frontendCalls) {
      if (!fn || wrappers.has(owner)) continue;
      const base = baseCall(file, call, fn);
      if (!base?.url) continue;
      const shape = urlShape(index, file.path, urlPieces(index, file.path, base.url, fn), fn);
      if (shape.k !== 'param') continue;
      const inner = base.wrapper ? wrappers.get(base.wrapper)!.chain : [];
      wrappers.set(owner, { urlParam: shape.index, method: base.method, chain: [owner, ...inner] });
      added = true;
    }
    if (!added) break;
  }
  for (const { file, call, fn, owner } of frontendCalls) {
    if (wrappers.has(owner)) continue;
    const base = baseCall(file, call, fn);
    if (!base) continue;
    const shape = base.url
      ? urlShape(index, file.path, urlPieces(index, file.path, base.url, fn), fn)
      : { k: 'dynamic' as const, written: '' };
    if (shape.k === 'param') continue; // a wrapper we didn't settle (recursion): skip
    const method = 'fixed' in base.method ? base.method.fixed : 'GET';
    sites.push({
      owner,
      file: file.path,
      line: call.line,
      offset: call.offset,
      text: call.text,
      method,
      shape,
      wrappers: base.wrapper ? wrappers.get(base.wrapper)!.chain : [],
    });
  }
  // Messages to the extension: a named message is a call, matched to its handler by name.
  for (const send of messages?.sends ?? []) {
    if (!files.has(send.file)) continue;
    sites.push({
      owner: send.owner,
      file: send.file,
      line: send.call.line,
      offset: send.call.offset,
      text: send.call.text,
      method: MESSAGE_METHOD,
      shape: send.shape.k === 'name' ? { k: 'path', pattern: send.shape.value, written: send.shape.value } : { k: 'dynamic', written: send.shape.written },
      wrappers: send.via,
    });
  }
  /** The route a call goes to: by name for a message, by method and path for HTTP. */
  const routeFor = (method: string, pattern: string): string | null =>
    method === MESSAGE_METHOD ? messages?.routes.get(pattern) ?? null : matchRoute(routes, method, pattern)?.key ?? null;
  const sitesByOwner = groupBy(sites, (s) => s.owner);

  // ---- navigation calls (step 8) ----
  const registrationsByName = new Map<string, Registration[]>();
  for (const r of registrations) {
    const list = registrationsByName.get(r.name) ?? [];
    list.push(r);
    registrationsByName.set(r.name, list);
  }
  const navTarget = (target: string): string | null => {
    if (target.startsWith('/')) {
      // The most specific route wins: `/checkout` over `/:id`.
      const hits = routerPaths.filter((r) => pathMatches(r.path, target) && screens.has(r.comp));
      hits.sort((a, b) => staticSegments(b.path) - staticSegments(a.path));
      return hits[0]?.comp ?? null;
    }
    const regs = registrationsByName.get(target);
    if (!regs?.length) return null;
    const reg = regs[0];
    if (screens.has(reg.comp)) return reg.comp;
    if (navigators.has(reg.comp)) {
      // A tab or stack: its first screen.
      const first = registrations.filter((r) => r.owner === reg.comp && screens.has(r.comp)).sort((a, b) => a.order - b.order)[0];
      return first?.comp ?? null;
    }
    return null;
  };
  interface NavSite { owner: string; line: number; offset: number; text: string; target: string | null }
  const navSites: NavSite[] = [];
  for (const { call, owner } of frontendCalls) {
    const c = call.callee;
    let isNav = false;
    if (c.k === 'mem' && NAVIGATE_METHODS.has(c.prop)) isNav = NAVIGATOR_OBJECT.test(exprText(c.obj));
    else if (c.k === 'id' && c.name === 'navigate') isNav = true;
    if (!isNav) continue;
    const arg = call.args[0];
    const name = arg?.k === 'str' ? arg.value : arg?.k === 'tpl' ? arg.parts.map((p) => p ?? '{}').join('') : null;
    const target = name ? navTarget(name) : null;
    if (!target) result.droppedNavigations++;
    navSites.push({ owner, line: call.line, offset: call.offset, text: call.text, target });
  }
  const navByOwner = groupBy(navSites.filter((n) => n.target), (n) => n.owner);

  // ---- triggers and calls per box (steps 6-7) ----
  const callAdj = new Map<string, GraphEdge[]>();
  for (const e of graph.edges) {
    if (e.kind !== 'call') continue;
    const list = callAdj.get(e.from) ?? [];
    list.push(e);
    callAdj.set(e.from, list);
  }
  const reached = new Set<string>();
  const navEdges: GraphEdge[] = [];
  const boxes = new Set<string>([...screens.keys(), ...screenTree, ...components.keys()].map(boxOfComponent));
  for (const box of boxes) {
    const m = members.get(box) ?? new Set<string>();
    const entries: { trigger: Trigger; starts: string[]; line: number | null }[] = [];
    const openStarts = box.startsWith('app:') ? [...appWide].filter((k) => boxOfComponent(k) === box) : [box];
    const actionByKey = new Map<string, { trigger: Trigger; starts: string[]; line: number | null }>();
    // Element props inside this box.
    for (const key of m) {
      const hash = key.indexOf('#');
      const file = files.get(key.slice(0, hash))?.file;
      const ownerKey = key.slice(hash + 1);
      for (const el of file?.jsx ?? []) {
        if (el.owner !== ownerKey) continue;
        const ownerFn = index.fn(file!.path, ownerKey) ?? null;
        const isLink = LINK_ELEMENTS.has(el.name);
        for (const prop of el.props) {
          const target = propTarget(prop.value, file!.path, ownerFn);
          if (!target || !m.has(target)) continue;
          if (!HANDLER_PROP.test(prop.name) && !isLink) {
            openStarts.push(target); // render props run when the screen draws
            continue;
          }
          const handlerName = prop.value.k === 'id' ? prop.value.name : null;
          // A named handler is one action wherever it's used; inline handlers are one per element,
          // told apart by the element's text (or the handler itself), so two buttons don't merge.
          const tkey = handlerName ?? `${el.name}.${prop.name}${el.label ? `:${el.label}` : `@${target.slice(target.indexOf('#') + 1)}`}`;
          const existing = actionByKey.get(tkey);
          if (existing) {
            if (!existing.starts.includes(target)) existing.starts.push(target);
            continue;
          }
          const isComponent = Boolean(resolveComponent(file!.path, nameExpr(el.name), ownerFn));
          actionByKey.set(tkey, {
            trigger: { kind: 'action', key: uniqueTriggerKey(actionByKey, tkey), label: actionLabel(el, prop.name, handlerName, isComponent) },
            starts: [target],
            line: el.line,
          });
        }
        // <Link to="/x">: a navigation in the element itself.
        if (isLink) {
          const to = strProp(el, 'to') ?? strProp(el, 'href');
          const target = to ? navTarget(to) : null;
          const from = box;
          if (target && target !== from) {
            navEdges.push(navEdge(from, target, { kind: 'action', key: `${el.name}@${to}`, label: el.label ?? humanize(screenName(target)) }, el.line, el.offset, `<${el.name} to="${to}">`));
          }
        }
      }
    }
    entries.push({ trigger: OPEN, starts: openStarts, line: null }, ...actionByKey.values());

    const rows = new Map<string, FrontendCall>();
    for (const entry of entries) {
      // Within the box.
      const seen = new Set<string>();
      const queue = entry.starts.filter((s) => m.has(s) || s === box);
      while (queue.length) {
        const k = queue.shift()!;
        if (seen.has(k)) continue;
        seen.add(k);
        for (const e of callAdj.get(k) ?? []) if (m.has(e.to)) queue.push(e.to);
      }
      for (const k of seen) {
        for (const site of sitesByOwner.get(k) ?? []) addSiteRow(rows, box, entry, site, []);
        for (const nav of navByOwner.get(k) ?? []) {
          if (nav.target && nav.target !== box) {
            // "Press" says nothing: name the screen it opens instead.
            const generic = entry.trigger.kind === 'open' || /^(Press|Click|Long press|Tap)$/.test(entry.trigger.label);
            const trigger = generic ? { ...entry.trigger, label: `Open ${screenName(nav.target).toLowerCase()}` } : entry.trigger;
            navEdges.push(navEdge(box, nav.target, trigger, nav.line, nav.offset, nav.text));
          }
        }
        for (const e of callAdj.get(k) ?? []) {
          if (m.has(e.to)) continue;
          walk(rows, box, entry, e.to, [e.to], new Set(), 0);
        }
      }
    }
    result.calls.push(...rows.values());
  }

  /** Follows a call out of a box through helpers (and App-wide code), collecting HTTP calls and services. */
  function walk(
    rows: Map<string, FrontendCall>,
    box: string,
    entry: { trigger: Trigger; line: number | null },
    key: string,
    via: string[],
    visited: Set<string>,
    depth: number,
  ): void {
    if (visited.has(key) || depth > 8) return;
    visited.add(key);
    const node = graph.nodes.get(key);
    if (!node) return;
    if (node.kind === 'db' || node.kind === 'external') {
      if (GENERIC_HTTP.has(key)) return; // the HTTP client itself: its calls are linked to routes instead
      addRow(rows, box, entry, {
        route: null, external: key, method: null, pathWritten: null, pattern: null,
        via: via.slice(0, -1), evidenceFile: null, evidenceLine: null, match: 'external', helper: null,
      });
      return;
    }
    if (!isFrontendNode(key)) return;
    const owningBox = boxOf.get(key);
    if (owningBox && owningBox !== box && !owningBox.startsWith('app:')) return; // another screen's code
    reached.add(key);
    for (const site of sitesByOwner.get(key) ?? []) addSiteRow(rows, box, entry, site, via);
    if (wrappers.has(key)) return;
    for (const e of callAdj.get(key) ?? []) walk(rows, box, entry, e.to, [...via, e.to], visited, depth + 1);
  }

  function addSiteRow(rows: Map<string, FrontendCall>, box: string, entry: { trigger: Trigger; line: number | null }, site: Site, via: string[]): void {
    const fullVia = [...via, ...site.wrappers.filter((w) => !via.includes(w))];
    const helper = boxOf.get(site.owner) ?? site.owner;
    if (site.shape.k === 'path') {
      const route = routeFor(site.method, site.shape.pattern);
      addRow(rows, box, entry, {
        route, external: null, method: site.method, pathWritten: site.shape.written, pattern: site.shape.pattern,
        via: fullVia, evidenceFile: site.file, evidenceLine: site.line, match: route ? 'exact' : 'none', helper,
      });
    } else {
      addRow(rows, box, entry, {
        route: null, external: null, method: site.method, pathWritten: site.shape.k === 'dynamic' ? site.shape.written : null, pattern: null,
        via: fullVia, evidenceFile: site.file, evidenceLine: site.line, match: 'unresolved', helper,
      });
    }
  }

  function addRow(
    rows: Map<string, FrontendCall>,
    box: string,
    entry: { trigger: Trigger; line: number | null },
    row: Omit<FrontendCall, 'from' | 'trigger' | 'callLine'>,
  ): void {
    const target = row.route ?? row.external ?? `${row.method} ${row.pattern ?? row.pathWritten ?? '?'}@${row.evidenceLine}`;
    const id = `${box}|${entry.trigger.key}|${target}`;
    if (rows.has(id)) return;
    rows.set(id, { ...row, from: box, trigger: entry.trigger, callLine: entry.line, via: collapseVia(row.via) });
  }

  /** Helpers inside App-wide show as App-wide; repeats collapse. */
  function collapseVia(via: string[]): string[] {
    const out: string[] = [];
    for (const v of via) {
      const shown = boxOf.get(v) ?? v;
      if (out[out.length - 1] !== shown) out.push(shown);
    }
    return out;
  }

  // ---- messages the extension sends back, by the box that listens for each ----
  if (messages?.sends.length) result.listens = findListens(index, files, (owner) => boxOf.get(owner) ?? null, new Set(messages.sends.flatMap((s) => s.via)));

  // ---- edges into the graph (renders, http, navigates) and unresolved URLs ----
  const newEdges: GraphEdge[] = [];
  for (const [fromTop, targets] of renders) {
    if (!components.has(fromTop)) continue;
    const from = boxOfComponent(fromTop);
    for (const [to, where] of targets) {
      const target = boxOfComponent(to);
      if (target === from || target.startsWith('app:')) continue;
      newEdges.push({
        from, to: target, kind: 'renders', order: where.offset, seq: 0, callLine: where.line,
        callText: `<${graph.nodes.get(to)?.name ?? to} />`, args: [], fireAndForget: false, resolvedBy: 'parser',
      });
    }
  }
  for (const site of sites) {
    const from = boxOf.get(site.owner) ?? site.owner;
    if (site.shape.k === 'path') {
      const route = routeFor(site.method, site.shape.pattern);
      if (route) {
        newEdges.push({
          from, to: route, kind: 'http', order: site.offset, seq: 0, callLine: site.line, callText: site.text,
          args: [], fireAndForget: false, resolvedBy: 'parser',
        });
      }
    } else if (site.shape.k === 'dynamic' && site.method !== MESSAGE_METHOD && (boxOf.has(site.owner) || reached.has(site.owner))) {
      // Only for code the app uses, so gap fill doesn't spend on dead code.
      graph.unresolved.push({ from, callLine: site.line, callText: site.text, reason: 'dynamic_url' });
    }
  }
  newEdges.push(...navEdges);

  // ---- rewrite the graph: kinds, App-wide nodes, folding ----
  for (const [key, c] of components) {
    if (appWide.has(key)) continue;
    const node = graph.nodes.get(key);
    if (!node) continue;
    const s = screens.get(key);
    node.kind = s ? 'screen' : 'component';
    node.frontendApp = c.app.folder;
    node.screenNames = s ? s.names : null;
    node.screenSource = s ? s.source : null;
    node.frontendReachable = Boolean(s) || screenTree.has(key);
    const name = c.fn.key === 'default' ? baseName(c.file) : c.fn.key;
    node.name = humanize(s ? name.replace(/(?<=.)(Screen|Page)$/, '') : name);
  }
  const appNodes = new Map<string, string[]>(); // app key → member component keys
  for (const key of appWide) {
    const k = appKeyOf(key);
    const list = appNodes.get(k) ?? [];
    list.push(key);
    appNodes.set(k, list);
  }
  for (const [key, comps] of appNodes) {
    const app = components.get(comps[0])!.app;
    const hash = createHash('sha256').update(comps.sort().map((c) => graph.nodes.get(c)?.bodyHash ?? c).join('|')).digest('hex');
    graph.nodes.set(key, {
      symbolKey: key,
      kind: 'app',
      name: apps.length > 1 ? `App-wide (${app.folder || 'root'})` : 'App-wide',
      filePath: null,
      httpMethod: null,
      routePath: null,
      routePathResolved: null,
      startLine: null,
      endLine: null,
      signature: comps.map((c) => graph.nodes.get(c)?.name ?? c).join(', '),
      params: null,
      returnsType: null,
      throws: null,
      isAsync: false,
      isExported: false,
      bodyHash: hash,
      bodySig: null,
      frontendApp: app.folder,
      screenNames: null,
      screenSource: null,
      frontendReachable: true,
    });
  }
  // Plumbing: every other frontend function.
  for (const [key, node] of graph.nodes) {
    if (FRONTEND_KINDS.has(node.kind) || !isFrontendNode(key) || boxOf.has(key)) continue;
    node.kind = 'ui_helper';
    node.frontendApp = files.get(node.filePath!)?.app.folder ?? null;
    node.frontendReachable = reached.has(key);
  }
  // Fold: edges from and to a box's inner functions belong to the box.
  const folded = (key: string) => {
    const box = boxOf.get(key);
    return box && box !== key ? box : key;
  };
  const rehomed: GraphEdge[] = [];
  for (const e of graph.edges) {
    const from = folded(e.from);
    const to = folded(e.to);
    if (from === to) continue;
    rehomed.push(from === e.from && to === e.to ? e : { ...e, from, to });
  }
  graph.edges = [...rehomed, ...newEdges];
  for (const u of graph.unresolved) u.from = folded(u.from);
  for (const [key, box] of boxOf) if (box !== key) graph.nodes.delete(key);
  graph.edges = graph.edges.filter((e) => graph.nodes.has(e.from) && graph.nodes.has(e.to));
  graph.unresolved = graph.unresolved.filter((u) => graph.nodes.has(u.from));
  // Rows point at folded keys too.
  for (const c of result.calls) c.helper = c.helper ? folded(c.helper) : null;
  return result;

  // ---- small helpers that need the closure ----
  function propTarget(value: Expr, file: string, ownerFn: FunctionInfo | null): string | null {
    if (value.k === 'fn') return fileNodeKey(file, value.key);
    if (value.k === 'id') {
      const v = index.valueOf(file, value, ownerFn);
      return v.k === 'fn' ? fileNodeKey(v.file, v.key) : null;
    }
    return null;
  }
  function screenName(key: string): string {
    return graph.nodes.get(key)?.name ?? key.slice(key.indexOf('#') + 1);
  }
}

function navEdge(from: string, to: string, trigger: Trigger, line: number, offset: number, text: string): GraphEdge {
  return { from, to, kind: 'navigates', order: offset, seq: 0, callLine: line, callText: text, args: [], fireAndForget: false, resolvedBy: 'parser', trigger };
}

function uniqueTriggerKey(existing: Map<string, unknown>, key: string): string {
  if (!existing.has(key)) return key;
  let n = 2;
  while (existing.has(`${key}~${n}`)) n++;
  return `${key}~${n}`;
}

/** Default action label (spec §4e step 6): visible text, then the handler's name, then the prop. */
function actionLabel(el: JsxRecord, prop: string, handlerName: string | null, onComponent: boolean): string {
  // Gestures whose prop says more than any handler name.
  if (prop === 'onRefresh') return 'Pull to refresh';
  if (prop === 'onEndReached') return 'Scroll to end';
  if (el.label && !onComponent) return el.label;
  if (handlerName) {
    const stripped = handlerName.replace(/^(handle|on|do)(?=[A-Z])/, '');
    if (stripped) return humanize(stripped);
  }
  if (prop === 'onChangeText' || prop === 'onChange') return 'Type';
  if (prop === 'onSubmit' || prop === 'onSubmitEditing') return 'Submit';
  const action = prop.replace(/^on/, '');
  // <ReviewCard onVote={…}> → "Vote"; <ReviewCard onPress={…}> → "Review card".
  if (onComponent) return action === 'Press' || action === 'Click' ? humanize(el.name) : humanize(action);
  return humanize(action);
}

/** `ReviewDetailScreen` → "Review detail screen"; `handleFollow` → "Handle follow". */
export function humanize(name: string): string {
  const words = name
    .replace(/[_\-.]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .trim()
    .split(/\s+/);
  if (!words[0]) return name;
  return [words[0][0].toUpperCase() + words[0].slice(1), ...words.slice(1).map((w) => (/^[A-Z0-9]+$/.test(w) ? w : w.toLowerCase()))].join(' ');
}

function strProp(el: JsxRecord, name: string): string | null {
  const v = el.props.find((p) => p.name === name)?.value;
  return v?.k === 'str' ? v.value : null;
}

/** The full path of a `<Route>`, joined with the paths of the routes around it. */
function routePath(list: readonly JsxRecord[], index: number): string {
  const parts: string[] = [];
  for (let i: number | null = index; i !== null; i = list[i].parent) {
    const el = list[i];
    if (el.name !== 'Route') continue;
    const p = strProp(el, 'path');
    if (p) parts.unshift(p);
    if (p?.startsWith('/')) break;
  }
  return normalisePath(parts.join('/'));
}

function pathMatches(pattern: string, path: string): boolean {
  const a = normalisePath(pattern).split('/').filter(Boolean);
  const b = normalisePath(path.split('?')[0]).split('/').filter(Boolean);
  if (a.length !== b.length) return false;
  return a.every((seg, i) => seg.startsWith(':') || seg === '*' || seg === b[i] || b[i] === '{}');
}

function staticSegments(pattern: string): number {
  return normalisePath(pattern).split('/').filter((s) => s && !s.startsWith(':') && s !== '*').length;
}

function nameExpr(name: string): Expr {
  const parts = name.split('.');
  let e: Expr = { k: 'id', name: parts[0] };
  for (const p of parts.slice(1)) e = { k: 'mem', obj: e, prop: p };
  return e;
}

function exprText(e: Expr): string {
  switch (e.k) {
    case 'id':
      return e.name;
    case 'mem':
      return `${exprText(e.obj)}.${e.prop}`;
    case 'this':
      return 'this';
    case 'other':
      return e.text;
    case 'call':
      return `${exprText(e.callee)}()`;
    default:
      return '';
  }
}

function baseName(file: string): string {
  const base = file.split('/').pop() ?? file;
  return base.replace(/\.[^.]+$/, '');
}

function groupBy<T>(items: readonly T[], key: (t: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = out.get(k) ?? [];
    list.push(item);
    out.set(k, list);
  }
  return out;
}
