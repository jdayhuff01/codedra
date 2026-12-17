// CallResolver (spec §4b): links each call site to its target with the cheapest method that works:
// local scope → import tracing → simple type inference → unique name → definition provider → unresolved.
import type { CallSite, Expr, FunctionInfo, ParsedFile } from '../parser/types';
import { MODULE_KEY } from '../parser/types';
import { fileNodeKey, type GraphEdge, type GraphNode, type ParserGraph, type ResolvedBy } from '../graph/model';
import { classifyGlobalCall, classifyPackageCall, sqlalchemySelectModels, sqlalchemyStatementModel } from './externals';
import type { ProjectIndex, Value } from './project';

/** Asks VS Code where a call goes (spec §4b step 5). Paths are relative to the workspace root. */
export type DefinitionLookup = (file: string, line: number, column: number) => Promise<{ file: string; line: number } | null>;

/** Too common to resolve by name alone: `res.json()` must never become a call to some project `json` method. */
const COMMON_METHOD_NAMES = new Set([
  'get', 'set', 'add', 'has', 'delete', 'remove', 'update', 'create', 'save', 'find', 'filter', 'map', 'reduce',
  'forEach', 'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'sort', 'reverse', 'concat', 'join', 'split',
  'includes', 'indexOf', 'keys', 'values', 'entries', 'items', 'json', 'send', 'status', 'end', 'write', 'read',
  'open', 'close', 'then', 'catch', 'finally', 'emit', 'on', 'once', 'off', 'next', 'call', 'apply', 'bind',
  'toString', 'log', 'error', 'warn', 'info', 'debug', 'run', 'execute', 'query', 'commit', 'rollback', 'flush',
  'append', 'extend', 'insert', 'replace', 'format', 'strip', 'lower', 'upper', 'all', 'first', 'one', 'count',
  'where', 'select', 'order_by', 'limit', 'offset', 'scalar', 'scalars', 'fetch', 'request', 'post', 'put',
  'patch', 'start', 'stop', 'process', 'handle', 'render', 'clear', 'reset', 'load', 'parse', 'validate', 'copy',
  'setdefault', 'pop', 'trim', 'test', 'match', 'exec', 'some', 'every', 'flat', 'flatMap', 'at', 'fill',
]);

type Resolution =
  | {
      k: 'node';
      target: string;
      by: ResolvedBy;
      fireAndForget: boolean;
      access?: 'read' | 'write';
      /** Other tables the same query reads (joins, other selected columns): one read edge each. */
      alsoReads?: string[];
    }
  | { k: 'unresolved'; reason: 'unknown_import' | 'unknown_receiver_type' }
  | { k: 'ignore' };

export class CallResolver {
  constructor(private readonly index: ProjectIndex) {}

  /** Adds a node for every function, method, callback and anonymous handler (spec §1a keys). */
  addFunctionNodes(graph: ParserGraph): void {
    for (const file of this.index.files.values()) {
      for (const fn of file.functions) graph.nodes.set(fileNodeKey(file.path, fn.key), functionNode(file, fn));
    }
  }

  /** Steps 1-4 for every call in the project. Adds edges, `db`/`external` nodes and unresolved calls. */
  resolveAll(graph: ParserGraph): void {
    for (const file of this.index.files.values()) {
      for (const call of file.calls) {
        const fn = call.owner === MODULE_KEY ? null : this.index.fn(file.path, call.owner) ?? null;
        const from = fileNodeKey(file.path, call.owner);
        this.addCallbackEdges(file, call, from, graph.edges);
        const res = this.resolve(file, call, fn, graph);
        if (res.k === 'node') {
          const edge = this.edge(from, res.target, call, res.by, res.fireAndForget);
          if (res.access) edge.access = res.access;
          graph.edges.push(edge);
          for (const key of res.alsoReads ?? []) {
            if (!graph.nodes.has(key)) graph.nodes.set(key, externalNode(key, 'db', key.slice(key.lastIndexOf('.') + 1)));
            graph.edges.push({ ...this.edge(from, key, call, 'parser', res.fireAndForget), access: 'read' });
          }
        } else if (res.k === 'unresolved') {
          graph.unresolved.push({
            from,
            callLine: call.line,
            callText: call.text,
            reason: res.reason,
            site: { file: file.path, column: call.column, offset: call.offset, fireAndForget: false, args: call.args.map(exprText) },
          });
        }
      }
    }
  }

