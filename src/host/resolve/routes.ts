// RouteDetector (spec §4a): builds the router mount graph for Express and FastAPI and resolves each
// route's full path, middleware chain and dependencies, without running the app.
import { HTTP_VERBS } from '../parser/jsExtractor';
import type { CallSite, Expr, FunctionInfo, ParsedFile } from '../parser/types';
import { MODULE_KEY } from '../parser/types';
import { fileNodeKey, type GraphEdge, type GraphNode, type ParserGraph } from '../graph/model';
import { exprText } from './callResolver';
import type { Def, ProjectIndex } from './project';

interface RouterObject {
  id: string;
  file: string;
  name: string;
  isApp: boolean;
  framework: 'express' | 'fastapi';
  /** FastAPI APIRouter(prefix=...). */
  ownPrefix: PathPart | null;
  /** FastAPI APIRouter(dependencies=[...]). */
  ownDeps: Expr[];
  line: number;
}

interface PathPart {
  text: string;
  resolved: boolean;
  /** Source text of the prefix expression, for the unresolved_calls row. */
  source: string;
}

interface Mount {
  parent: string;
  child: string;
  prefix: PathPart;
  deps: Expr[];
  file: string;
  offset: number;
  line: number;
  text: string;
}

interface Middleware {
  router: string;
  target: string;
  /** Express path-scoped middleware: app.use('/admin', fn). */
  prefix: string | null;
  file: string;
  offset: number;
  line: number;
  text: string;
}

interface Registration {
  router: string;
  methods: string[];
  path: PathPart;
  /** Middleware then handler, as node keys. */
  chain: { target: string; kind: 'middleware' | 'dependency' | 'handler'; text: string }[];
  file: string;
  offset: number;
  line: number;
  text: string;
}

const FASTAPI_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head']);

/** A Depends(...) call and the file its argument should be resolved in. */
interface ScopedDep {
  call: Expr;
  file: ParsedFile;
}

export class RouteDetector {
  private readonly routers = new Map<string, RouterObject>();
  private readonly mounts: Mount[] = [];
  private readonly middleware: Middleware[] = [];
  private readonly registrations: Registration[] = [];

  constructor(private readonly index: ProjectIndex, private readonly frameworks: readonly string[]) {}

  detect(graph: ParserGraph): void {
    const express = this.frameworks.includes('express');
    const fastapi = this.frameworks.includes('fastapi');
    if (!express && !fastapi) return;
    for (const file of this.index.files.values()) {
      const isPy = file.language === 'python';
      if ((isPy && fastapi) || (!isPy && express)) this.findRouters(file);
    }
    if (this.routers.size === 0) return;
    for (const file of this.index.files.values()) {
      if (file.language === 'python') {
        if (fastapi) this.scanFastApi(file);
      } else if (express) this.scanExpress(file);
    }
    this.emit(graph);
  }

  // ---- router objects ----

  private findRouters(file: ParsedFile): void {
    const consider = (name: string, init: Expr | null, fn: FunctionInfo | null, line: number) => {
      if (init?.k !== 'call') return;
      const callee = this.index.valueOf(file.path, init.callee, fn);
      if (callee.k !== 'pkg') return;
      const last = callee.path[callee.path.length - 1];
      const id = routerId(file.path, fn?.key ?? null, name);
      if (callee.pkg === 'express' && file.language !== 'python') {
        if (callee.path.length === 0) this.addRouter({ id, file: file.path, name, isApp: true, framework: 'express', ownPrefix: null, ownDeps: [], line });
        else if (last === 'Router') this.addRouter({ id, file: file.path, name, isApp: false, framework: 'express', ownPrefix: null, ownDeps: [], line });
      } else if (callee.pkg === 'fastapi' && (last === 'FastAPI' || last === 'APIRouter')) {
        const prefixExpr = init.kwargs.prefix ?? null;
        this.addRouter({
          id,
          file: file.path,
          name,
          isApp: last === 'FastAPI',
          framework: 'fastapi',
          ownPrefix: prefixExpr ? this.evalPath(file, prefixExpr, fn) : null,
          ownDeps: listItems(init.kwargs.dependencies),
          line,
        });
      }
    };
    for (const [name, b] of Object.entries(file.bindings)) consider(name, b.init, null, b.line);
    for (const fn of file.functions) for (const [name, b] of Object.entries(fn.locals)) consider(name, b.init, fn, b.line);
  }

