// ProjectIndex: answers "what does this name refer to?" and "what kind of value is this expression?"
// across all parsed files. Used by CallResolver (spec §4b steps 1-3) and RouteDetector (§4a).
import type { CallSite, ClassInfo, Expr, FunctionInfo, LocalBinding, ParamInfo, ParsedFile } from '../parser/types';
import type { PackageValue } from './externals';
import type { ModuleResolver } from './modules';

/** Where a name is defined. */
export type Def =
  | { k: 'local'; file: string; fnKey: string; name: string; binding: LocalBinding }
  | { k: 'param'; file: string; fnKey: string; param: ParamInfo }
  | { k: 'binding'; file: string; name: string; binding: LocalBinding }
  | { k: 'fn'; file: string; key: string }
  | { k: 'class'; file: string; key: string }
  /** A TypeScript interface or object type alias. */
  | { k: 'shape'; file: string; name: string }
  | { k: 'module'; file: string }
  | { k: 'pkg'; pkg: string; path: string[] }
  | { k: 'global'; name: string }
  /** Imported from a project file, but the name couldn't be found there. */
  | { k: 'missing' };

/** What kind of value an expression is. */
export type Value =
  | { k: 'fn'; file: string; key: string }
  | { k: 'class'; file: string; key: string }
  | { k: 'instance'; file: string; classKey: string }
  /** An object literal whose function members are nodes keyed `<key>.<member>`. */
  | { k: 'object'; file: string; key: string }
  /** A value typed by an interface: its properties are followed through their declared types. */
  | { k: 'shape'; file: string; name: string }
  | { k: 'module'; file: string }
  | ({ k: 'pkg' } & PackageValue)
  | { k: 'global'; name: string }
  | { k: 'unknown'; why: 'untyped' | 'missing_import' | 'other' };

const UNKNOWN: Value = { k: 'unknown', why: 'other' };
const MAX_DEPTH = 12;

export class ProjectIndex {
  readonly files: Map<string, ParsedFile>;
  private readonly fnByKey = new Map<string, Map<string, FunctionInfo>>();
  private readonly classByKey = new Map<string, Map<string, ClassInfo>>();
  private readonly importByLocal = new Map<string, Map<string, ParsedFile['imports'][number]>>();
  /** Method name → all function keys (`file#key`) of methods with that name, for the unique-name step. */
  readonly methodsByName = new Map<string, string[]>();
  /** GDScript: `class_name` → the script that declares it. Any script can use these names. */
  private readonly gdClasses = new Map<string, { file: string; key: string }>();
  private readonly valueCache = new Map<string, Value>();
  private readonly inProgress = new Set<string>();
  /** Context name → the components that render `<Name.Provider value={…}>` (spec §4e step 5.7). */
  private readonly providers = new Map<string, { file: string; owner: string }[]>();

  constructor(files: Iterable<ParsedFile>, readonly modules: ModuleResolver) {
    this.files = new Map([...files].map((f) => [f.path, f]));
    for (const file of this.files.values()) {
      for (const el of file.jsx ?? []) {
        if (!el.name.endsWith('.Provider') || el.owner === '<module>') continue;
        const name = el.name.slice(0, -'.Provider'.length);
        const list = this.providers.get(name) ?? [];
        if (!list.some((p) => p.file === file.path && p.owner === el.owner)) list.push({ file: file.path, owner: el.owner });
        this.providers.set(name, list);
      }
      for (const cls of file.classes) if (cls.globalName) this.gdClasses.set(cls.globalName, { file: file.path, key: cls.key });
      this.fnByKey.set(file.path, new Map(file.functions.map((f) => [f.key, f])));
      this.classByKey.set(file.path, new Map(file.classes.map((c) => [c.key, c])));
      this.importByLocal.set(file.path, new Map(file.imports.map((i) => [i.local, i])));
      for (const fn of file.functions) {
        if (fn.kind !== 'method' || fn.anonymous) continue;
        const name = fn.key.split('.').pop()!.replace(/~\d+$/, '');
        const list = this.methodsByName.get(name) ?? [];
        list.push(`${file.path}#${fn.key}`);
        this.methodsByName.set(name, list);
      }
    }
  }

