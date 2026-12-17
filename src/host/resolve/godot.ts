// Godot entry points: the functions the engine calls rather than the code. They become route nodes beside
// HTTP routes, so a game's flows start somewhere: `EVENT Game._process` (the engine's per-frame and
// lifecycle callbacks, and handlers connected to signals) and `RPC Game.request_move` (functions other
// players' machines call over the network). Nothing else is added: the arrows below them come from the
// ordinary call resolver.
import { fileNodeKey, type ParserGraph } from '../graph/model';
import { entryEdge, entryNode } from '../messages/entryPoints';
import type { ProjectIndex } from './project';

export const EVENT_METHOD = 'EVENT';
export const RPC_METHOD = 'RPC';

/** Functions Godot calls on its own. */
const ENGINE_CALLBACKS = new Set([
  '_init', '_ready', '_enter_tree', '_exit_tree', '_process', '_physics_process', '_input', '_unhandled_input',
  '_unhandled_key_input', '_shortcut_input', '_gui_input', '_draw', '_notification', '_integrate_forces', '_input_event',
]);

export function addGodotEntryPoints(graph: ParserGraph, index: ProjectIndex): number {
  const files = [...index.files.values()].filter((f) => f.language === 'gdscript');
  if (files.length === 0) return 0;
  const entries = new Map<string, { method: string; script: string; fn: string; file: string; line: number; text: string; target: string }>();
  const add = (method: string, file: string, scriptName: string, fnKey: string, line: number, text: string) => {
    const name = `${scriptName}.${fnKey.split('.').pop()!.replace(/~\d+$/, '')}`;
    const key = `route:${method} ${name}`;
    const target = fileNodeKey(file, fnKey);
    if (graph.nodes.has(target) && !entries.has(key)) entries.set(key, { method, script: scriptName, fn: name, file, line, text, target });
  };

  for (const file of files) {
    for (const fn of file.functions) {
      if (fn.anonymous || !fn.classKey) continue;
      const own = fn.key.split('.').pop()!.replace(/~\d+$/, '');
      const cls = index.cls(file.path, fn.classKey);
      const scriptName = cls?.name ?? fn.classKey;
      if (fn.decorators.some((d) => d.k === 'call' && d.callee.k === 'id' && d.callee.name === 'rpc')) {
        add(RPC_METHOD, file.path, scriptName, fn.key, fn.startLine, fn.signature);
      } else if (ENGINE_CALLBACKS.has(own)) {
        add(EVENT_METHOD, file.path, scriptName, fn.key, fn.startLine, fn.signature);
      }
    }
    // `button.pressed.connect(_on_pressed)`: the engine calls the handler when the signal fires.
    for (const call of file.calls) {
      if (call.callee.k !== 'mem' || call.callee.prop !== 'connect' || !call.args[0]) continue;
      const fn = call.owner === '<module>' ? null : index.fn(file.path, call.owner) ?? null;
      const handler = handlerOf(call.args[0]);
      const value = handler ? index.valueOf(file.path, handler, fn) : null;
      if (value?.k !== 'fn') continue;
      const target = index.fn(value.file, value.key);
      if (!target || target.anonymous || !target.classKey) continue;
      add(EVENT_METHOD, value.file, index.cls(value.file, target.classKey)?.name ?? target.classKey, value.key, target.startLine, target.signature);
    }
  }

  for (const [key, e] of entries) {
    graph.nodes.set(key, entryNode(key, e.method, e.fn, `${e.method} ${e.fn}`, e.file, e.line, e.text));
    graph.edges.push(entryEdge(key, e.target, 1, e.line, e.text));
  }
  return entries.size;
}

/** `_on_pressed.bind(id)` hands over `_on_pressed`. */
function handlerOf(arg: import('../parser/types').Expr): import('../parser/types').Expr | null {
  if (arg.k === 'call' && arg.callee.k === 'mem' && arg.callee.prop === 'bind') return arg.callee.obj;
  return arg.k === 'id' || arg.k === 'mem' ? arg : null;
}