  private addRouter(r: RouterObject): void {
    this.routers.set(r.id, r);
  }

  /** The router object an expression refers to, following imports and module attributes. */
  private routerOf(file: ParsedFile, expr: Expr, fn: FunctionInfo | null): RouterObject | null {
    const def = this.defOfExpr(file, expr, fn);
    if (!def) return null;
    if (def.k === 'binding') return this.routers.get(routerId(def.file, null, def.name)) ?? null;
    if (def.k === 'local') return this.routers.get(routerId(def.file, def.fnKey, def.name)) ?? null;
    return null;
  }

  private defOfExpr(file: ParsedFile, expr: Expr, fn: FunctionInfo | null): Def | null {
    if (expr.k === 'id') return this.index.defOf(file.path, expr.name, fn);
    if (expr.k === 'mem') {
      const obj = this.index.valueOf(file.path, expr.obj, fn);
      if (obj.k === 'module') return this.index.exportDef(obj.file, expr.prop);
    }
    return null;
  }

  // ---- Express ----

  private scanExpress(file: ParsedFile): void {
    for (const call of file.calls) {
      if (call.callee.k !== 'mem') continue;
      const fn = this.ownerFn(file, call);
      const verb = call.callee.prop;
      if (verb === 'use') {
        this.expressUse(file, call, fn);
        continue;
      }
      if (!HTTP_VERBS.has(verb)) continue;

      // router.route('/x').get(...) chains, possibly with several verbs chained.
      let receiver = call.callee.obj;
      let routePath: Expr | null = null;
      while (receiver.k === 'call' && receiver.callee.k === 'mem') {
        if (receiver.callee.prop === 'route') {
          routePath = receiver.args[0] ?? null;
          receiver = receiver.callee.obj;
          break;
        }
        if (!HTTP_VERBS.has(receiver.callee.prop)) break;
        receiver = receiver.callee.obj;
      }
      const router = this.routerOf(file, receiver, fn);
      if (!router) continue;
      const handlerArgs = routePath ? call.args : call.args.slice(1);
      const pathExpr = routePath ?? call.args[0];
      if (!pathExpr || handlerArgs.length === 0) continue;

      const targets = handlerArgs.map((a) => this.handlerTarget(file, a, fn)).filter((t): t is string => Boolean(t));
      if (targets.length === 0) continue;
      this.registrations.push({
        router: router.id,
        methods: [verb.toUpperCase()],
        path: this.evalPath(file, pathExpr, fn),
        chain: targets.map((target, i) => ({
          target,
          kind: i === targets.length - 1 ? 'handler' : 'middleware',
          text: call.text,
        })),
        file: file.path,
        offset: call.offset,
        line: call.line,
        text: call.text,
      });
    }
  }

  private expressUse(file: ParsedFile, call: CallSite, fn: FunctionInfo | null): void {
    if (call.callee.k !== 'mem') return;
    const parent = this.routerOf(file, call.callee.obj, fn);
    if (!parent) return;
    let args = call.args;
    let prefix: PathPart = { text: '/', resolved: true, source: "'/'" };
    let hasPrefix = false;
    const first = args[0];
    if (first && (first.k === 'str' || first.k === 'tpl' || ((first.k === 'id' || first.k === 'mem') && !this.isRouterOrFn(file, first, fn)))) {
      prefix = this.evalPath(file, first, fn);
      hasPrefix = true;
      args = args.slice(1);
    }
    for (const arg of args) {
      const child = this.routerOf(file, arg, fn);
      if (child) {
        this.mounts.push({ parent: parent.id, child: child.id, prefix, deps: [], file: file.path, offset: call.offset, line: call.line, text: call.text });
        continue;
      }
      const target = this.handlerTarget(file, arg, fn);
      if (target) {
        this.middleware.push({
          router: parent.id,
          target,
          prefix: hasPrefix ? prefix.text : null,
          file: file.path,
          offset: call.offset,
          line: call.line,
          text: call.text,
        });
      }
    }
  }

