// What SymbolParser extracts from one file (spec §4). Language-neutral, so CallResolver and
// RouteDetector work the same way on JavaScript, TypeScript and Python.

/** A small expression tree: only the shapes the resolvers need. Everything else is `other`. */
export type Expr =
  | { k: 'str'; value: string }
  /**
   * Template, f-string or string concatenation. `parts` holds literal text, with null for each dynamic
   * piece; `subs` holds the dynamic pieces in order (JavaScript only).
   */
  | { k: 'tpl'; text: string; parts: (string | null)[]; subs?: Expr[] }
  | { k: 'id'; name: string }
  | { k: 'this' }
  | { k: 'mem'; obj: Expr; prop: string }
  | { k: 'call'; callee: Expr; args: Expr[]; kwargs: Record<string, Expr>; isNew: boolean }
  /** An inline function that is its own node (route handler, callback, object method). */
  | { k: 'fn'; key: string }
  /**
   * Object literal; `members` lists its keys. Methods inside are nodes keyed `var.member`.
   * JavaScript also keeps each key's value (`props`) and `...spread` sources.
   */
  | { k: 'obj'; members: string[]; props?: Record<string, Expr>; spreads?: Expr[] }
  /** A JSX element used as a value, e.g. `element={<Home />}`. */
  | { k: 'jsx'; name: string }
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
  /** JavaScript: the function's own body contains JSX (spec §4e step 2). */
  returnsJsx?: boolean;
  /** JavaScript: the context passed to `useContext(X)` in this function, e.g. `AuthContext`. */
  contextOf?: string | null;
}

/** A JSX element (or a React Router route object), spec §4e step 2. */
export interface JsxRecord {
  /** Key of the function the element is in, or `<module>`. */
  owner: string;
  /** Element name as written: `AlbumCard`, `Stack.Screen`, `TouchableOpacity`, `button`. */
  name: string;
  line: number;
  offset: number;
  props: JsxProp[];
  /** Visible text: a `title`/`accessibilityLabel` prop, or the first text inside the element. */
  label: string | null;
  /** Index (in `ParsedFile.jsx`) of the enclosing element, for nested `<Route>`s. */
  parent: number | null;
}

export interface JsxProp {
  name: string;
  value: Expr;
  line: number;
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
  /** GDScript: this is the script file's own class (not an inner class). */
  script?: boolean;
  /** GDScript: the `class_name`, which makes the class a global name any script can use. */
  globalName?: string | null;
  /** Python: the last line of the class. */
  endLine?: number;
  /** Python: the bases as written (`db.Model` stays a member expression), for the schema reader. */
  baseExprs?: Expr[];
  /** Python: keyword arguments in the class line, e.g. `table=True` in `class Hero(SQLModel, table=True)`. */
  keywords?: Record<string, Expr>;
  /** Python: assignments and annotations directly in the class body, in source order (Database Schema plan). */
  attrs?: ClassAttr[];
}

/** `name: Annotation = value` (or either half alone) in a Python class body. */
export interface ClassAttr {
  name: string;
  /** The annotation as written, e.g. `Mapped[uuid.UUID | None]`. */
  annotation: string | null;
  value: Expr | null;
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
  language: 'javascript' | 'typescript' | 'python' | 'gdscript';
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
  /** JavaScript: JSX elements and route objects, in source order. */
  jsx?: JsxRecord[];
  /** JavaScript: `case 'x':` and `if (a === 'x')` tests, for message handlers that dispatch on a name. */
  stringTests?: StringTest[];
  /** TypeScript: interfaces and object type aliases (`type X = { … }`), by name. */
  shapes?: Record<string, ShapeInfo>;
}

/** An interface or object type: what its properties are, so `obj.prop` can be followed through it. */
export interface ShapeInfo {
  /** Property → its main type name (`scans: ScanService` → `ScanService`), null if not a simple name. */
  fields: Record<string, string | null>;
  /** Every member name, methods included (`openInEditor(id): void`). */
  members: string[];
  /** `interface A extends B, C` → ['B', 'C']. */
  bases: string[];
  line: number;
}

/** Code that runs only when `subject` equals `value`: one `case` of a `switch`, or the body of an `if`. */
export interface StringTest {
  /** Key of the function the test is in, or `<module>`. */
  owner: string;
  /** What is compared, e.g. `msg.type`. */
  subject: Expr;
  value: string;
  /** The lines that run for this value (the case, or the `if` body). */
  startLine: number;
  endLine: number;
}

export const MODULE_KEY = '<module>';

/**
 * An empty object with no prototype, for records keyed by names from source code. A plain `{}` would
 * already "contain" `constructor`, `toString` and friends, which are real method names.
 */
export function dict<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}
