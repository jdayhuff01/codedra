// SymbolParser for JavaScript and TypeScript (spec Â§4, keys per Â§1a).
import type { Node } from 'web-tree-sitter';
import { bodyHash, bodySignature, tokensOf } from './fingerprint';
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

export const HTTP_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'options', 'head']);

/** Callbacks passed to these run inline, so their calls belong to the enclosing function instead of a node. */
const INLINE_CALLBACK_METHODS = new Set([
  'map', 'filter', 'reduce', 'reduceRight', 'forEach', 'find', 'findIndex', 'findLast', 'findLastIndex',
  'some', 'every', 'sort', 'flatMap', 'then', 'catch', 'finally', 'replace', 'replaceAll',
]);
const INLINE_CALLBACK_FUNCTIONS = new Set([
  'useEffect', 'useLayoutEffect', 'useCallback', 'useMemo', 'describe', 'it', 'test',
  'beforeEach', 'afterEach', 'beforeAll', 'afterAll',
]);

const FUNCTION_NODES = new Set(['arrow_function', 'function_expression', 'function', 'generator_function']);
const SKIPPED_DECLARATIONS = new Set([
  'interface_declaration', 'type_alias_declaration', 'enum_declaration', 'function_signature',
  'ambient_declaration', 'module', 'internal_module',
]);
const WRAPPERS = new Set([
  'parenthesized_expression', 'as_expression', 'satisfies_expression', 'non_null_expression', 'type_assertion',
]);

interface Ctx {
  /** Function that calls are attributed to. */
  owner: string;
  /** Key prefix for named things declared here ('' at the top level). */
  scope: string;
  fn: FunctionInfo | null;
  cls: ClassInfo | null;
  topLevel: boolean;
}