  private isRouterOrFn(file: ParsedFile, expr: Expr, fn: FunctionInfo | null): boolean {
    if (this.routerOf(file, expr, fn)) return true;
    return this.index.valueOf(file.path, expr, fn).k === 'fn';
  }

  /** A handler argument as a node key: a function, or the function inside a wrapper like asyncHandler(fn). */
  private handlerTarget(file: ParsedFile, expr: Expr, fn: FunctionInfo | null): string | null {
    const value = this.index.valueOf(file.path, expr, fn);
    if (value.k === 'fn') return fileNodeKey(value.file, value.key);
    if (expr.k === 'call') {
      for (const inner of expr.args) {
        const v = this.index.valueOf(file.path, inner, fn);
        if (v.k === 'fn') return fileNodeKey(v.file, v.key);
      }
    }
    return null;
  }

  // ---- FastAPI ----

  private scanFastApi(file: ParsedFile): void {
    for (const fn of file.functions) {
      for (const dec of fn.decorators) {
        if (dec.k !== 'call' || dec.callee.k !== 'mem') continue;
        const verb = dec.callee.prop;
        const parentFn = fn.parentKey ? this.index.fn(file.path, fn.parentKey) ?? null : null;
        const router = this.routerOf(file, dec.callee.obj, parentFn);
        if (!router) continue;
        const handler = fileNodeKey(file.path, fn.key);
        if (verb === 'middleware') {
          this.middleware.push({ router: router.id, target: handler, prefix: null, file: file.path, offset: -1, line: fn.startLine, text: exprText(dec) });
          continue;
        }
        let methods: string[];
        if (FASTAPI_VERBS.has(verb)) methods = [verb.toUpperCase()];
        else if (verb === 'api_route') {
          const listed = listItems(dec.kwargs.methods).filter((m): m is Extract<Expr, { k: 'str' }> => m.k === 'str').map((m) => m.value.toUpperCase());
          methods = listed.length ? listed : ['GET'];
        } else continue;
        const pathExpr = dec.args[0] ?? dec.kwargs.path;
        const decoratorDeps = listItems(dec.kwargs.dependencies);
        const paramDeps = this.paramDepends(file, fn);
        const chain: Registration['chain'] = [];
        for (const dep of [...decoratorDeps.map((call) => ({ call, file })), ...paramDeps]) {
          const target = this.dependsTarget(dep.file, dep.call, dep.file === file ? parentFn : null);
          if (target) chain.push({ target, kind: 'dependency', text: exprText(dep.call) });
        }
        chain.push({ target: handler, kind: 'handler', text: exprText(dec) });
        this.registrations.push({
          router: router.id,
          methods,
          path: pathExpr ? this.evalPath(file, pathExpr, parentFn) : { text: '/', resolved: true, source: '' },
          chain,
          file: file.path,
          offset: fn.startLine,
          line: fn.startLine,
          text: `@${exprText(dec.callee)}(${pathExpr ? exprText(pathExpr) : ''})`,
        });
      }
    }
    for (const call of file.calls) {
      if (call.callee.k !== 'mem' || call.callee.prop !== 'include_router' || !call.args[0]) continue;
      const fn = this.ownerFn(file, call);
      const parent = this.routerOf(file, call.callee.obj, fn);
      const child = this.routerOf(file, call.args[0], fn);
      if (!parent || !child) continue;
      const prefixExpr = call.kwargs.prefix;
      this.mounts.push({
        parent: parent.id,
        child: child.id,
        prefix: prefixExpr ? this.evalPath(file, prefixExpr, fn) : { text: '', resolved: true, source: '' },
        deps: listItems(call.kwargs.dependencies),
        file: file.path,
        offset: call.offset,
        line: call.line,
        text: call.text,
      });
    }
  }