  fn(file: string, key: string): FunctionInfo | undefined {
    return this.fnByKey.get(file)?.get(key);
  }

  cls(file: string, key: string): ClassInfo | undefined {
    return this.classByKey.get(file)?.get(key);
  }

  // ---- definitions ----

  /** Looks a name up from inside `fn` (or at the top level of `file` when fn is null). */
  defOf(file: string, name: string, fn: FunctionInfo | null): Def {
    for (let scope = fn; scope; scope = scope.parentKey ? this.fn(file, scope.parentKey) ?? null : null) {
      const local = scope.locals[name];
      if (local) return { k: 'local', file, fnKey: scope.key, name, binding: local };
      const param = scope.params.find((p) => p.name === name);
      if (param) return { k: 'param', file, fnKey: scope.key, param };
      const nestedKey = `${scope.key}.${name}`;
      if (this.fn(file, nestedKey)) return { k: 'fn', file, key: nestedKey };
    }
    return this.topLevelDef(file, name);
  }

  topLevelDef(file: string, name: string): Def {
    if (this.fn(file, name)) return { k: 'fn', file, key: name };
    if (this.cls(file, name)) return { k: 'class', file, key: name };
    const parsed = this.files.get(file);
    const binding = parsed?.bindings[name];
    if (binding) return { k: 'binding', file, name, binding };
    if (parsed?.shapes?.[name]) return { k: 'shape', file, name };
    const imp = this.importByLocal.get(file)?.get(name);
    if (imp) return this.importTarget(file, imp.source, imp.imported, 0);
    const script = parsed?.language === 'gdscript' ? this.gdClasses.get(name) : undefined;
    if (script) return { k: 'class', file: script.file, key: script.key };
    return { k: 'global', name };
  }

  /** What `import { imported } from source` refers to, from inside `fromFile`. */
  importTarget(fromFile: string, source: string, imported: string, depth: number): Def {
    const parsed = this.files.get(fromFile);
    if (parsed?.language === 'gdscript') {
      // `preload("res://x.gd")` is that script's class.
      const found = this.modules.resolveGd(source);
      const cls = found.k === 'file' ? this.files.get(found.path)?.classes.find((c) => c.script) : undefined;
      return found.k === 'file' && cls ? { k: 'class', file: found.path, key: cls.key } : { k: 'missing' };
    }
    const target = parsed?.language === 'python' ? this.modules.resolvePy(fromFile, source) : this.modules.resolveJs(fromFile, source);
    if (target.k === 'pkg') {
      return { k: 'pkg', pkg: target.pkg, path: imported === '*' || imported === 'default' ? pySubpath(source) : [...pySubpath(source), imported] };
    }
    if (target.k === 'missing' || !this.files.has(target.path)) {
      // A Python namespace package with no __init__.py: `from app.routers import auth`.
      if (target.k === 'file' && imported !== '*') {
        const sub = this.modules.pySubmodule(target.path, imported);
        if (sub && this.files.has(sub)) return { k: 'module', file: sub };
      }
      // A folder without __init__.py that doesn't have the module either (e.g. a migrations folder
      // named `alembic/`): in Python an installed package takes priority, so it's that package.
      if (target.k === 'file' && parsed?.language === 'python' && !source.startsWith('.')) {
        return { k: 'pkg', pkg: source.split('.')[0], path: imported === '*' ? [] : [imported] };
      }
      return { k: 'missing' };
    }
    if (imported === '*') return { k: 'module', file: target.path };
    const def = this.exportDef(target.path, imported, depth + 1);
    if (def.k !== 'missing') return def;
    if (imported === 'default') return { k: 'module', file: target.path }; // CommonJS module.exports = {...}
    const sub = this.modules.pySubmodule(target.path, imported);
    if (sub && this.files.has(sub)) return { k: 'module', file: sub };
    return def;
  }

