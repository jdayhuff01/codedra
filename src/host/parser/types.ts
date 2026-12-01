// What SymbolParser extracts from one file (spec §4). Language-neutral, so CallResolver and
// RouteDetector work the same way on JavaScript, TypeScript and Python.

/** A small expression tree: only the shapes the resolvers need. Everything else is `other`. */
export type Expr =
  | { k: 'str'; value: string }
  /** Template or f-string. `parts` holds literal text, with null for each dynamic piece. */
  | { k: 'tpl'; text: string; parts: (string | null)[] }
  | { k: 'id'; name: string }
  | { k: 'this' }
  | { k: 'mem'; obj: Expr; prop: string }
  | { k: 'call'; callee: Expr; args: Expr[]; kwargs: Record<string, Expr>; isNew: boolean }
  /** An inline function that is its own node (route handler, callback, object method). */
  | { k: 'fn'; key: string }
  /** Object literal; `members` lists its keys. Methods inside are nodes keyed `var.member`. */
  | { k: 'obj'; members: string[] }
  | { k: 'list'; items: Expr[] }
  | { k: 'other'; text: string };

export interface ParamInfo {
  name: string;
  /** The main type name, simplified: `Optional[X]`, `X | None` and `Annotated[X, ...]` all give `X`. */
  type: string | null;
  /** The full type annotation as written. */
  typeText: string | null;
  default: Expr | null;
  /** Calls inside the annotation, e.g. the `Depends(...)` in `Annotated[User, Depends(get_user)]`. */
  annotationCalls: Expr[];
}

export interface LocalBinding {
  init: Expr | null;
  type: string | null;
  line: number;
}

export interface FunctionInfo {
  /** Symbol key after the `#` (spec §1a), e.g. `OrderService.createOrder` or `route(POST /).handler[2]`. */
  key: string;
  /** Display name, e.g. `OrderService.createOrder`. */
  name: string;
  kind: 'function' | 'method';
  /** Key of the class this is a method of, if any. */
  classKey: string | null;
  /** Key of the enclosing function or callback, if any. */
  parentKey: string | null;
  /** How an anonymous function got its key. Null for named functions. */
  anonymous: 'route' | 'callback' | 'module' | null;
  /**
   * Dropped after call resolution if it calls nothing in the project: the `<module>` pseudo-function,
   * constructors and anonymous callbacks. Keeps the map free of empty boxes.
   */
  pruneIfIsolated: boolean;
  startLine: number;
  endLine: number;
  /** 0-based column of the name (or of the function itself if anonymous), for the definition provider. */
  nameColumn: number;
  signature: string;
  params: ParamInfo[];
  returnsType: string | null;
  isAsync: boolean;
  isExported: boolean;
  throws: string[];
  bodyHash: string;
  bodySig: string;
  /** Python decorators, e.g. `@router.get("/path")`. */
  decorators: Expr[];
  locals: Record<string, LocalBinding>;
}

export interface ClassInfo {
  key: string;
  name: string;
  bases: string[];
  /** Method names, mapped to their function keys. */
  methods: Record<string, string>;
  /** Fields with a known type or initialiser: `this.repo = new X()`, `self.s = s`, constructor parameter properties. */
  fields: Record<string, { type: string | null; init: Expr | null }>;
  line: number;
}

export interface ImportInfo {
  /** Name bound in this file. */
  local: string;
  /** Module specifier as written: `./orders`, `express`, `app.core.deps`, `.models`. */
  source: string;
  /** `default`, `*` (namespace or whole module), or the imported name. */
  imported: string;
  line: number;
}

export type ExportTarget = { local: string } | { from: string; imported: string };

export interface CallSite {
  /** Key of the function the call is in, or `<module>` for top-level code. */
  owner: string;
  line: number;
  /** 0-based column of the called name, for the definition provider. */
  column: number;
  /** Byte offset in the file. Orders calls within a function (edge `seq`). */
  offset: number;
  text: string;
  callee: Expr;
  args: Expr[];
  kwargs: Record<string, Expr>;
  isNew: boolean;
  awaited: boolean;
  /** The call is a statement on its own (or `void x()`): its result isn't used. */
  discarded: boolean;
}

export interface ParsedFile {
  path: string;
  language: 'javascript' | 'typescript' | 'python';
  functions: FunctionInfo[];
  classes: ClassInfo[];
  imports: ImportInfo[];
  /** Exported name → where it comes from. `default` is the default export. */
  exports: Record<string, ExportTarget>;
  /** Sources of `export * from '...'`. */
  exportStar: string[];
  /** Top-level variables. */
  bindings: Record<string, LocalBinding>;
  calls: CallSite[];
}

export const MODULE_KEY = '<module>';

/**
 * An empty object with no prototype, for records keyed by names from source code. A plain `{}` would
 * already "contain" `constructor`, `toString` and friends, which are real method names.
 */
export function dict<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}