  private dependsTarget(file: ParsedFile, dep: Expr, fn: FunctionInfo | null): string | null {
    if (dep.k !== 'call' || !dep.args[0]) return null;
    const v = this.index.valueOf(file.path, dep.args[0], fn);
    return v.k === 'fn' ? fileNodeKey(v.file, v.key) : null;
  }

  /** Dependencies of a dependency function: `get_current_user(db = Depends(get_db))` → get_db. */
  private addSubDependencies(graph: ParserGraph, start: string, seen: Set<string>): void {
    if (seen.has(start)) return;
    seen.add(start);
    const [file, key] = splitKey(start);
    const fn = this.index.fn(file, key);
    const parsed = this.index.files.get(file);
    if (!fn || !parsed) return;
    const parentFn = fn.parentKey ? this.index.fn(file, fn.parentKey) ?? null : null;
    let i = 0;
    for (const dep of this.paramDepends(parsed, fn)) {
      const target = this.dependsTarget(dep.file, dep.call, dep.file === parsed ? parentFn : null);
      if (!target) continue;
      i++;
      // Dependencies run before the function body, so they sort before its calls.
      graph.edges.push(routeEdge(start, target, 'dependency', -1000 + i, fn.startLine, exprText(dep.call)));
      markKind(graph, target, 'dependency');
      this.addSubDependencies(graph, target, seen);
    }
  }

  /**
   * `Depends(...)` calls in a function's parameters: as the default (`db = Depends(get_db)`), inside
   * the annotation (`Annotated[X, Depends(f)]`), or through a type alias (`db: SessionDep`).
   */
  private paramDepends(file: ParsedFile, fn: FunctionInfo): ScopedDep[] {
    const out: ScopedDep[] = [];
    for (const p of fn.params) {
      for (const c of [p.default, ...p.annotationCalls]) if (c && isDependsCall(c)) out.push({ call: c, file });
      if (p.type && !p.annotationCalls.length && !(p.default && isDependsCall(p.default))) {
        const def = this.index.defOf(file.path, p.type.split('.')[0], null);
        const aliasFile = def.k === 'binding' || def.k === 'local' ? this.index.files.get(def.file) : undefined;
        if (aliasFile && (def.k === 'binding' || def.k === 'local') && def.binding.init?.k === 'list') {
          // The alias may live in another module, so its Depends target is resolved there.
          for (const c of def.binding.init.items) if (isDependsCall(c)) out.push({ call: c, file: aliasFile });
        }
      }
    }
    return out;
  }

  // ---- output ----

