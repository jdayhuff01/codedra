// SymbolParser for GDScript, the language of Godot games (spec §4, keys per §1a).
//
// A .gd file is one class: the script itself. Its functions are methods of that class, keyed
// `ScriptName.method`, where ScriptName is the file's `class_name` or else its file name. Inner classes
// (`class Foo:`) are classes of their own. `class_name X` makes X a global name any script can use, and
// `const X = preload("res://…")` imports a script; the resolver follows both.
import type { Node } from 'web-tree-sitter';
import { bodyHash, bodySignature, tokensOf } from './fingerprint';
import { collapse, moduleFunction } from './jsExtractor';
import {
  MODULE_KEY,
  dict,
  type CallSite,
  type ClassInfo,
  type Expr,
  type FunctionInfo,
  type ParamInfo,
  type ParsedFile,
} from './types';

interface Ctx {
  /** Key of the function the code is in, or `<module>` for a script's own variable initialisers. */
  owner: string;
  fn: FunctionInfo | null;
  cls: ClassInfo;
}

/** The part of a .gd file's path that names the script: `scripts/world_map.gd` → `world_map`. */
export function scriptStem(path: string): string {
  return (path.split('/').pop() ?? path).replace(/\.gd$/i, '');
}

export function extractGdscript(root: Node, path: string): ParsedFile {
  const file: ParsedFile = {
    path,
    language: 'gdscript',
    functions: [],
    classes: [],
    imports: [],
    exports: dict(),
    exportStar: [],
    bindings: dict(),
    calls: [],
  };
  const usedKeys = new Map<string, number>();
  const moduleTokens: string[] = [];
  const uniqueKey = (key: string): string => {
    const n = (usedKeys.get(key) ?? 0) + 1;
    usedKeys.set(key, n);
    return n === 1 ? key : `${key}~${n}`;
  };

  const className = root.namedChildren.find((c) => c.type === 'class_name_statement')?.childForFieldName('name')?.text ?? null;
  const script: ClassInfo = {
    key: className ?? scriptStem(path),
    name: className ?? scriptStem(path),
    bases: [],
    methods: dict(),
    fields: dict(),
    line: 1,
    endLine: root.endPosition.row + 1,
    script: true,
    globalName: className,
  };
  usedKeys.set(script.key, 1);
  file.classes.push(script);

  /** A script or class this one extends: a name, or a path to another script. */
  const addBase = (cls: ClassInfo, node: Node) => {
    const target = node.namedChildren[0];
    if (!target) return;
    if (target.type === 'string') {
      const source = stringValue(target);
      const local = `__base${file.imports.length}`;
      file.imports.push({ local, source, imported: '*', line: node.startPosition.row + 1 });
      cls.bases.push(local);
    } else cls.bases.push(target.text.split('.')[0]);
  };

  // ---- expressions ----

  const toExpr = (node: Node | null): Expr => {
    if (!node) return { k: 'other', text: '' };
    switch (node.type) {
      case 'identifier':
        return node.text === 'self' ? { k: 'this' } : { k: 'id', name: node.text };
      case 'string':
        return { k: 'str', value: stringValue(node) };
      case 'attribute':
        return chain(node, null);
      case 'call':
        return callExpr(node, null);
      case 'array':
        return { k: 'list', items: node.namedChildren.map(toExpr) };
      case 'dictionary':
        return { k: 'obj', members: node.namedChildren.map((p) => p.childForFieldName('left')?.text ?? '') };
      case 'parenthesized_expression':
      case 'await_expression':
        return toExpr(node.namedChildren[0] ?? null);
      default:
        return { k: 'other', text: collapse(node.text, 80) };
    }
  };

  /** A plain call `name(args)`. With `ctx`, the call is recorded (and its arguments visited). */
  const callExpr = (node: Node, ctx: Ctx | null): Expr => {
    const fnNode = node.namedChildren[0];
    const callee = toExpr(fnNode ?? null);
    const argsNode = node.childForFieldName('arguments');
    const name = callee.k === 'id' ? callee.name : '';
    if (ctx) {
      const isLoad = name === 'preload' || name === 'load';
      const args = argExprs(argsNode, ctx, name || 'call');
      if (!isLoad && fnNode) record(ctx, node, fnNode, callee, args, node.parent, node);
      return { k: 'call', callee, args, kwargs: dict(), isNew: false };
    }
    return { k: 'call', callee, args: (argsNode?.namedChildren ?? []).map(toExpr), kwargs: dict(), isNew: false };
  };

  /**
   * `a.b.c(x).d(y)`: a base followed by names and calls. A call `.new(…)` is a construction, and
   * `.rpc(…)` / `.rpc_id(id, …)` call the method before them on another machine, so they stand for it.
   */
  const chain = (node: Node, ctx: Ctx | null): Expr => {
    const parts = node.namedChildren;
    let cur = parts[0]?.type === 'call' && ctx ? callExpr(parts[0], ctx) : toExpr(parts[0] ?? null);
    if (ctx && parts[0] && !['identifier', 'call'].includes(parts[0].type)) visit(parts[0], ctx);
    const lastCall = [...parts].reverse().find((p) => p.type === 'attribute_call') ?? null;
    for (const part of parts.slice(1)) {
      if (part.type === 'identifier') {
        cur = { k: 'mem', obj: cur, prop: part.text };
      } else if (part.type === 'attribute_call') {
        const name = part.namedChildren[0]?.text ?? '';
        const argsNode = part.childForFieldName('arguments');
        const rpc = name === 'rpc' || name === 'rpc_id';
        const construct = name === 'new';
        const callee: Expr = rpc || construct ? cur : { k: 'mem', obj: cur, prop: name };
        let args: Expr[];
        if (ctx) args = argExprs(argsNode, ctx, rpc ? name : construct ? 'new' : `${exprName(cur)}.${name}`);
        else args = (argsNode?.namedChildren ?? []).map(toExpr);
        if (name === 'rpc_id') args = args.slice(1);
        if (ctx) {
          const upto = { endIndex: part.endIndex, startIndex: node.startIndex, text: node.text.slice(0, part.endIndex - node.startIndex) };
          record(ctx, part, part.namedChildren[0] ?? part, callee, args, part === lastCall ? node.parent : null, node, upto, construct);
        }
        cur = { k: 'call', callee, args, kwargs: dict(), isNew: construct };
      } else {
        cur = { k: 'other', text: collapse(part.text, 40) };
        if (ctx) visit(part, ctx);
      }
    }
    return cur;
  };

  /** The arguments of a call. A `func(): …` becomes a function of its own, called by whatever receives it. */
  const argExprs = (argsNode: Node | null, ctx: Ctx, calleeName: string): Expr[] => {
    const out: Expr[] = [];
    (argsNode?.namedChildren ?? []).forEach((a, i) => {
      if (a.type === 'comment') return;
      if (a.type === 'lambda') {
        out.push(handleLambda(a, ctx, `${calleeName}.arg[${i}]`));
        return;
      }
      out.push(toExpr(a));
      visit(a, ctx);
    });
    return out;
  };

  const record = (
    ctx: Ctx,
    callNode: Node,
    nameNode: Node,
    callee: Expr,
    args: Expr[],
    parent: Node | null,
    whole: Node,
    upto?: { text: string },
    isNew = false,
  ) => {
    const call: CallSite = {
      owner: ctx.owner,
      line: callNode.startPosition.row + 1,
      column: nameNode.startPosition.column,
      offset: callNode.startIndex,
      text: collapse(upto?.text ?? whole.text, 200),
      callee,
      args,
      kwargs: dict(),
      isNew,
      awaited: parent?.type === 'await_expression',
      discarded: parent?.type === 'expression_statement',
    };
    file.calls.push(call);
  };

  // ---- definitions ----

  const paramsOf = (fnNode: Node): ParamInfo[] => {
    const params: ParamInfo[] = [];
    for (const p of fnNode.childForFieldName('parameters')?.namedChildren ?? []) {
      let name = '';
      let type: Node | null = null;
      let value: Node | null = null;
      switch (p.type) {
        case 'identifier':
          name = p.text;
          break;
        case 'typed_parameter':
          name = p.namedChildren[0]?.text ?? '';
          type = p.childForFieldName('type');
          break;
        case 'default_parameter':
          name = p.namedChildren[0]?.text ?? '';
          value = p.childForFieldName('value');
          break;
        case 'typed_default_parameter':
          name = p.namedChildren[0]?.text ?? '';
          type = p.childForFieldName('type');
          value = p.childForFieldName('value');
          break;
        default:
          continue;
      }
      const typeText = type && type.type !== 'inferred_type' ? collapse(type.text, 200) : null;
      params.push({
        name,
        type: typeText ? simpleGdType(typeText) : null,
        typeText,
        default: value ? toExpr(value) : null,
        annotationCalls: [],
      });
    }
    return params;
  };

  const handleFunction = (node: Node, ctx: Ctx, annotations: Expr[]) => {
    const nameNode = node.childForFieldName('name');
    const name = nameNode?.text ?? 'function';
    const key = uniqueKey(`${ctx.cls.key}.${name}`);
    ctx.cls.methods[name] ??= key;
    const body = node.childForFieldName('body');
    const returnType = node.childForFieldName('return_type');
    const tokens = tokensOf(node);
    const info: FunctionInfo = {
      key,
      name: `${ctx.cls.name}.${name}`,
      kind: 'method',
      classKey: ctx.cls.key,
      parentKey: null,
      anonymous: null,
      pruneIfIsolated: name === '_init',
      startLine: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      nameColumn: (nameNode ?? node).startPosition.column,
      signature: collapse(body ? node.text.slice(0, body.startIndex - node.startIndex) : node.text, 300).replace(/:\s*$/, ''),
      params: paramsOf(node),
      returnsType: returnType && returnType.type !== 'inferred_type' ? collapse(returnType.text, 200) : null,
      isAsync: body ? body.descendantsOfType('await_expression').length > 0 : false,
      isExported: !name.startsWith('_'),
      throws: [],
      bodyHash: bodyHash(tokens),
      bodySig: bodySignature(tokens),
      decorators: annotations,
      locals: dict(),
    };
    file.functions.push(info);
    if (body) visit(body, { owner: key, fn: info, cls: ctx.cls });
  };

  const handleLambda = (node: Node, ctx: Ctx, name: string): Expr => {
    const key = uniqueKey(`${ctx.owner}/${name}`);
    const body = node.childForFieldName('body');
    const tokens = tokensOf(node);
    const info: FunctionInfo = {
      key,
      name: key,
      kind: 'function',
      classKey: ctx.cls.key,
      parentKey: ctx.owner === MODULE_KEY ? null : ctx.owner,
      anonymous: 'callback',
      pruneIfIsolated: true,
      startLine: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      nameColumn: node.startPosition.column,
      signature: 'func' + collapse(node.text.slice(4, 80), 70),
      params: paramsOf(node),
      returnsType: null,
      isAsync: body ? body.descendantsOfType('await_expression').length > 0 : false,
      isExported: false,
      throws: [],
      bodyHash: bodyHash(tokens),
      bodySig: bodySignature(tokens),
      decorators: [],
      locals: dict(),
    };
    file.functions.push(info);
    if (body) visit(body, { owner: key, fn: info, cls: ctx.cls });
    return { k: 'fn', key };
  };

  const handleClass = (node: Node, ctx: Ctx) => {
    const name = node.childForFieldName('name')?.text ?? 'Class';
    const cls: ClassInfo = {
      key: uniqueKey(name),
      name,
      bases: [],
      methods: dict(),
      fields: dict(),
      line: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
    };
    const extendsNode = node.namedChildren.find((c) => c.type === 'extends_statement');
    if (extendsNode) addBase(cls, extendsNode);
    file.classes.push(cls);
    const body = node.namedChildren.find((c) => c.type === 'class_body');
    if (body) visitMembers(body, { owner: ctx.owner, fn: null, cls });
  };

  /** `var` and `const`: a script variable, or a local. A `preload` constant imports the script. */
  const handleVariable = (node: Node, ctx: Ctx) => {
    const name = node.childForFieldName('name')?.text;
    const value = node.childForFieldName('value');
    const typeNode = node.childForFieldName('type');
    const line = node.startPosition.row + 1;
    if (!name) return;
    const type = typeNode && typeNode.type !== 'inferred_type' ? simpleGdType(typeNode.text) : null;
    const preloaded = value?.type === 'call' && value.namedChildren[0]?.text === 'preload' ? preloadPath(value) : null;
    if (preloaded && !ctx.fn) {
      file.imports.push({ local: name, source: preloaded, imported: '*', line });
      return;
    }
    const init = value ? toExpr(value) : null;
    if (ctx.fn) ctx.fn.locals[name] ??= { init, type, line };
    else {
      file.bindings[name] = { init, type, line };
      ctx.cls.fields[name] = { type, init };
    }
    if (value) visit(value, ctx);
  };

  const visit = (node: Node, ctx: Ctx): void => {
    switch (node.type) {
      case 'comment':
        return;
      case 'variable_statement':
      case 'const_statement':
        handleVariable(node, ctx);
        return;
      case 'call':
        callExpr(node, ctx);
        return;
      case 'attribute':
        chain(node, ctx);
        return;
      case 'lambda':
        handleLambda(node, ctx, 'lambda.arg[0]');
        return;
      case 'function_definition':
        handleFunction(node, ctx, []);
        return;
      case 'class_definition':
        handleClass(node, ctx);
        return;
    }
    for (const child of node.namedChildren) visit(child, ctx);
  };

  /** The top level of a script or class body: annotations go with the function that follows them. */
  const visitMembers = (parent: Node, ctx: Ctx) => {
    let annotations: Expr[] = [];
    for (const child of parent.namedChildren) {
      if (child.type === 'annotation') {
        annotations.push(annotationExpr(child));
        continue;
      }
      if (child.type === 'function_definition') handleFunction(child, ctx, annotations);
      else {
        visit(child, ctx);
        if (!['class_definition', 'comment', 'class_name_statement', 'extends_statement', 'signal_statement', 'enum_definition'].includes(child.type) &&
            ctx.cls === script && !isDeclaration(child)) {
          moduleTokens.push(...tokensOf(child));
        }
      }
      annotations = [];
    }
  };

  const annotationExpr = (node: Node): Expr => {
    const name = node.namedChildren[0]?.text ?? '';
    const argsNode = node.childForFieldName('arguments') ?? node.namedChildren.find((c) => c.type === 'arguments') ?? null;
    return {
      k: 'call',
      callee: { k: 'id', name },
      args: (argsNode?.namedChildren ?? []).map(toExpr),
      kwargs: dict(),
      isNew: false,
    };
  };

  const extendsNode = root.namedChildren.find((c) => c.type === 'extends_statement');
  if (extendsNode) addBase(script, extendsNode);
  visitMembers(root, { owner: MODULE_KEY, fn: null, cls: script });
  if (file.calls.some((c) => c.owner === MODULE_KEY)) file.functions.push(moduleFunction(path, root, moduleTokens));
  return file;
}

/** A variable declaration with no code of its own to run (no initialiser, or a constant value). */
function isDeclaration(node: Node): boolean {
  return (node.type === 'variable_statement' || node.type === 'const_statement') && node.descendantsOfType('call').length === 0;
}

/** The text of a string literal, without quotes (and without the `&` or `^` of a StringName or NodePath). */
function stringValue(node: Node): string {
  const text = node.text.replace(/^[&^]/, '');
  const m = /^("""|'''|"|')([\s\S]*?)\1$/.exec(text);
  return m ? m[2] : text;
}

function preloadPath(call: Node): string | null {
  const arg = call.childForFieldName('arguments')?.namedChildren[0] ?? call.namedChildren[1]?.namedChildren[0];
  return arg?.type === 'string' ? stringValue(arg) : null;
}

/** The main type name of an annotation: `WorldMap` stays, `Array[Player]` and `Vector2i | null` give null. */
export function simpleGdType(text: string): string | null {
  const t = text.trim();
  return /^[A-Za-z_][\w.]*$/.test(t) ? t : null;
}

function exprName(e: Expr): string {
  return e.k === 'id' ? e.name : e.k === 'mem' ? `${exprName(e.obj)}.${e.prop}` : e.k === 'this' ? 'self' : 'call';
}
