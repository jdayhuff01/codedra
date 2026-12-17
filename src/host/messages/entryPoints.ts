// Message entry points (Message Entry Points plan): named messages a panel sends to its extension, the
// handlers that answer them, and an extension's commands. Handlers and commands become entry points
// beside routes: route nodes with the method `MSG` or `CMD` and the message name or command ID as the
// path, so flows, descriptions, grouping and the map treat them like routes.
//
// Only real channels count (plan, "Avoiding false matches"): a send must reach VS Code's webview API,
// a handler must sit on the extension side of a project that receives messages, and handlers are only
// looked for under names that were actually sent. Redux actions, translations, logging and events never
// reach the channel, so they are never messages.
import { fileNodeKey, type GraphEdge, type GraphNode, type ParserGraph } from '../graph/model';
import { MODULE_KEY, type CallSite, type Expr, type FunctionInfo, type ParsedFile } from '../parser/types';
import type { ProjectIndex } from '../resolve/project';

export const MESSAGE_METHOD = 'MSG';
export const COMMAND_METHOD = 'CMD';
/** Route methods that aren't HTTP: never matched against URLs. */
export const ENTRY_METHODS: ReadonlySet<string> = new Set([MESSAGE_METHOD, COMMAND_METHOD, 'EVENT', 'RPC']);

/** Fields of a message object that hold its name, in order of preference. */
const NAME_FIELDS = ['type', 'command', 'method', 'action'];

export interface ExtensionCommand {
  id: string;
  /** As shown in the command palette: `Codedra: Rescan`. */
  title: string;
  /** False when `contributes.menus.commandPalette` hides it. */
  palette: boolean;
}

/** What `package.json` says about a VS Code extension's commands. Null when it isn't an extension. */
export interface ExtensionManifest {
  commands: ExtensionCommand[];
}

/** What a message name expression turned out to be. */
export type NameShape =
  | { k: 'name'; value: string }
  /** A parameter of an enclosing function: that function is a sending helper. */
  | { k: 'param'; fnKey: string; index: number }
  | { k: 'dynamic'; written: string };

/** One place that sends a message with a name (or a name Codedra couldn't work out). */
export interface MessageSend {
  file: string;
  /** Node key of the function the call is in. */
  owner: string;
  call: CallSite;
  shape: Exclude<NameShape, { k: 'param' }>;
  /** Sending helpers the call goes through, outermost first (`webview/src/rpc.ts#request`). */
  via: string[];
}

export interface MessageSends {
  sends: MessageSend[];
  /** Sending helpers: node key → which argument is the name. */
  helpers: Map<string, { param: number; chain: string[] }>;
  /** Fields the name travels in (`type`), for recognising `switch (msg.type)` on the other side. */
  fields: Set<string>;
  /** Files that send (or hold a sending helper): the panel side. */
  files: Set<string>;
}

/** Finds every message sent to an extension from a webview panel. */
export function findMessageSends(index: ProjectIndex): MessageSends {
  const out: MessageSends = { sends: [], helpers: new Map(), fields: new Set(), files: new Set() };
  const calls: { file: ParsedFile; call: CallSite; fn: FunctionInfo | null; owner: string }[] = [];
  for (const file of index.files.values()) {
    if (file.language === 'python') continue;
    for (const call of file.calls) {
      const fn = call.owner === MODULE_KEY ? null : index.fn(file.path, call.owner) ?? null;
      calls.push({ file, call, fn, owner: fileNodeKey(file.path, call.owner) });
    }
  }
  /** The name a call sends, if it sends one: straight to the channel, or through a helper. */
  const sendOf = (file: ParsedFile, call: CallSite, fn: FunctionInfo | null): { name: Expr; chain: string[] } | null => {
    const base = channelSend(index, file, call, fn);
    if (base) {
      if (base.field) out.fields.add(base.field);
      return { name: base.name, chain: [] };
    }
    const v = index.valueOf(file.path, call.callee, fn);
    if (v.k !== 'fn') return null;
    const helper = out.helpers.get(fileNodeKey(v.file, v.key));
    const arg = helper ? call.args[helper.param] : undefined;
    return helper && arg ? { name: arg, chain: helper.chain } : helper ? { name: { k: 'other', text: '' }, chain: helper.chain } : null;
  };
  // Helpers to a fixed point: a function that passes one of its parameters on as the name.
  for (let round = 0; round < 6; round++) {
    let added = false;
    for (const { file, call, fn } of calls) {
      const send = sendOf(file, call, fn);
      if (!send) continue;
      const shape = nameShape(index, file.path, send.name, fn);
      if (shape.k !== 'param') continue;
      const key = fileNodeKey(file.path, shape.fnKey);
      if (out.helpers.has(key)) continue;
      out.helpers.set(key, { param: shape.index, chain: [key, ...send.chain] });
      out.files.add(file.path);
      added = true;
    }
    if (!added) break;
  }
  for (const { file, call, fn, owner } of calls) {
    const send = sendOf(file, call, fn);
    if (!send) continue;
    const shape = nameShape(index, file.path, send.name, fn);
    if (shape.k === 'param') continue; // inside a helper
    out.sends.push({ file: file.path, owner, call, shape, via: send.chain });
    out.files.add(file.path);
  }
  return out;
}