  private emit(graph: ParserGraph): void {
    const parents = new Map<string, Mount[]>();
    for (const m of this.mounts) {
      const list = parents.get(m.child) ?? [];
      list.push(m);
      parents.set(m.child, list);
    }
    const depsSeen = new Set<string>();

    for (const reg of this.registrations) {
      const router = this.routers.get(reg.router)!;
      for (const mountChain of this.chainsTo(router.id, parents, new Set())) {
        // Full path: every mount prefix (plus each FastAPI router's own prefix) from the app down.
        const parts: PathPart[] = [];
        const middleware: { target: string; kind: 'middleware' | 'dependency'; line: number; text: string }[] = [];
        const unresolved: PathPart[] = [];
        const addOwn = (r: RouterObject) => {
          if (r.ownPrefix) parts.push(r.ownPrefix);
          for (const dep of r.ownDeps) {
            const target = this.dependsTarget(this.index.files.get(r.file)!, dep, null);
            if (target) middleware.push({ target, kind: 'dependency', line: r.line, text: exprText(dep) });
          }
        };
        const top = mountChain.length ? mountChain[0].parent : router.id;
        const root = this.routers.get(top)!;
        if (!root.isApp && mountChain.length === 0 && router.framework === 'express') {
          // A router that's never mounted anywhere we can see.
          const unknown: PathPart = { text: '{?}', resolved: false, source: router.name };
          parts.push(unknown);
          unresolved.push(unknown);
        }
        this.appMiddleware(root, middleware);
        addOwn(root);
        for (const step of mountChain) {
          const parentRouter = this.routers.get(step.parent)!;
          // Express: middleware registered on the parent before this mount runs first.
          for (const mw of this.middleware) {
            if (mw.router !== step.parent || mw.file !== step.file || mw.offset >= step.offset || parentRouter.framework !== 'express') continue;
            if (mw.prefix && !pathStartsWith(joinPaths(parts.map((p) => p.text).concat(step.prefix.text)), mw.prefix)) continue;
            middleware.push({ target: mw.target, kind: 'middleware', line: mw.line, text: mw.text });
          }
          parts.push(step.prefix);
          if (!step.prefix.resolved) unresolved.push(step.prefix);
          for (const dep of step.deps) {
            const target = this.dependsTarget(this.index.files.get(step.file)!, dep, null);
            if (target) middleware.push({ target, kind: 'dependency', line: step.line, text: exprText(dep) });
          }
          addOwn(this.routers.get(step.child)!);
        }
        // Middleware on the route's own router, registered before the route.
        if (router.framework === 'express') {
          for (const mw of this.middleware) {
            if (mw.router !== router.id || mw.file !== reg.file || mw.offset >= reg.offset || mw.offset < 0) continue;
            middleware.push({ target: mw.target, kind: 'middleware', line: mw.line, text: mw.text });
          }
        }
        parts.push(reg.path);
        if (!reg.path.resolved) unresolved.push(reg.path);
        const fullPath = joinPaths(parts.map((p) => p.text));
        const resolved = unresolved.length === 0;

        for (const method of reg.methods) {
          let key = `route:${method} ${fullPath}`;
          for (let n = 2; graph.nodes.has(key); n++) key = `route:${method} ${fullPath}~${n}`;
          graph.nodes.set(key, routeNode(key, method, fullPath, resolved, reg));

          // Chain: inherited middleware/dependencies, then the route's own, each target once.
          const used = new Set<string>();
          let order = 0;
          for (const mw of middleware) {
            if (used.has(mw.target)) continue;
            used.add(mw.target);
            graph.edges.push(routeEdge(key, mw.target, mw.kind, ++order, mw.line, mw.text));
            markKind(graph, mw.target, mw.kind);
          }
          for (const step of reg.chain) {
            if (used.has(step.target) && step.kind !== 'handler') continue;
            used.add(step.target);
            graph.edges.push(routeEdge(key, step.target, step.kind, ++order, reg.line, step.text));
            if (step.kind !== 'handler') markKind(graph, step.target, step.kind);
          }
          for (const target of used) {
            if (graph.nodes.get(target)?.kind === 'dependency') this.addSubDependencies(graph, target, depsSeen);
          }
          for (const part of unresolved) {
            graph.unresolved.push({ from: key, callLine: reg.line, callText: part.source, reason: 'dynamic_route_prefix' });
          }
        }
      }
    }
  }

  /** FastAPI @app.middleware functions apply to every route. */
  private appMiddleware(root: RouterObject, out: { target: string; kind: 'middleware' | 'dependency'; line: number; text: string }[]): void {
    if (root.framework !== 'fastapi') return;
    for (const mw of this.middleware) {
      if (mw.router === root.id) out.push({ target: mw.target, kind: 'middleware', line: mw.line, text: mw.text });
    }
  }