  /** What `name` exported from `file` refers to, following re-exports. */
  exportDef(file: string, name: string, depth = 0): Def {
    if (depth > MAX_DEPTH) return { k: 'missing' };
    const parsed = this.files.get(file);
    if (!parsed) return { k: 'missing' };
    if (parsed.language === 'python') {
      const def = this.topLevelDef(file, name);
      return def.k === 'global' ? { k: 'missing' } : def;
    }
    const target = parsed.exports[name];
    if (target && 'local' in target) {
      const def = this.topLevelDef(file, target.local);
      return def.k === 'global' ? { k: 'missing' } : def;
    }
    if (target) return this.importTarget(file, target.from, target.imported, depth);
    for (const source of parsed.exportStar) {
      const def = this.importTarget(file, source, name, depth);
      if (def.k !== 'missing' && def.k !== 'pkg') return def;
    }
    return { k: 'missing' };
  }

  // ---- values ----

  valueOfDef(def: Def, depth = 0): Value {
    switch (def.k) {
      case 'fn':
        return { k: 'fn', file: def.file, key: def.key };
      case 'class':
        return { k: 'class', file: def.file, key: def.key };
      case 'shape':
        return { k: 'shape', file: def.file, name: def.name };
      case 'module':
        return { k: 'module', file: def.file };
      case 'pkg':
        return { k: 'pkg', pkg: def.pkg, path: def.path, instanceOf: null };
      case 'global':
        return { k: 'global', name: def.name };
      case 'missing':
        return { k: 'unknown', why: 'missing_import' };
      case 'param': {
        const fn = this.fn(def.file, def.fnKey) ?? null;
        const typed = def.param.type ? this.typeValue(def.file, def.param.type, fn, depth) : null;
        // An interface type, or no type at all: what the callers pass, when they all pass the same
        // thing. Any other type (a class, a package type, or `str` / `number`) says what it is.
        if (typed && typed.k !== 'shape') return typed;
        const passed = this.paramFromCallers(def.file, def.fnKey, def.param, depth);
        if (passed.k !== 'unknown') return passed;
        return typed ?? { k: 'unknown', why: 'untyped' };
      }
      case 'local':
      case 'binding': {
        const cacheKey = def.k === 'local' ? `${def.file}#${def.fnKey}:${def.name}` : `${def.file}:${def.name}`;
        const cached = this.valueCache.get(cacheKey);
        if (cached) return cached;
        if (this.inProgress.has(cacheKey) || depth > MAX_DEPTH) return UNKNOWN;
        this.inProgress.add(cacheKey);
        const fn = def.k === 'local' ? this.fn(def.file, def.fnKey) ?? null : null;
        let value: Value;
        const { binding } = def;
        if (binding.init?.k === 'obj') {
          const prefix = def.k === 'local' ? `${def.fnKey}.${def.name}` : def.name;
          value = { k: 'object', file: def.file, key: prefix };
        } else if (binding.type) {
          value = this.typeValue(def.file, binding.type, fn, depth + 1);
          if (value.k === 'unknown' && binding.init) value = this.valueOf(def.file, binding.init, fn, depth + 1);
        } else if (binding.init) {
          value = this.valueOf(def.file, binding.init, fn, depth + 1);
        } else value = { k: 'unknown', why: 'untyped' };
        this.inProgress.delete(cacheKey);
        this.valueCache.set(cacheKey, value);
        return value;
      }
    }
  }