/**
 * A call that hands a message straight to the channel: `vscode.postMessage({ type: 'x', … })` where
 * `vscode` is what `acquireVsCodeApi()` returned. Returns the name expression and the field it's in.
 */
function channelSend(index: ProjectIndex, file: ParsedFile, call: CallSite, fn: FunctionInfo | null): { name: Expr; field: string | null } | null {
  const callee = call.callee;
  if (callee.k !== 'mem' || callee.prop !== 'postMessage' || !isWebviewApi(index, file.path, callee.obj, fn, 0)) return null;
  const arg = call.args[0];
  if (!arg) return null;
  if (arg.k === 'obj') {
    const field = NAME_FIELDS.find((f) => arg.props?.[f]);
    return field ? { name: arg.props![field], field } : null;
  }
  return arg.k === 'str' ? { name: arg, field: null } : null;
}

/** Is this expression the object `acquireVsCodeApi()` returns (directly, or through variables)? */
function isWebviewApi(index: ProjectIndex, file: string, expr: Expr, fn: FunctionInfo | null, depth: number): boolean {
  if (depth > 5) return false;
  if (expr.k === 'call') return expr.callee.k === 'id' && expr.callee.name === 'acquireVsCodeApi' && index.defOf(file, 'acquireVsCodeApi', fn).k === 'global';
  if (expr.k !== 'id') return false;
  const def = index.defOf(file, expr.name, fn);
  if ((def.k === 'local' || def.k === 'binding') && def.binding.init) {
    const scope = def.k === 'local' ? index.fn(def.file, def.fnKey) ?? null : null;
    return isWebviewApi(index, def.file, def.binding.init, scope, depth + 1);
  }
  return false;
}

export function nameShape(index: ProjectIndex, file: string, expr: Expr, fn: FunctionInfo | null, depth = 0): NameShape {
  if (expr.k === 'str') return { k: 'name', value: expr.value };
  if (expr.k === 'id' && depth < 4) {
    const def = index.defOf(file, expr.name, fn);
    if (def.k === 'param') {
      const owner = index.fn(def.file, def.fnKey);
      const i = owner?.params.indexOf(def.param) ?? -1;
      if (i >= 0) return { k: 'param', fnKey: def.fnKey, index: i };
    }
    if ((def.k === 'local' || def.k === 'binding') && def.binding.init) {
      const scope = def.k === 'local' ? index.fn(def.file, def.fnKey) ?? null : null;
      const inner = nameShape(index, def.file, def.binding.init, scope, depth + 1);
      if (inner.k === 'name') return inner;
    }
  }
  return { k: 'dynamic', written: exprWritten(expr) };
}

function exprWritten(expr: Expr): string {
  switch (expr.k) {
    case 'str':
      return expr.value;
    case 'tpl':
      return expr.text;
    case 'id':
      return expr.name;
    case 'mem':
      return `${exprWritten(expr.obj)}.${expr.prop}`;
    case 'other':
      return expr.text;
    default:
      return '';
  }
}