  /** Step 5: asks the definition provider about calls steps 1-4 couldn't resolve. */
  async resolveWithDefinitions(graph: ParserGraph, lookup: DefinitionLookup, limit = 300, signal?: AbortSignal): Promise<number> {
    let resolved = 0;
    const remaining: typeof graph.unresolved = [];
    let asked = 0;
    for (const u of graph.unresolved) {
      if (!u.site || u.reason === 'dynamic_route_prefix' || asked >= limit || signal?.aborted) {
        remaining.push(u);
        continue;
      }
      asked++;
      const location = await lookup(u.site.file, u.callLine, u.site.column).catch(() => null);
      const target = location ? this.functionAt(location.file, location.line) : null;
      if (!target || !graph.nodes.has(target)) {
        remaining.push(u);
        continue;
      }
      graph.edges.push({
        from: u.from,
        to: target,
        kind: 'call',
        order: u.site.offset,
        seq: 0,
        callLine: u.callLine,
        callText: u.callText,
        args: u.site.args,
        fireAndForget: u.site.fireAndForget,
        resolvedBy: 'definition_provider',
      });
      resolved++;
    }
    graph.unresolved = remaining;
    return resolved;
  }

  private resolve(file: ParsedFile, call: CallSite, fn: FunctionInfo | null, graph: ParserGraph): Resolution {
    if (call.isNew) return { k: 'ignore' };
    const callee = call.callee;

    // FastAPI BackgroundTasks: background_tasks.add_task(fn, ...) runs fn after the response.
    if (callee.k === 'mem' && callee.prop === 'add_task' && call.args[0]) {
      const task = this.index.valueOf(file.path, call.args[0], fn);
      if (task.k === 'fn') return { k: 'node', target: fileNodeKey(task.file, task.key), by: by(file, task.file), fireAndForget: true };
    }

    // Godot: `signal.connect(handler)` makes the engine call `handler` when the signal fires.
    if (file.language === 'gdscript' && callee.k === 'mem' && callee.prop === 'connect' && call.args[0]) {
      const arg = call.args[0];
      const handler = arg.k === 'call' && arg.callee.k === 'mem' && arg.callee.prop === 'bind' ? arg.callee.obj : arg;
      const target = this.index.valueOf(file.path, handler, fn);
      // A `func(): …` handler is its own box, with its own arrow from here.
      if (target.k === 'fn' && !this.index.fn(target.file, target.key)?.anonymous) {
        return { k: 'node', target: fileNodeKey(target.file, target.key), by: by(file, target.file), fireAndForget: true };
      }
    }

    const value = this.index.valueOf(file.path, callee, fn);
    switch (value.k) {
      case 'fn': {
        const target = this.index.fn(value.file, value.key);
        const floating = file.language !== 'python' && call.discarded && !call.awaited && Boolean(target?.isAsync);
        return { k: 'node', target: fileNodeKey(value.file, value.key), by: by(file, value.file), fireAndForget: floating };
      }
      case 'pkg': {
        const classified = classifyPackageCall(value, call.args, (args) => this.sqlModel(file, args, fn));
        if (!classified) return { k: 'ignore' };
        const res = this.externalNode(graph, classified, file, call);
        // A select that joins or selects from other models reads those tables too.
        if (res.k === 'node' && classified.key.startsWith('db:sqlalchemy.') && classified.access === 'read') {
          const also = sqlalchemySelectModels(call.args)
            .filter((name) => name !== classified.name && this.index.valueOf(file.path, { k: 'id', name }, fn).k === 'class')
            .map((name) => `db:sqlalchemy.${name}`);
          if (also.length) res.alsoReads = also;
        }
        return res;
      }
      case 'global': {
        const classified = classifyGlobalCall(value.name);
        return classified ? this.externalNode(graph, classified, file, call) : { k: 'ignore' };
      }
      case 'unknown':
        return this.byUniqueName(callee, value, file, fn);
      default:
        return { k: 'ignore' }; // instantiating a class, calling a module, etc.
    }
  }

