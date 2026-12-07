// SymbolParser for Python (spec Â§4, keys per Â§1a).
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
  type LocalBinding,
  type ParamInfo,
  type ParsedFile,
} from './types';

interface Ctx {
  owner: string;
  scope: string;
  fn: FunctionInfo | null;
  /** Set only directly inside a class body (methods are defined here). */
  classBody: ClassInfo | null;
  /** The class the current method belongs to, for `self.x = ...`. */
  cls: ClassInfo | null;
  topLevel: boolean;
}

export function extractPython(root: Node, path: string): ParsedFile {
  const file: ParsedFile = {
    path,
    language: 'python',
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
  const join = (scope: string, name: string) => (scope ? `${scope}.${name}` : name);

  const toExpr = (node: Node | null): Expr => {
    if (!node) return { k: 'other', text: '' };
    switch (node.type) {
      case 'identifier':
        return { k: 'id', name: node.text };
      case 'attribute':
        return {
          k: 'mem',
          obj: toExpr(node.childForFieldName('object')),
          prop: node.childForFieldName('attribute')?.text ?? '',
        };
      case 'call': {
        const { args, kwargs } = callArgs(node);
        return { k: 'call', callee: toExpr(node.childForFieldName('function')), args, kwargs, isNew: false };
      }
      case 'string':
        return pyString(node);
      case 'concatenated_string': {
        const parts = node.namedChildren.map(pyString);
        if (parts.every((p) => p.k === 'str')) return { k: 'str', value: parts.map((p) => (p as { value: string }).value).join('') };
        return { k: 'tpl', text: node.text, parts: [null] };
      }
      case 'await':
      case 'parenthesized_expression':
        return toExpr(node.namedChildren[0] ?? null);
      case 'list':
      case 'tuple':
        return { k: 'list', items: node.namedChildren.map(toExpr) };
      case 'dictionary':
        return { k: 'obj', members: node.namedChildren.map((p) => p.childForFieldName('key')?.text ?? '') };
      default:
        return { k: 'other', text: collapse(node.text, 80) };
    }
  };

  const callArgs = (call: Node): { args: Expr[]; kwargs: Record<string, Expr> } => {
    const args: Expr[] = [];
    const kwargs = dict<Expr>();
    const list = call.childForFieldName('arguments');
    for (const a of list?.namedChildren ?? []) {
      if (a.type === 'comment') continue;
      if (a.type === 'keyword_argument') {
        const name = a.childForFieldName('name')?.text;
        if (name) kwargs[name] = toExpr(a.childForFieldName('value'));
      } else args.push(toExpr(a));
    }
    return { args, kwargs };
  };

  const paramsOf = (fnNode: Node, isMethod: boolean): ParamInfo[] => {
    const params: ParamInfo[] = [];
    const list = fnNode.childForFieldName('parameters')?.namedChildren ?? [];
    list.forEach((p, i) => {
      let name = '';
      let type: Node | null = null;
      let value: Node | null = null;
      switch (p.type) {
        case 'identifier':
          name = p.text;
          break;
        case 'typed_parameter':
          name = p.namedChildren.find((c) => c.type === 'identifier')?.text
            ?? p.namedChildren[0]?.text ?? '';
          type = p.childForFieldName('type');
          break;
        case 'default_parameter':
          name = p.childForFieldName('name')?.text ?? '';
          value = p.childForFieldName('value');
          break;
        case 'typed_default_parameter':
          name = p.childForFieldName('name')?.text ?? '';
          type = p.childForFieldName('type');
          value = p.childForFieldName('value');
          break;
        case 'list_splat_pattern':
          name = `*${p.namedChildren[0]?.text ?? ''}`;
          break;
        case 'dictionary_splat_pattern':
          name = `**${p.namedChildren[0]?.text ?? ''}`;
          break;
        default:
          return; // `*` or `/` separators
      }
      if (isMethod && i === 0 && (name === 'self' || name === 'cls')) return;
      params.push({
        name,
        type: type ? simplePyType(type.text) : null,
        typeText: type ? collapse(type.text, 200) : null,
        default: value ? toExpr(value) : null,
        annotationCalls: type ? type.descendantsOfType('call').map(toExpr) : [],
      });
    });
    return params;
  };

  const handleFunction = (node: Node, ctx: Ctx, decorators: Expr[]) => {
    const nameNode = node.childForFieldName('name');
    const name = nameNode?.text ?? 'function';
    const isMethod = Boolean(ctx.classBody);
    const key = uniqueKey(join(ctx.scope, name));
    if (ctx.classBody) ctx.classBody.methods[name] ??= key;
    const body = node.childForFieldName('body');
    const returnType = node.childForFieldName('return_type');
    const tokens = tokensOf(node, docstringOf(body));
    const info: FunctionInfo = {
      key,
      name: join(ctx.scope, name),
      kind: isMethod ? 'method' : 'function',
      classKey: ctx.classBody?.key ?? null,
      parentKey: ctx.owner === MODULE_KEY ? null : ctx.owner,
      anonymous: null,
      pruneIfIsolated: isMethod && name === '__init__',
      startLine: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      nameColumn: (nameNode ?? node).startPosition.column,
      signature: collapse(body ? node.text.slice(0, body.startIndex - node.startIndex) : node.text, 300).replace(/:\s*$/, ''),
      params: paramsOf(node, isMethod),
      returnsType: returnType ? collapse(returnType.text, 200) : null,
      isAsync: node.children.some((c) => c.type === 'async'),
      isExported: !name.startsWith('_') && !ctx.scope.split('.').some((s) => s.startsWith('_')),
      throws: [],
      bodyHash: bodyHash(tokens),
      bodySig: bodySignature(tokens),
      decorators,
      locals: dict(),
    };
    file.functions.push(info);
    if (body) {
      visit(body, { owner: key, scope: key, fn: info, classBody: null, cls: ctx.classBody ?? ctx.cls, topLevel: false });
    }
  };

  const handleClass = (node: Node, ctx: Ctx) => {
    const name = node.childForFieldName('name')?.text ?? 'Class';
    const key = uniqueKey(join(ctx.scope, name));
    const supers = node.childForFieldName('superclasses');
    const baseNodes = (supers?.namedChildren ?? []).filter((c) => c.type === 'identifier' || c.type === 'attribute');
    const keywords = dict<Expr>();
    for (const c of supers?.namedChildren ?? []) {
      if (c.type !== 'keyword_argument') continue;
      const kw = c.childForFieldName('name')?.text;
      if (kw) keywords[kw] = toExpr(c.childForFieldName('value'));
    }
    const cls: ClassInfo = {
      key,
      name,
      bases: baseNodes.map((c) => c.text.split('.').pop() ?? c.text),
      methods: dict(),
      fields: dict(),
      line: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      baseExprs: baseNodes.map(toExpr),
      keywords,
      attrs: [],
    };
    file.classes.push(cls);
    const body = node.childForFieldName('body');
    if (body) visit(body, { ...ctx, scope: key, classBody: cls, cls, topLevel: false });
  };

  const handleAssignment = (node: Node, ctx: Ctx) => {
    const left = node.childForFieldName('left');
    const right = node.childForFieldName('right');
    const type = node.childForFieldName('type');
    const line = node.startPosition.row + 1;
    if (left?.type === 'identifier' && ctx.classBody) {
      ctx.classBody.attrs?.push({ name: left.text, annotation: type?.text ?? null, value: right ? toExpr(right) : null, line });
    }
    if (left?.type === 'identifier' && right?.type === 'subscript') {
      // Type alias: `SessionDep = Annotated[AsyncSession, Depends(get_db)]`. The type is the first
      // argument; the calls inside (the Depends) are kept so routes using the alias get the dependency.
      const binding: LocalBinding = { init: { k: 'list', items: right.descendantsOfType('call').map(toExpr) }, type: simplePyType(right.text), line };
      if (ctx.fn && !ctx.topLevel) ctx.fn.locals[left.text] ??= binding;
      else if (!ctx.classBody) file.bindings[left.text] = binding;
      return;
    }
    if (left?.type === 'identifier') {
      const binding: LocalBinding = { init: right ? toExpr(right) : null, type: type ? simplePyType(type.text) : null, line };
      if (ctx.classBody) ctx.classBody.fields[left.text] = { type: binding.type, init: binding.init };
      else if (ctx.fn && !ctx.topLevel) ctx.fn.locals[left.text] ??= binding;
      else file.bindings[left.text] = binding;
    } else if (left?.type === 'attribute' && ctx.cls && left.childForFieldName('object')?.text === 'self') {
      const field = left.childForFieldName('attribute')?.text ?? '';
      const init = right ? toExpr(right) : null;
      const paramType = init?.k === 'id' ? ctx.fn?.params.find((p) => p.name === init.name)?.type ?? null : null;
      const existing = ctx.cls.fields[field];
      if (!existing || (!existing.type && paramType)) ctx.cls.fields[field] = { type: paramType ?? (type ? simplePyType(type.text) : null), init };
    }
    if (right) visit(right, ctx);
  };

  const handleCall = (node: Node, ctx: Ctx) => {
    const fnNode = node.childForFieldName('function');
    const { args, kwargs } = callArgs(node);
    if (fnNode) {
      const parent = node.parent;
      const nameNode = fnNode.type === 'attribute' ? fnNode.childForFieldName('attribute') : fnNode;
      const call: CallSite = {
        owner: ctx.owner,
        line: node.startPosition.row + 1,
        column: (nameNode ?? node).startPosition.column,
        offset: node.startIndex,
        text: collapse(node.text, 200),
        callee: toExpr(fnNode),
        args,
        kwargs,
        isNew: false,
        awaited: parent?.type === 'await',
        discarded: parent?.type === 'expression_statement',
      };
      file.calls.push(call);
      visit(fnNode, ctx);
    }
    for (const a of node.childForFieldName('arguments')?.namedChildren ?? []) visit(a, ctx);
  };

  const handleImport = (node: Node) => {
    const line = node.startPosition.row + 1;
    if (node.type === 'import_statement') {
      for (const n of node.childrenForFieldName('name')) {
        if (n.type === 'aliased_import') {
          const source = n.childForFieldName('name')?.text ?? '';
          const alias = n.childForFieldName('alias')?.text ?? source;
          file.imports.push({ local: alias, source, imported: '*', line });
        } else {
          // `import a.b` binds `a`.
          const top = n.text.split('.')[0];
          file.imports.push({ local: top, source: top, imported: '*', line });
        }
      }
      return;
    }
    const source = node.childForFieldName('module_name')?.text ?? '';
    for (const n of node.childrenForFieldName('name')) {
      if (n.type === 'aliased_import') {
        const imported = n.childForFieldName('name')?.text ?? '';
        file.imports.push({ local: n.childForFieldName('alias')?.text ?? imported, source, imported, line });
      } else {
        file.imports.push({ local: n.text, source, imported: n.text, line });
      }
    }
  };

  const visit = (node: Node, ctx: Ctx): void => {
    switch (node.type) {
      case 'comment':
        return;
      case 'import_statement':
      case 'import_from_statement':
        handleImport(node);
        return;
      case 'decorated_definition': {
        const decorators = node.namedChildren
          .filter((c) => c.type === 'decorator')
          .map((d) => toExpr(d.namedChildren[0] ?? null));
        const def = node.childForFieldName('definition');
        if (def?.type === 'function_definition') handleFunction(def, ctx, decorators);
        else if (def?.type === 'class_definition') handleClass(def, ctx);
        return;
      }
      case 'function_definition':
        handleFunction(node, ctx, []);
        return;
      case 'class_definition':
        handleClass(node, ctx);
        return;
      case 'assignment':
        handleAssignment(node, ctx);
        return;
      case 'with_item': {
        const value = node.childForFieldName('value');
        if (value?.type === 'as_pattern') {
          const target = value.childForFieldName('alias')?.namedChildren[0];
          const source = value.namedChildren[0];
          if (target?.type === 'identifier' && source && ctx.fn) {
            ctx.fn.locals[target.text] ??= { init: toExpr(source), type: null, line: node.startPosition.row + 1 };
          }
          if (source) visit(source, ctx);
          return;
        }
        break;
      }
      case 'call':
        handleCall(node, ctx);
        return;
      case 'raise_statement': {
        const raised = node.namedChildren[0];
        const name = raised?.type === 'call' ? raised.childForFieldName('function')?.text : raised?.type === 'identifier' ? raised.text : null;
        if (name && ctx.fn && !ctx.fn.throws.includes(name)) ctx.fn.throws.push(name);
        break;
      }
      case 'lambda': {
        const body = node.childForFieldName('body');
        if (body) visit(body, ctx);
        return;
      }
    }
    for (const child of node.namedChildren) visit(child, ctx);
  };

  const moduleCtx: Ctx = { owner: MODULE_KEY, scope: '', fn: null, classBody: null, cls: null, topLevel: true };
  for (const child of root.namedChildren) {
    visit(child, moduleCtx);
    const def = child.type === 'decorated_definition' ? child.childForFieldName('definition') : child;
    if (!['function_definition', 'class_definition', 'import_statement', 'import_from_statement', 'comment'].includes(def?.type ?? '')) {
      moduleTokens.push(...tokensOf(child));
    }
  }
  if (file.calls.some((c) => c.owner === MODULE_KEY)) file.functions.push(moduleFunction(path, root, moduleTokens));
  return file;
}

function pyString(node: Node): Expr {
  const parts: (string | null)[] = [];
  for (const c of node.namedChildren) {
    if (c.type === 'string_content' || c.type === 'escape_sequence') parts.push(c.text);
    else if (c.type === 'interpolation') parts.push(null);
  }
  if (!parts.includes(null)) return { k: 'str', value: parts.join('') };
  return { k: 'tpl', text: node.text, parts };
}

/** The docstring of a function body, so editing it doesn't change body_hash. */
function docstringOf(body: Node | null): Node | null {
  const first = body?.namedChildren[0];
  if (first?.type === 'expression_statement' && first.namedChildren[0]?.type === 'string') return first;
  return null;
}

/**
 * `Optional[X]`, `X | None`, `Annotated[X, ...]` and `"X"` all give `X`. Dotted names stay dotted
 * (`httpx.AsyncClient`) so the resolver can follow the module. Containers (`list[X]`) give null.
 */
export function simplePyType(text: string): string | null {
  let t = text.trim().replace(/^["']|["']$/g, '');
  const wrapper = /^(?:typing\.)?(Optional|Annotated)\[(.*)\]$/s.exec(t);
  if (wrapper) t = splitTopLevel(wrapper[2])[0];
  const parts = t.split('|').map((p) => p.trim()).filter((p) => p && p !== 'None');
  if (parts.length !== 1) return null;
  return /^[\w.]+$/.test(parts[0]) ? parts[0] : null;
}

function splitTopLevel(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '[' || ch === '(') depth++;
    else if (ch === ']' || ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out;
}