export function extractJs(root: Node, path: string, language: 'javascript' | 'typescript'): ParsedFile {
  const file: ParsedFile = {
    path,
    language,
    functions: [],
    classes: [],
    imports: [],
    exports: dict(),
    exportStar: [],
    bindings: dict(),
    calls: [],
  };
  const usedKeys = new Map<string, number>();
  /** tree-sitter node id â†’ function key, for inline functions that became nodes. */
  const fnKeys = new Map<number, string>();
  const exportedLocals = new Set<string>();
  const moduleTokens: string[] = [];

  const uniqueKey = (key: string): string => {
    const n = (usedKeys.get(key) ?? 0) + 1;
    usedKeys.set(key, n);
    return n === 1 ? key : `${key}~${n}`;
  };
  const join = (scope: string, name: string) => (scope ? `${scope}.${name}` : name);

  // ---- expressions ----

  const toExpr = (node: Node | null): Expr => {
    if (!node) return { k: 'other', text: '' };
    switch (node.type) {
      case 'identifier':
      case 'property_identifier':
      case 'shorthand_property_identifier':
      case 'type_identifier':
        return { k: 'id', name: node.text };
      case 'this':
        return { k: 'this' };
      case 'member_expression': {
        const prop = node.childForFieldName('property');
        return { k: 'mem', obj: toExpr(node.childForFieldName('object')), prop: prop?.text ?? '' };
      }
      case 'call_expression':
      case 'new_expression': {
        const isNew = node.type === 'new_expression';
        const args = node.childForFieldName('arguments');
        return {
          k: 'call',
          callee: toExpr(node.childForFieldName(isNew ? 'constructor' : 'function')),
          args: args ? args.namedChildren.filter((a) => a.type !== 'comment').map(toExpr) : [],
          kwargs: dict(),
          isNew,
        };
      }
      case 'string':
        return { k: 'str', value: stringValue(node) };
      case 'template_string':
        return templateExpr(node);
      case 'await_expression':
        return toExpr(node.namedChildren[0] ?? null);
      case 'object':
        return { k: 'obj', members: objectKeys(node) };
      case 'array':
        return { k: 'list', items: node.namedChildren.map(toExpr) };
      default:
        if (WRAPPERS.has(node.type)) return toExpr(node.namedChildren[0] ?? null);
        if (FUNCTION_NODES.has(node.type)) {
          const key = fnKeys.get(node.id);
          return key ? { k: 'fn', key } : { k: 'other', text: 'function' };
        }
        return { k: 'other', text: collapse(node.text, 80) };
    }
  };

  // ---- functions ----

  const makeFunction = (
    node: Node,
    key: string,
    name: string,
    ctx: Ctx,
    opts: Partial<Pick<FunctionInfo, 'kind' | 'classKey' | 'anonymous' | 'pruneIfIsolated'>> & { nameNode?: Node | null },
  ): FunctionInfo => {
    const body = node.childForFieldName('body');
    const params = paramsOf(node);
    const returnType = node.childForFieldName('return_type');
    const tokens = tokensOf(node);
    const info: FunctionInfo = {
      key,
      name,
      kind: opts.kind ?? 'function',
      classKey: opts.classKey ?? null,
      parentKey: ctx.owner === MODULE_KEY ? null : ctx.owner,
      anonymous: opts.anonymous ?? null,
      pruneIfIsolated: opts.pruneIfIsolated ?? false,
      startLine: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      nameColumn: (opts.nameNode ?? node).startPosition.column,
      signature: collapse(body ? node.text.slice(0, body.startIndex - node.startIndex) : node.text, 300).replace(/\s*(=>|\{)?\s*$/, ''),
      params,
      returnsType: returnType ? typeText(returnType) : null,
      isAsync: node.children.some((c) => c.type === 'async'),
      isExported: false,
      throws: [],
      bodyHash: bodyHash(tokens),
      bodySig: bodySignature(tokens),
      decorators: [],
      locals: dict(),
    };
    file.functions.push(info);
    const inner: Ctx = { owner: key, scope: key, fn: info, cls: ctx.cls, topLevel: false };
    for (const p of node.childForFieldName('parameters')?.namedChildren ?? []) visitParamDefaults(p, inner);
    if (body) visit(body, inner);
    return info;
  };

  const visitParamDefaults = (param: Node, ctx: Ctx) => {
    const value = param.childForFieldName('value') ?? (param.type === 'assignment_pattern' ? param.childForFieldName('right') : null);
    if (value) visit(value, ctx);
  };

  const paramsOf = (node: Node): ParamInfo[] => {
    const list = node.childForFieldName('parameters');
    const single = node.childForFieldName('parameter'); // `x => ...`
    const params: ParamInfo[] = [];
    if (single) params.push({ name: single.text, type: null, typeText: null, default: null, annotationCalls: [] });
    for (const p of list?.namedChildren ?? []) {
      if (p.type === 'comment') continue;
      let nameNode: Node | null = p;
      let typeNode: Node | null = null;
      let value: Node | null = null;
      if (p.type === 'required_parameter' || p.type === 'optional_parameter') {
        nameNode = p.childForFieldName('pattern');
        typeNode = p.childForFieldName('type');
        value = p.childForFieldName('value');
      } else if (p.type === 'assignment_pattern') {
        nameNode = p.childForFieldName('left');
        value = p.childForFieldName('right');
      }
      if (nameNode?.type === 'rest_pattern') nameNode = nameNode.namedChildren[0] ?? nameNode;
      params.push({
        name: nameNode?.text ?? p.text,
        type: typeNode ? simpleType(typeNode) : null,
        typeText: typeNode ? typeText(typeNode) : null,
        default: value ? toExpr(value) : null,
        annotationCalls: [],
      });
    }
    return params;
  };

  /** Decides whether an inline function passed as an argument becomes its own node, and its key. */
  const callbackKey = (call: Node, argIndex: number, ctx: Ctx): { key: string; anonymous: 'route' | 'callback' } | null => {
    const fn = call.childForFieldName('function') ?? call.childForFieldName('constructor');
    if (!fn) return null;
    if (call.type === 'new_expression') return null; // new Promise((resolve) => ...) runs inline
    if (fn.type === 'identifier' && INLINE_CALLBACK_FUNCTIONS.has(fn.text)) return null;
    if (fn.type === 'member_expression') {
      const prop = fn.childForFieldName('property')?.text ?? '';
      if (INLINE_CALLBACK_METHODS.has(prop)) return null;
      const route = routeRegistration(call);
      if (route && argIndex >= route.firstHandler) {
        return { key: `route(${route.method} ${route.path}).handler[${argIndex - route.firstHandler}]`, anonymous: 'route' };
      }
    }
    const scope = ctx.owner === MODULE_KEY ? '' : `${ctx.owner}/`;
    return { key: `${scope}${calleeLabel(fn)}.arg[${argIndex}]`, anonymous: 'callback' };
  };

  // ---- statements ----

  const visit = (node: Node, ctx: Ctx): void => {
    switch (node.type) {
      case 'comment':
        return;
      case 'import_statement':
        handleImport(node);
        return;
      case 'export_statement':
        handleExport(node, ctx);
        return;
      case 'function_declaration':
      case 'generator_function_declaration': {
        const nameNode = node.childForFieldName('name');
        const name = nameNode?.text ?? 'default';
        makeFunction(node, uniqueKey(join(ctx.scope, name)), join(ctx.scope, name), ctx, { nameNode });
        return;
      }
      case 'class_declaration':
      case 'abstract_class_declaration':
      case 'class':
        handleClass(node, node.childForFieldName('name')?.text ?? 'default', ctx);
        return;
      case 'lexical_declaration':
      case 'variable_declaration':
        for (const d of node.namedChildren) if (d.type === 'variable_declarator') handleDeclarator(d, ctx);
        return;
      case 'expression_statement': {
        const expr = node.namedChildren[0];
        if (expr?.type === 'assignment_expression' && handleAssignment(expr, ctx)) return;
        break;
      }
      case 'call_expression':
      case 'new_expression':
        handleCall(node, ctx);
        return;
      case 'throw_statement': {
        const thrown = node.namedChildren[0];
        const name = thrown ? thrownName(thrown) : null;
        if (name && ctx.fn && !ctx.fn.throws.includes(name)) ctx.fn.throws.push(name);
        break;
      }
      default:
        if (SKIPPED_DECLARATIONS.has(node.type)) return;
    }
    for (const child of node.namedChildren) visit(child, ctx);
  };

  const handleImport = (node: Node) => {
    const source = stringValue(node.childForFieldName('source'));
    const line = node.startPosition.row + 1;
    const clause = node.namedChildren.find((c) => c.type === 'import_clause');
    if (!clause) return; // `import './side-effect'`
    for (const part of clause.namedChildren) {
      if (part.type === 'identifier') file.imports.push({ local: part.text, source, imported: 'default', line });
      else if (part.type === 'namespace_import') {
        const local = part.namedChildren[0]?.text;
        if (local) file.imports.push({ local, source, imported: '*', line });
      } else if (part.type === 'named_imports') {
        for (const spec of part.namedChildren) {
          if (spec.type !== 'import_specifier') continue;
          const name = spec.childForFieldName('name')?.text ?? '';
          const alias = spec.childForFieldName('alias')?.text;
          file.imports.push({ local: alias ?? name, source, imported: name, line });
        }
      }
    }
  };

  const handleExport = (node: Node, ctx: Ctx) => {
    const sourceNode = node.childForFieldName('source');
    const source = sourceNode ? stringValue(sourceNode) : null;
    const declaration = node.childForFieldName('declaration');
    const value = node.childForFieldName('value');
    const clause = node.namedChildren.find((c) => c.type === 'export_clause');
    const isDefault = node.children.some((c) => c.type === 'default');

    if (declaration) {
      for (const name of declaredNames(declaration)) {
        file.exports[isDefault ? 'default' : name] = { local: name };
        exportedLocals.add(name);
      }
      visit(declaration, ctx);
      return;
    }
    if (value) {
      if (value.type === 'identifier') {
        file.exports.default = { local: value.text };
        exportedLocals.add(value.text);
      } else if (FUNCTION_NODES.has(value.type)) {
        makeFunction(value, uniqueKey('default'), 'default', ctx, {});
        file.exports.default = { local: 'default' };
        exportedLocals.add('default');
      } else if (value.type === 'class') {
        handleClass(value, value.childForFieldName('name')?.text ?? 'default', ctx);
        file.exports.default = { local: value.childForFieldName('name')?.text ?? 'default' };
      } else {
        file.bindings.default = { init: toExpr(value), type: null, line: value.startPosition.row + 1 };
        file.exports.default = { local: 'default' };
        visit(value, ctx);
      }
      return;
    }
    if (clause) {
      for (const spec of clause.namedChildren) {
        if (spec.type !== 'export_specifier') continue;
        const name = spec.childForFieldName('name')?.text ?? '';
        const alias = spec.childForFieldName('alias')?.text ?? name;
        if (source) file.exports[alias] = { from: source, imported: name };
        else {
          file.exports[alias] = { local: name };
          exportedLocals.add(name);
        }
      }
      return;
    }
    const namespace = node.namedChildren.find((c) => c.type === 'namespace_export');
    if (source && namespace) file.exports[namespace.namedChildren[0]?.text ?? '*'] = { from: source, imported: '*' };
    else if (source) file.exportStar.push(source);
  };

  const handleClass = (node: Node, name: string, ctx: Ctx) => {
    const classKey = uniqueKey(join(ctx.scope, name));
    const heritage = node.namedChildren.find((c) => c.type === 'class_heritage');
    const bases = heritage
      ? heritage.descendantsOfType(['identifier', 'type_identifier']).slice(0, 3).map((n) => n.text)
      : [];
    const cls: ClassInfo = { key: classKey, name, bases, methods: dict(), fields: dict(), line: node.startPosition.row + 1 };
    file.classes.push(cls);
    const classCtx: Ctx = { ...ctx, scope: classKey, cls, topLevel: false };
    const body = node.childForFieldName('body');
    for (const member of body?.namedChildren ?? []) {
      if (member.type === 'method_definition') {
        const nameNode = member.childForFieldName('name');
        const methodName = nameNode?.text ?? 'method';
        const isConstructor = methodName === 'constructor';
        const key = uniqueKey(join(classKey, methodName));
        cls.methods[methodName] ??= key;
        if (isConstructor) {
          for (const p of member.childForFieldName('parameters')?.namedChildren ?? []) {
            // `constructor(private readonly repo: OrderRepository)` declares a field.
            const isProperty = p.namedChildren.some((c) => c.type === 'accessibility_modifier' || c.type === 'override_modifier')
              || p.children.some((c) => c.type === 'readonly');
            const pattern = p.childForFieldName('pattern');
            const type = p.childForFieldName('type');
            if (isProperty && pattern) cls.fields[pattern.text] = { type: type ? simpleType(type) : null, init: null };
          }
        }
        makeFunction(member, key, `${name}.${methodName}`, classCtx, {
          kind: 'method',
          classKey,
          nameNode,
          pruneIfIsolated: isConstructor,
        });
      } else if (member.type === 'public_field_definition' || member.type === 'field_definition') {
        const fieldName = member.childForFieldName('name')?.text ?? member.childForFieldName('property')?.text;
        const value = member.childForFieldName('value');
        const type = member.childForFieldName('type');
        if (!fieldName) continue;
        if (value && FUNCTION_NODES.has(value.type)) {
          const key = uniqueKey(join(classKey, fieldName));
          cls.methods[fieldName] ??= key;
          makeFunction(value, key, `${name}.${fieldName}`, classCtx, { kind: 'method', classKey, nameNode: member });
        } else {
          cls.fields[fieldName] = { type: type ? simpleType(type) : null, init: value ? toExpr(value) : null };
          if (value) visit(value, { ...classCtx, owner: ctx.owner });
        }
      }
    }
  };

  const handleDeclarator = (decl: Node, ctx: Ctx) => {
    const nameNode = decl.childForFieldName('name');
    let value = decl.childForFieldName('value');
    while (value && WRAPPERS.has(value.type)) value = value.namedChildren[0] ?? null;
    const typeNode = decl.childForFieldName('type');
    const line = decl.startPosition.row + 1;
    if (!nameNode) return;

    if (nameNode.type === 'object_pattern' && value && isRequire(value)) {
      const source = stringValue(value.childForFieldName('arguments')?.namedChildren[0] ?? null);
      for (const prop of nameNode.namedChildren) {
        if (prop.type === 'shorthand_property_identifier_pattern') file.imports.push({ local: prop.text, source, imported: prop.text, line });
        else if (prop.type === 'pair_pattern') {
          const imported = prop.childForFieldName('key')?.text ?? '';
          const local = prop.childForFieldName('value')?.text ?? imported;
          file.imports.push({ local, source, imported, line });
        }
      }
      return;
    }
    if (nameNode.type !== 'identifier') {
      if (value) visit(value, ctx);
      return;
    }
    const name = nameNode.text;
    if (value && isRequire(value)) {
      file.imports.push({ local: name, source: stringValue(value.childForFieldName('arguments')?.namedChildren[0] ?? null), imported: '*', line });
      return;
    }
    if (value && FUNCTION_NODES.has(value.type)) {
      makeFunction(value, uniqueKey(join(ctx.scope, name)), join(ctx.scope, name), ctx, { nameNode });
      return;
    }
    if (value && (value.type === 'class')) {
      handleClass(value, name, ctx);
      return;
    }
    const binding: LocalBinding = { init: value ? toExpr(value) : null, type: typeNode ? simpleType(typeNode) : null, line };
    if (ctx.fn && !ctx.topLevel) ctx.fn.locals[name] ??= binding;
    else file.bindings[name] = binding;
    if (value?.type === 'object') handleObjectMembers(value, join(ctx.scope, name), ctx);
    else if (value) visit(value, ctx);
  };

  /** Methods and function-valued properties of an object literal become nodes keyed `var.prop`. */
  const handleObjectMembers = (obj: Node, prefix: string, ctx: Ctx) => {
    for (const member of obj.namedChildren) {
      if (member.type === 'method_definition') {
        const nameNode = member.childForFieldName('name');
        makeFunction(member, uniqueKey(`${prefix}.${nameNode?.text}`), `${prefix}.${nameNode?.text}`, ctx, {
          kind: 'method',
          nameNode,
        });
      } else if (member.type === 'pair') {
        const keyNode = member.childForFieldName('key');
        const val = member.childForFieldName('value');
        if (val && FUNCTION_NODES.has(val.type)) {
          makeFunction(val, uniqueKey(`${prefix}.${keyNode?.text}`), `${prefix}.${keyNode?.text}`, ctx, {
            kind: 'method',
            nameNode: keyNode,
          });
        } else if (val) visit(val, ctx);
      }
    }
  };

  /** module.exports, exports.x, this.x and obj.x assignments. Returns true if fully handled. */
  const handleAssignment = (node: Node, ctx: Ctx): boolean => {
    const left = node.childForFieldName('left');
    let right = node.childForFieldName('right');
    while (right && WRAPPERS.has(right.type)) right = right.namedChildren[0] ?? null;
    if (!left || !right || left.type !== 'member_expression') return false;
    const target = left.text.replace(/\s+/g, '');
    const prop = left.childForFieldName('property')?.text ?? '';
    const objText = left.childForFieldName('object')?.text.replace(/\s+/g, '') ?? '';

    if (target === 'module.exports') {
      if (right.type === 'identifier') file.exports.default = { local: right.text };
      else if (right.type === 'object') {
        for (const member of right.namedChildren) {
          if (member.type === 'shorthand_property_identifier') {
            file.exports[member.text] = { local: member.text };
            exportedLocals.add(member.text);
          } else if (member.type === 'pair') {
            const key = member.childForFieldName('key')?.text ?? '';
            const val = member.childForFieldName('value');
            if (val?.type === 'identifier') {
              file.exports[key] = { local: val.text };
              exportedLocals.add(val.text);
            } else if (val && FUNCTION_NODES.has(val.type)) {
              makeFunction(val, uniqueKey(key), key, ctx, { nameNode: member });
              file.exports[key] = { local: key };
              exportedLocals.add(key);
            } else if (val) visit(val, ctx);
          } else if (member.type === 'method_definition') {
            const key = member.childForFieldName('name')?.text ?? '';
            makeFunction(member, uniqueKey(key), key, ctx, { nameNode: member.childForFieldName('name') });
            file.exports[key] = { local: key };
            exportedLocals.add(key);
          }
        }
      } else if (FUNCTION_NODES.has(right.type)) {
        makeFunction(right, uniqueKey('default'), 'default', ctx, {});
        file.exports.default = { local: 'default' };
        exportedLocals.add('default');
      } else {
        file.bindings.default = { init: toExpr(right), type: null, line: node.startPosition.row + 1 };
        file.exports.default = { local: 'default' };
        visit(right, ctx);
      }
      return true;
    }
    if (objText === 'exports' || objText === 'module.exports') {
      if (right.type === 'identifier') file.exports[prop] = { local: right.text };
      else if (FUNCTION_NODES.has(right.type)) {
        makeFunction(right, uniqueKey(prop), prop, ctx, { nameNode: left });
        file.exports[prop] = { local: prop };
      } else {
        file.bindings[prop] = { init: toExpr(right), type: null, line: node.startPosition.row + 1 };
        file.exports[prop] = { local: prop };
        visit(right, ctx);
      }
      exportedLocals.add(prop);
      return true;
    }
    if (objText === 'this' && ctx.cls) {
      const init = toExpr(right);
      const paramType = init.k === 'id' ? ctx.fn?.params.find((p) => p.name === init.name)?.type ?? null : null;
      ctx.cls.fields[prop] ??= { type: paramType, init };
      if (FUNCTION_NODES.has(right.type)) {
        const key = uniqueKey(join(ctx.cls.key, prop));
        ctx.cls.methods[prop] ??= key;
        makeFunction(right, key, `${ctx.cls.name}.${prop}`, ctx, { kind: 'method', classKey: ctx.cls.key, nameNode: left });
        return true;
      }
      return false;
    }
    if (FUNCTION_NODES.has(right.type) && /^[\w$.]+$/.test(target)) {
      makeFunction(right, uniqueKey(join(ctx.scope, target)), join(ctx.scope, target), ctx, { nameNode: left });
      return true;
    }
    return false;
  };

  const handleCall = (node: Node, ctx: Ctx) => {
    const isNew = node.type === 'new_expression';
    const fnNode = node.childForFieldName(isNew ? 'constructor' : 'function');
    const argsNode = node.childForFieldName('arguments');
    if (!isNew && fnNode && (fnNode.text === 'require' || fnNode.type === 'import')) return;

    // Inline functions passed as arguments: decide node or inline first, so toExpr can refer to them.
    const args = argsNode?.namedChildren.filter((a) => a.type !== 'comment') ?? [];
    args.forEach((arg, i) => {
      if (!FUNCTION_NODES.has(arg.type)) return;
      const decided = callbackKey(node, i, ctx);
      if (!decided) return;
      const key = uniqueKey(decided.key);
      fnKeys.set(arg.id, key);
      makeFunction(arg, key, key, ctx, {
        anonymous: decided.anonymous,
        pruneIfIsolated: decided.anonymous === 'callback',
      });
    });

    if (fnNode && fnNode.type !== 'super') {
      const parent = node.parent;
      const awaited = parent?.type === 'await_expression';
      const voided = parent?.type === 'unary_expression' && parent.children[0]?.text === 'void';
      const statementParent = voided ? parent?.parent : parent;
      const nameNode = fnNode.type === 'member_expression' ? fnNode.childForFieldName('property') : fnNode;
      const call: CallSite = {
        owner: ctx.owner,
        line: node.startPosition.row + 1,
        column: (nameNode ?? node).startPosition.column,
        offset: node.startIndex,
        text: collapse(node.text, 200),
        callee: toExpr(fnNode),
        args: args.map(toExpr),
        kwargs: dict(),
        isNew,
        awaited,
        discarded: statementParent?.type === 'expression_statement',
      };
      file.calls.push(call);
    }

    // Nested calls in the callee (a.b().c()) and in arguments.
    if (fnNode) visit(fnNode, ctx);
    for (const arg of args) {
      if (fnKeys.has(arg.id)) continue; // already visited as its own node
      if (FUNCTION_NODES.has(arg.type)) {
        // Inline callback (map, then, ...): its calls belong to the enclosing function.
        for (const p of arg.childForFieldName('parameters')?.namedChildren ?? []) visitParamDefaults(p, ctx);
        const body = arg.childForFieldName('body');
        if (body) visit(body, ctx);
      } else visit(arg, ctx);
    }
  };

  // ---- run ----

  const moduleCtx: Ctx = { owner: MODULE_KEY, scope: '', fn: null, cls: null, topLevel: true };
  for (const child of root.namedChildren) {
    visit(child, moduleCtx);
    if (!isDeclarationOnly(child)) moduleTokens.push(...tokensOf(child));
  }

  const moduleCalls = file.calls.filter((c) => c.owner === MODULE_KEY);
  if (moduleCalls.length > 0) {
    file.functions.push(moduleFunction(path, root, moduleTokens));
  }

  for (const fn of file.functions) {
    const top = fn.key.split(/[.\/(~]/)[0];
    fn.isExported = exportedLocals.has(top) || Boolean(file.exports[top] && 'local' in file.exports[top]);
  }
  return file;
}

// ---- helpers ----

export function moduleFunction(path: string, root: Node, tokens: string[]): FunctionInfo {
  const base = path.split('/').pop() ?? path;
  return {
    key: MODULE_KEY,
    name: `${base} (top level)`,
    kind: 'function',
    classKey: null,
    parentKey: null,
    anonymous: 'module',
    pruneIfIsolated: true,
    startLine: 1,
    endLine: root.endPosition.row + 1,
    nameColumn: 0,
    signature: `${base} (top-level code)`,
    params: [],
    returnsType: null,
    isAsync: false,
    isExported: false,
    throws: [],
    bodyHash: bodyHash(tokens),
    bodySig: bodySignature(tokens),
    decorators: [],
    locals: dict(),
  };
}

/** True for top-level statements that only declare things, so they don't count as top-level code. */
function isDeclarationOnly(node: Node): boolean {
  const n = node.type === 'export_statement' ? node.childForFieldName('declaration') ?? node : node;
  return [
    'function_declaration', 'generator_function_declaration', 'class_declaration', 'abstract_class_declaration',
    'interface_declaration', 'type_alias_declaration', 'enum_declaration', 'import_statement', 'comment',
  ].includes(n.type);
}

function isRequire(node: Node): boolean {
  return node.type === 'call_expression' && node.childForFieldName('function')?.text === 'require';
}

export function routeRegistration(call: Node): { method: string; path: string; firstHandler: number } | null {
  const fn = call.childForFieldName('function');
  if (fn?.type !== 'member_expression') return null;
  const verb = fn.childForFieldName('property')?.text ?? '';
  if (!HTTP_VERBS.has(verb)) return null;
  const method = verb.toUpperCase();
  const object = fn.childForFieldName('object');
  const args = call.childForFieldName('arguments')?.namedChildren.filter((a) => a.type !== 'comment') ?? [];
  // router.route('/x').get(...): the path is on the route() call; every argument is a handler.
  let routeCall = object;
  while (routeCall?.type === 'call_expression') {
    const inner = routeCall.childForFieldName('function');
    if (inner?.type === 'member_expression' && inner.childForFieldName('property')?.text === 'route') {
      const pathArg = routeCall.childForFieldName('arguments')?.namedChildren[0] ?? null;
      return { method, path: pathLabel(pathArg), firstHandler: 0 };
    }
    // .get(...).post(...) chained on a route(): look through the earlier verb call.
    routeCall = inner?.type === 'member_expression' ? inner.childForFieldName('object') : null;
  }
  const first = args[0];
  if (!first || !['string', 'template_string', 'identifier', 'member_expression'].includes(first.type)) return null;
  if (args.length < 2) return null;
  return { method, path: pathLabel(first), firstHandler: 1 };
}

function pathLabel(node: Node | null): string {
  if (!node) return '?';
  if (node.type === 'string') return stringValue(node);
  if (node.type === 'template_string') return node.text.slice(1, -1);
  return node.text;
}

function calleeLabel(node: Node): string {
  if (node.type === 'identifier' || node.type === 'property_identifier') return node.text;
  if (node.type === 'this') return 'this';
  if (node.type === 'member_expression') {
    const obj = node.childForFieldName('object');
    const prop = node.childForFieldName('property')?.text ?? '?';
    return obj ? `${calleeLabel(obj)}.${prop}` : prop;
  }
  return 'call';
}

export function stringValue(node: Node | null): string {
  if (!node) return '';
  if (node.type !== 'string') return node.text;
  const parts = node.namedChildren.filter((c) => c.type === 'string_fragment' || c.type === 'escape_sequence');
  return parts.length > 0 ? parts.map((c) => c.text).join('') : node.text.slice(1, -1);
}

function templateExpr(node: Node): Expr {
  const parts: (string | null)[] = [];
  for (const child of node.namedChildren) {
    if (child.type === 'template_substitution') parts.push(null);
    else parts.push(child.text);
  }
  if (!parts.includes(null)) return { k: 'str', value: parts.join('') };
  return { k: 'tpl', text: node.text, parts };
}

function objectKeys(node: Node): string[] {
  const keys: string[] = [];
  for (const m of node.namedChildren) {
    if (m.type === 'shorthand_property_identifier') keys.push(m.text);
    else if (m.type === 'pair') keys.push(m.childForFieldName('key')?.text ?? '');
    else if (m.type === 'method_definition') keys.push(m.childForFieldName('name')?.text ?? '');
  }
  return keys;
}

function declaredNames(node: Node): string[] {
  if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
    return node.namedChildren
      .filter((d) => d.type === 'variable_declarator' && d.childForFieldName('name')?.type === 'identifier')
      .map((d) => d.childForFieldName('name')!.text);
  }
  const name = node.childForFieldName('name')?.text;
  return name ? [name] : [];
}

function thrownName(node: Node): string | null {
  if (node.type === 'new_expression') return node.childForFieldName('constructor')?.text ?? null;
  if (node.type === 'call_expression') return node.childForFieldName('function')?.text ?? null;
  if (node.type === 'identifier') return node.text;
  return null;
}

function typeText(annotation: Node): string {
  return collapse(annotation.text.replace(/^:\s*/, ''), 200);
}

/** `Promise<X>` â†’ Promise, `X | null` â†’ X, `ns.B` stays dotted, `X[]` â†’ null (arrays aren't receivers). */
function simpleType(annotation: Node): string | null {
  const text = typeText(annotation);
  const parts = text.split('|').map((p) => p.trim()).filter((p) => p && !['null', 'undefined', 'void'].includes(p));
  if (parts.length !== 1) return null;
  const m = /^(?:readonly\s+)?([\w$.]+)(<.*>)?$/.exec(parts[0]);
  return m ? m[1] : null;
}

export function collapse(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}â€¦` : t;
}