export interface EntryPoints {
  /** Message name → its route node key. */
  messages: Map<string, string>;
  commands: number;
}

/**
 * Adds a route node for each message handler and each command, with `handler` edges to the code that
 * answers it. `panelFiles` are files known to be on the panel side (the frontend), besides the senders.
 */
export function addEntryPoints(
  graph: ParserGraph,
  index: ProjectIndex,
  sends: MessageSends,
  manifest: ExtensionManifest | null,
  panelFiles: ReadonlySet<string>,
): EntryPoints {
  const result: EntryPoints = { messages: new Map(), commands: 0 };
  const panel = new Set([...panelFiles, ...sends.files]);
  const extensionSide = [...index.files.values()].filter((f) => f.language !== 'python' && !panel.has(f.path));

  // ---- message handlers ----
  const sent = new Set(sends.sends.flatMap((s) => (s.shape.k === 'name' ? [s.shape.value] : [])));
  const receives = extensionSide.some((f) => f.calls.some((c) => c.callee.k === 'mem' && c.callee.prop === 'onDidReceiveMessage'));
  const handlers = new Map<string, { file: string; line: number | null; text: string; targets: string[] }[]>();
  const add = (name: string, h: { file: string; line: number | null; text: string; targets: string[] }) => {
    const list = handlers.get(name) ?? [];
    list.push(h);
    handlers.set(name, list);
  };
  if (receives && sent.size) {
    const fields = new Set([...sends.fields, ...NAME_FIELDS]);
    for (const file of extensionSide) {
      // A table of handlers keyed by name: `{ 'map.getGraph': (p) => … }`. Every object-literal member
      // is a candidate; the table counts once names that are actually sent show it's a handler table.
      const tables = new Map<string, { fn: FunctionInfo; name: string; quoted: boolean }[]>();
      for (const fn of file.functions) {
        if (fn.classKey) continue; // class methods aren't a handler table; object-literal members are
        const m = /^(.+)\.(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|([A-Za-z_$][\w$]*))$/.exec(fn.key.replace(/~\d+$/, ''));
        if (!m || fn.anonymous) continue;
        const list = tables.get(m[1]) ?? [];
        list.push({ fn, name: m[2] ?? m[3] ?? m[4], quoted: m[4] === undefined });
        tables.set(m[1], list);
      }
      for (const entries of tables.values()) {
        const hits = entries.filter((e) => sent.has(e.name));
        // One stray match (`cache.get` when something sends `get`) isn't a table: two, or a quoted key, is.
        if (hits.length < 2 && !hits.some((e) => e.quoted)) continue;
        // The whole table: entries nothing sends show up as handlers no screen calls.
        for (const { fn, name } of entries) add(name, { file: file.path, line: fn.startLine, text: fn.signature, targets: [fileNodeKey(file.path, fn.key)] });
      }
      // `switch (msg.type) { case 'x': … }` and `if (msg.type === 'x') { … }`: every case of a switch
      // (or chain of ifs) on a message field, once one of its names is actually sent.
      const tests = (file.stringTests ?? []).filter((t) => t.subject.k === 'mem' && fields.has(t.subject.prop));
      const testGroups = new Map<string, typeof tests>();
      for (const t of tests) {
        const k = `${t.owner}|${exprWritten(t.subject)}`;
        testGroups.set(k, [...(testGroups.get(k) ?? []), t]);
      }
      for (const group of testGroups.values()) {
        if (!group.some((t) => sent.has(t.value))) continue;
        for (const test of group) {
          const owner = fileNodeKey(file.path, test.owner);
          const inside = graph.edges.filter((e) => e.from === owner && e.kind === 'call' && e.callLine !== null && e.callLine >= test.startLine && e.callLine <= test.endLine);
          const targets = [...new Set(inside.map((e) => e.to))];
          add(test.value, { file: file.path, line: test.startLine, text: `case '${test.value}':`, targets: targets.length ? targets : graph.nodes.has(owner) ? [owner] : [] });
        }
      }
    }
  }
  for (const [name, list] of handlers) {
    const key = `route:${MESSAGE_METHOD} ${name}`;
    const first = list[0];
    graph.nodes.set(key, entryNode(key, MESSAGE_METHOD, name, `${MESSAGE_METHOD} ${name}`, first.file, first.line,
      list.length > 1 ? `${first.text} (handled in ${list.length} places)` : first.text));
    let order = 0;
    for (const h of list) for (const t of h.targets) if (graph.nodes.has(t)) graph.edges.push(entryEdge(key, t, ++order, h.line, h.text));
    result.messages.set(name, key);
  }

  // ---- commands ----
  const titles = new Map((manifest?.commands ?? []).map((c) => [c.id, c]));
  for (const file of extensionSide) {
    for (const call of file.calls) {
      const fn = call.owner === MODULE_KEY ? null : index.fn(file.path, call.owner) ?? null;
      const v = index.valueOf(file.path, call.callee, fn);
      if (v.k !== 'pkg' || v.pkg !== 'vscode' || v.path.join('.') !== 'commands.registerCommand' && v.path.join('.') !== 'commands.registerTextEditorCommand') continue;
      const id = call.args[0]?.k === 'str' ? call.args[0].value : null;
      const target = call.args[1] ? callbackKey(index, file.path, call.args[1], fn) : null;
      if (!id || !target || !graph.nodes.has(target)) continue;
      const key = `route:${COMMAND_METHOD} ${id}`;
      if (graph.nodes.has(key)) continue;
      const listed = titles.get(id);
      const note = manifest && !listed ? ' (not listed in package.json)' : listed && !listed.palette ? ' (hidden from the command palette)' : '';
      graph.nodes.set(key, entryNode(key, COMMAND_METHOD, id, listed?.title ?? id, file.path, call.line, `registerCommand('${id}')${note}`));
      graph.edges.push(entryEdge(key, target, 1, call.line, call.text));
      result.commands++;
    }
  }
  return result;
}