  private externalNode(
    graph: ParserGraph,
    classified: NonNullable<ReturnType<typeof classifyGlobalCall>>,
    file: ParsedFile,
    call: CallSite,
  ): Resolution {
    if (!graph.nodes.has(classified.key)) graph.nodes.set(classified.key, externalNode(classified.key, classified.kind, classified.name));
    // An unawaited promise is fire-and-forget, unless the call hands over a callback
    // (queue.process(fn), emitter.on(fn)): that registers a handler rather than dropping a result.
    const registersCallback = call.args.some((a) => a.k === 'fn' || a.k === 'other' && a.text === 'function');
    const floating = file.language !== 'python' && call.discarded && !call.awaited && !registersCallback;
    return { k: 'node', target: classified.key, by: 'parser', fireAndForget: floating, ...(classified.access ? { access: classified.access } : {}) };
  }

  /** Step 4: a method call on a receiver of unknown type, where exactly one project method has that name. */
  private byUniqueName(callee: Expr, value: Extract<Value, { k: 'unknown' }>, file: ParsedFile, fn: FunctionInfo | null): Resolution {
    if (value.why === 'missing_import') return { k: 'unresolved', reason: 'unknown_import' };
    if (callee.k !== 'mem') return { k: 'ignore' };
    // Don't guess for receivers that are clearly library or built-in values.
    const root = rootValue(this.index, file, callee, fn);
    if (root && (root.k === 'pkg' || root.k === 'global')) return { k: 'ignore' };
    if (COMMON_METHOD_NAMES.has(callee.prop) || callee.prop.startsWith('__')) return { k: 'ignore' };
    const candidates = this.index.methodsByName.get(callee.prop) ?? [];
    if (candidates.length === 1) return { k: 'node', target: candidates[0], by: 'parser', fireAndForget: false };
    if (candidates.length > 1) return { k: 'unresolved', reason: 'unknown_receiver_type' };
    return { k: 'ignore' };
  }

  /** The SQLAlchemy model a session call works on: `select(Model)`, `get(Model, id)` or `add(obj)`. */
  private sqlModel(file: ParsedFile, args: readonly Expr[], fn: FunctionInfo | null): string | null {
    const fromStatement = sqlalchemyStatementModel(args);
    if (fromStatement) return fromStatement;
    const first = args[0];
    if (!first) return null;
    const v = this.index.valueOf(file.path, first, fn);
    if (v.k === 'class') return this.index.cls(v.file, v.key)?.name ?? null;
    if (v.k === 'instance') return this.index.cls(v.file, v.classKey)?.name ?? null;
    return null;
  }

  /** `queue.process(async (job) => ...)`: an edge from the enclosing function to the callback node. */
  private addCallbackEdges(file: ParsedFile, call: CallSite, from: string, edges: GraphEdge[]): void {
    for (const arg of call.args) {
      if (arg.k !== 'fn') continue;
      const target = this.index.fn(file.path, arg.key);
      if (target?.anonymous !== 'callback') continue;
      edges.push(this.edge(from, fileNodeKey(file.path, arg.key), call, 'parser', false));
    }
  }