  /** Every chain of mounts from a root router (one that isn't mounted anywhere) down to `routerId`. */
  private chainsTo(routerId: string, parents: Map<string, Mount[]>, visiting: Set<string>): Mount[][] {
    const mountsAbove = parents.get(routerId) ?? [];
    if (mountsAbove.length === 0 || visiting.has(routerId)) return [[]];
    visiting.add(routerId);
    const out: Mount[][] = [];
    for (const m of mountsAbove) {
      for (const chain of this.chainsTo(m.parent, parents, visiting)) out.push([...chain, m]);
    }
    visiting.delete(routerId);
    return out;
  }

  /** A path expression as text: literals as written, constants followed through imports, anything else `{?}`. */
  private evalPath(file: ParsedFile, expr: Expr, fn: FunctionInfo | null, depth = 0): PathPart {
    const source = exprText(expr);
    if (expr.k === 'str') return { text: expr.value, resolved: true, source };
    if (expr.k === 'tpl') return { text: expr.parts.map((p) => p ?? '{?}').join(''), resolved: false, source };
    if ((expr.k === 'id' || expr.k === 'mem') && depth < 5) {
      const def = this.defOfExpr(file, expr, fn);
      if (def && (def.k === 'binding' || def.k === 'local') && def.binding.init) {
        const owner = this.index.files.get(def.file);
        const scope = def.k === 'local' ? this.index.fn(def.file, def.fnKey) ?? null : null;
        if (owner) {
          const inner = this.evalPath(owner, def.binding.init, scope, depth + 1);
          return { ...inner, source };
        }
      }
    }
    return { text: '{?}', resolved: false, source };
  }

  private ownerFn(file: ParsedFile, call: CallSite): FunctionInfo | null {
    return call.owner === MODULE_KEY ? null : this.index.fn(file.path, call.owner) ?? null;
  }
}

function routerId(file: string, fnKey: string | null, name: string): string {
  return `${file}#${fnKey ?? ''}:${name}`;
}

function listItems(expr: Expr | undefined): Expr[] {
  return expr?.k === 'list' ? expr.items : [];
}

function isDependsCall(e: Expr): boolean {
  if (e.k !== 'call') return false;
  const name = e.callee.k === 'id' ? e.callee.name : e.callee.k === 'mem' ? e.callee.prop : '';
  return name === 'Depends' || name === 'Security';
}

function splitKey(symbolKey: string): [string, string] {
  const i = symbolKey.indexOf('#');
  return [symbolKey.slice(0, i), symbolKey.slice(i + 1)];
}

function markKind(graph: ParserGraph, key: string, kind: 'middleware' | 'dependency'): void {
  const node = graph.nodes.get(key);
  if (node && (node.kind === 'function' || node.kind === 'method')) node.kind = kind;
}

/** Joins path pieces: ['/api', '/orders', '/'] → '/api/orders'. */
export function joinPaths(parts: readonly string[]): string {
  const segments = parts.flatMap((p) => p.split('/')).filter(Boolean);
  return `/${segments.join('/')}`;
}

function pathStartsWith(path: string, prefix: string): boolean {
  const p = joinPaths([prefix]);
  return p === '/' || path === p || path.startsWith(`${p}/`);
}

function routeNode(key: string, method: string, path: string, resolved: boolean, reg: Registration): GraphNode {
  return {
    symbolKey: key,
    kind: 'route',
    name: `${method} ${path}`,
    filePath: reg.file,
    httpMethod: method,
    routePath: path,
    routePathResolved: resolved,
    startLine: reg.line,
    endLine: reg.line,
    signature: reg.text,
    params: null,
    returnsType: null,
    throws: null,
    isAsync: false,
    isExported: false,
    bodyHash: null,
    bodySig: null,
  };
}

function routeEdge(from: string, to: string, kind: GraphEdge['kind'], order: number, line: number, text: string): GraphEdge {
  return { from, to, kind, order, seq: 0, callLine: line, callText: text, args: [], fireAndForget: false, resolvedBy: 'parser' };
}