function callbackKey(index: ProjectIndex, file: string, expr: Expr, fn: FunctionInfo | null): string | null {
  if (expr.k === 'fn') return fileNodeKey(file, expr.key);
  const v = index.valueOf(file, expr, fn);
  return v.k === 'fn' ? fileNodeKey(v.file, v.key) : null;
}

export function entryNode(key: string, method: string, path: string, name: string, file: string, line: number | null, signature: string): GraphNode {
  return {
    symbolKey: key,
    kind: 'route',
    name,
    filePath: file,
    httpMethod: method,
    routePath: path,
    routePathResolved: true,
    startLine: line,
    endLine: line,
    signature,
    params: null,
    returnsType: null,
    throws: null,
    isAsync: false,
    isExported: false,
    bodyHash: null,
    bodySig: null,
  };
}

export function entryEdge(from: string, to: string, order: number, line: number | null, text: string): GraphEdge {
  return { from, to, kind: 'handler', order, seq: 0, callLine: line, callText: text, args: [], fireAndForget: false, resolvedBy: 'parser' };
}

/** Reads a VS Code extension's commands from its package.json text. Null if it isn't an extension. */
export function parseExtensionManifest(text: string): ExtensionManifest | null {
  let pkg: {
    engines?: { vscode?: string };
    contributes?: { commands?: { command?: string; title?: string; category?: string }[]; menus?: { commandPalette?: { command?: string; when?: string }[] } };
  };
  try {
    pkg = JSON.parse(text);
  } catch {
    return null;
  }
  if (!pkg?.engines?.vscode) return null;
  const hidden = new Set((pkg.contributes?.menus?.commandPalette ?? []).filter((m) => m.when === 'false').map((m) => m.command));
  const commands = (pkg.contributes?.commands ?? [])
    .filter((c): c is { command: string; title?: string; category?: string } => typeof c.command === 'string')
    .map((c) => ({ id: c.command, title: c.category && c.title ? `${c.category}: ${c.title}` : c.title ?? c.command, palette: !hidden.has(c.command) }));
  return { commands };
}