  private edge(from: string, to: string, call: CallSite, resolvedBy: ResolvedBy, fireAndForget: boolean): GraphEdge {
    return {
      from,
      to,
      kind: 'call',
      order: call.offset,
      seq: 0,
      callLine: call.line,
      callText: call.text,
      args: call.args.map(exprText),
      fireAndForget,
      resolvedBy,
    };
  }

  /** The innermost function whose definition starts on (or contains) `line` in `file`. */
  private functionAt(file: string, line: number): string | null {
    const parsed = this.index.files.get(file);
    if (!parsed) return null;
    let best: FunctionInfo | null = null;
    for (const fn of parsed.functions) {
      if (fn.key === MODULE_KEY || line < fn.startLine || line > fn.endLine) continue;
      if (fn.startLine === line) return fileNodeKey(file, fn.key);
      if (!best || fn.endLine - fn.startLine < best.endLine - best.startLine) best = fn;
    }
    return best ? fileNodeKey(file, best.key) : null;
  }
}

function by(file: ParsedFile, targetFile: string): ResolvedBy {
  return targetFile === file.path ? 'parser' : 'imports';
}

function rootValue(index: ProjectIndex, file: ParsedFile, expr: Expr, fn: FunctionInfo | null): Value | null {
  let e = expr;
  while (e.k === 'mem' || e.k === 'call') e = e.k === 'mem' ? e.obj : e.callee;
  return e.k === 'id' || e.k === 'this' ? index.valueOf(file.path, e, fn) : null;
}

export function exprText(e: Expr): string {
  switch (e.k) {
    case 'str':
      return JSON.stringify(e.value);
    case 'tpl':
      return e.text;
    case 'id':
      return e.name;
    case 'this':
      return 'this';
    case 'mem':
      return `${exprText(e.obj)}.${e.prop}`;
    case 'call':
      return `${e.isNew ? 'new ' : ''}${exprText(e.callee)}(…)`;
    case 'fn':
      return 'function';
    case 'obj':
      return `{ ${e.members.join(', ')} }`;
    case 'list':
      return `[${e.items.map(exprText).join(', ')}]`;
    case 'jsx':
      return `<${e.name} />`;
    case 'other':
      return e.text;
  }
}

function functionNode(file: ParsedFile, fn: FunctionInfo): GraphNode {
  return {
    symbolKey: fileNodeKey(file.path, fn.key),
    kind: fn.kind,
    name: displayName(fn),
    filePath: file.path,
    httpMethod: null,
    routePath: null,
    routePathResolved: null,
    startLine: fn.startLine,
    endLine: fn.endLine,
    signature: fn.signature,
    params: fn.params.map((p) => ({ name: p.name, type: p.typeText })),
    returnsType: fn.returnsType,
    throws: fn.throws.length ? fn.throws : null,
    isAsync: fn.isAsync,
    isExported: fn.isExported,
    bodyHash: fn.bodyHash,
    bodySig: fn.bodySig,
  };
}

function displayName(fn: FunctionInfo): string {
  if (fn.anonymous === 'module') return fn.name;
  if (fn.anonymous === 'route') {
    const m = /^route\((\S+) (.*)\)\.handler\[\d+\]$/.exec(fn.key.replace(/~\d+$/, ''));
    return m ? `${m[1]} ${m[2]} handler` : fn.key;
  }
  if (fn.anonymous === 'callback') {
    const m = /(?:^|\/)([^/]+)\.arg\[\d+\](?:~\d+)?$/.exec(fn.key);
    return m ? `${m[1]} callback` : fn.key;
  }
  return fn.name.replace(/~\d+$/, '');
}

function externalNode(key: string, kind: 'db' | 'external', name: string): GraphNode {
  return {
    symbolKey: key,
    kind,
    name,
    filePath: null,
    httpMethod: null,
    routePath: null,
    routePathResolved: null,
    startLine: null,
    endLine: null,
    signature: null,
    params: null,
    returnsType: null,
    throws: null,
    isAsync: false,
    isExported: false,
    bodyHash: null,
    bodySig: null,
  };
}