  /** The value of a type annotation: a project class or package type gives an instance. */
  typeValue(file: string, typeName: string, fn: FunctionInfo | null, depth = 0): Value {
    const [head, ...rest] = typeName.split('.');
    let value = this.valueOfDef(this.defOf(file, head, fn), depth + 1);
    for (const part of rest) value = this.member(value, part, depth + 1);
    if (value.k === 'class') return { k: 'instance', file: value.file, classKey: value.key };
    if (value.k === 'shape') return value;
    // Already an instance: the type was an alias such as `SessionDep = Annotated[AsyncSession, ...]`.
    if (value.k === 'instance' || (value.k === 'pkg' && value.instanceOf && value.path.length === 0)) return value;
    if (value.k === 'pkg') return { ...value, path: [], instanceOf: value.path[value.path.length - 1] ?? value.pkg };
    return { k: 'unknown', why: 'untyped' };
  }

  valueOf(file: string, expr: Expr, fn: FunctionInfo | null, depth = 0): Value {
    if (depth > MAX_DEPTH) return UNKNOWN;
    switch (expr.k) {
      case 'id': {
        const parsed = this.files.get(file);
        if (parsed?.language === 'python' && (expr.name === 'self' || expr.name === 'cls')) {
          const classKey = this.enclosingClass(file, fn);
          if (classKey) return expr.name === 'self' ? { k: 'instance', file, classKey } : { k: 'class', file, key: classKey };
        }
        const def = this.defOf(file, expr.name, fn);
        // GDScript calls its own (and inherited) methods by bare name.
        if (def.k === 'global' && parsed?.language === 'gdscript') {
          const classKey = this.enclosingClass(file, fn);
          const method = classKey ? this.member({ k: 'instance', file, classKey }, expr.name, depth + 1) : null;
          if (method?.k === 'fn') return method;
        }
        return this.valueOfDef(def, depth + 1);
      }
      case 'this': {
        const classKey = this.enclosingClass(file, fn);
        return classKey ? { k: 'instance', file, classKey } : UNKNOWN;
      }
      case 'mem':
        return this.member(this.valueOf(file, expr.obj, fn, depth + 1), expr.prop, depth + 1);
      case 'call': {
        const callee = this.valueOf(file, expr.callee, fn, depth + 1);
        // useContext(AuthContext) called directly.
        if (callee.k === 'pkg' && callee.pkg === 'react' && callee.path[callee.path.length - 1] === 'useContext') {
          const arg = expr.args[0];
          if (arg?.k === 'id') return this.providerValue(arg.name, file);
        }
        return this.callResult(callee, depth + 1);
      }
      case 'fn':
        return { k: 'fn', file, key: expr.key };
      default:
        return UNKNOWN;
    }
  }

  /** What calling a value returns: a class gives an instance, a package call gives a package instance. */
  callResult(callee: Value, depth: number): Value {
    switch (callee.k) {
      case 'class':
        return { k: 'instance', file: callee.file, classKey: callee.key };
      case 'pkg':
        return { ...callee, path: [], instanceOf: callee.path[callee.path.length - 1] ?? callee.instanceOf ?? callee.pkg };
      case 'fn': {
        const target = this.fn(callee.file, callee.key);
        // A hook that returns a context (`useAuth` → useContext(AuthContext)).
        if (target?.contextOf) return this.providerValue(target.contextOf, callee.file);
        const returns = target?.returnsType ? unwrapReturnType(target.returnsType) : null;
        return returns ? this.typeValue(callee.file, returns, null, depth) : UNKNOWN;
      }
      default:
        return UNKNOWN;
    }
  }

  /**
   * The value a context hands out: the component rendering `<Name.Provider value={{ login, … }}>`,
   * as an object whose members are that component's local functions (`AuthProvider.login`).
   */
  private providerValue(contextName: string, nearFile: string): Value {
    const list = this.providers.get(contextName);
    if (!list?.length) return UNKNOWN;
    const p = list.find((x) => x.file === nearFile) ?? list[0];
    return { k: 'object', file: p.file, key: p.owner };
  }

  member(value: Value, prop: string, depth = 0): Value {
    if (depth > MAX_DEPTH) return UNKNOWN;
    switch (value.k) {
      case 'module':
        return this.valueOfDef(this.exportDef(value.file, prop), depth + 1);
      case 'class': {
        const key = `${value.key}.${prop}`;
        return this.fn(value.file, key) ? { k: 'fn', file: value.file, key } : UNKNOWN;
      }
      case 'instance':
        return this.instanceMember(value.file, value.classKey, prop, depth + 1, 0);
      case 'shape':
        return this.shapeMember(value.file, value.name, prop, depth + 1, 0);
      case 'object': {
        const key = `${value.key}.${prop}`;
        return this.fn(value.file, key) ? { k: 'fn', file: value.file, key } : UNKNOWN;
      }
      case 'pkg':
        return { ...value, path: [...value.path, prop] };
      case 'global':
        return { k: 'global', name: `${value.name}.${prop}` };
      default:
        return value.k === 'unknown' ? value : UNKNOWN;
    }
  }

  private instanceMember(file: string, classKey: string, prop: string, depth: number, baseDepth: number): Value {
    const cls = this.cls(file, classKey);
    if (!cls || baseDepth > 5) return UNKNOWN;
    const method = cls.methods[prop];
    if (method) return { k: 'fn', file, key: method };
    const field = cls.fields[prop];
    if (field) {
      const ctor = this.fn(file, cls.methods['constructor'] ?? cls.methods['__init__'] ?? '') ?? null;
      if (field.type) {
        const typed = this.typeValue(file, field.type, ctor, depth);
        if (typed.k !== 'unknown') return typed;
      }
      if (field.init) return this.valueOf(file, field.init, ctor, depth);
      return { k: 'unknown', why: 'untyped' };
    }
    for (const base of cls.bases) {
      const def = this.defOf(file, base, null);
      if (def.k === 'class') {
        const v = this.instanceMember(def.file, def.key, prop, depth, baseDepth + 1);
        if (v.k !== 'unknown') return v;
      } else if (def.k === 'pkg') {
        return { k: 'pkg', pkg: def.pkg, path: [prop], instanceOf: def.path[def.path.length - 1] ?? def.pkg };
      }
    }
    return UNKNOWN;
  }

  /** A property of an interface-typed value: its declared type (`scans: ScanService` → a ScanService). */
  private shapeMember(file: string, name: string, prop: string, depth: number, baseDepth: number): Value {
    const shape = this.files.get(file)?.shapes?.[name];
    if (!shape || baseDepth > 5) return UNKNOWN;
    const type = shape.fields[prop];
    if (type) return this.typeValue(file, type, null, depth);
    if (shape.members.includes(prop)) return UNKNOWN; // a method or untyped property: no code behind it here
    for (const base of shape.bases) {
      const def = this.defOf(file, base, null);
      if (def.k === 'shape') {
        const v = this.shapeMember(def.file, def.name, prop, depth, baseDepth + 1);
        if (v.k !== 'unknown') return v;
      } else if (def.k === 'class') {
        const v = this.instanceMember(def.file, def.key, prop, depth, baseDepth + 1);
        if (v.k !== 'unknown') return v;
      }
    }
    return UNKNOWN;
  }

  // ---- what callers pass ----

  /** Every call in the project, by the name it calls (`createRouter`, or the method name for `x.start()`). */
  private callsByName: Map<string, { file: string; call: CallSite; fn: FunctionInfo | null }[]> | null = null;
  private readonly paramCache = new Map<string, Value>();

  /**
   * What a parameter is, from what the function's callers pass in that position: used when its type
   * is an interface (or missing), so a call through it can reach the real code. Only when every
   * caller Codedra can find passes the same thing; otherwise it stays unknown rather than guessing.
   */
  private paramFromCallers(file: string, fnKey: string, param: ParamInfo, depth: number): Value {
    const target = this.fn(file, fnKey);
    if (!target || target.anonymous || depth > MAX_DEPTH) return UNKNOWN;
    let index = target.params.indexOf(param);
    if (index < 0) return UNKNOWN;
    const cacheKey = `${file}#${fnKey}:${index}`;
    const cached = this.paramCache.get(cacheKey);
    if (cached) return cached;
    if (this.inProgress.has(cacheKey)) return UNKNOWN;
    this.inProgress.add(cacheKey);
    // Python methods: `self` / `cls` isn't passed by the caller.
    if (this.files.get(file)?.language === 'python' && target.classKey && ['self', 'cls'].includes(target.params[0]?.name ?? '')) index--;
    const values: Value[] = [];
    for (const site of this.callersOf(file, target)) {
      const arg = index >= 0 ? site.call.args[index] ?? site.call.kwargs[param.name] : undefined;
      values.push(arg ? this.valueOf(site.file, arg, site.fn, depth + 1) : UNKNOWN);
    }
    this.inProgress.delete(cacheKey);
    const first = values[0];
    // Only the project's own code is carried across a call. Package values are tracked loosely
    // (anything derived from a library call counts as that library), so passing them on would
    // turn a plain string taken from a Firebase result into "calls to Firebase".
    const same = first && PASSABLE.has(first.k) && values.every((v) => sameValue(v, first));
    const result = same ? first : UNKNOWN;
    this.paramCache.set(cacheKey, result);
    return result;
  }

  /** The calls that reach `target`: by name first (cheap), then checked by resolving the callee. */
  private callersOf(file: string, target: FunctionInfo): { file: string; call: CallSite; fn: FunctionInfo | null }[] {
    if (!this.callsByName) {
      this.callsByName = new Map();
      for (const f of this.files.values()) {
        for (const call of f.calls) {
          const name = call.callee.k === 'id' ? call.callee.name : call.callee.k === 'mem' ? call.callee.prop : null;
          if (!name) continue;
          const list = this.callsByName.get(name) ?? [];
          list.push({ file: f.path, call, fn: call.owner === '<module>' ? null : this.fn(f.path, call.owner) ?? null });
          this.callsByName.set(name, list);
        }
      }
    }
    const isConstructor = target.classKey !== null && /(^|\.)(constructor|__init__)$/.test(target.key);
    const shortName = isConstructor ? target.classKey!.split('.').pop()! : target.key.replace(/~\d+$/, '').split('.').pop()!;
    return (this.callsByName.get(shortName) ?? []).filter((site) => {
      const callee = this.valueOf(site.file, site.call.callee, site.fn);
      if (isConstructor) return callee.k === 'class' && callee.file === file && callee.key === target.classKey;
      return callee.k === 'fn' && callee.file === file && callee.key === target.key;
    });
  }

  private enclosingClass(file: string, fn: FunctionInfo | null): string | null {
    for (let scope = fn; scope; scope = scope.parentKey ? this.fn(file, scope.parentKey) ?? null : null) {
      if (scope.classKey) return scope.classKey;
    }
    return null;
  }
}

/** `from sqlalchemy.ext.asyncio import X` → path ['ext', 'asyncio'] is dropped: only the package matters. */
function pySubpath(_source: string): string[] {
  return [];
}

/** Values a parameter can take from its callers: things defined in the project. */
const PASSABLE: ReadonlySet<Value['k']> = new Set(['fn', 'class', 'instance', 'object', 'shape', 'module']);

/** Two values that are the same thing (for "every caller passes the same"). */
function sameValue(a: Value, b: Value): boolean {
  if (a.k !== b.k) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** `Promise<X>` → X, `Awaitable[X]`/`AsyncIterator[X]`/`Generator[X, ...]` → X, `X | null` → X. */
function unwrapReturnType(type: string): string | null {
  const parts = type.split('|').map((p) => p.trim()).filter((p) => p && !['null', 'undefined', 'None', 'void'].includes(p));
  if (parts.length !== 1) return null;
  const t = parts[0];
  const generic = /^(?:Promise|Awaitable|AsyncIterator|AsyncGenerator|Iterator|Generator|Coroutine)\s*[<[]\s*([\w.]+)/.exec(t);
  if (generic) return generic[1];
  return /^[\w.]+$/.test(t) ? t : null;
}
