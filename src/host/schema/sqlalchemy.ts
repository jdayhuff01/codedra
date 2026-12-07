// Reads SQLAlchemy, SQLModel and Flask-SQLAlchemy models into tables (Database Schema plan, "What counts
// as a table"). A class counts only if its chain of bases reaches a real declarative base: a Pydantic
// shape, a dataclass or a SQLModel class without `table=True` never does.
import type { ClassAttr, ClassInfo, Expr, ParsedFile } from '../parser/types';
import type { ProjectIndex } from '../resolve/project';
import type { SchemaColumn, SchemaRelation, SchemaTable } from './model';

/** One database: the tables made from one declarative base. */
export interface SqlRoot {
  /** Where the base is defined: `file#Base`, `file:Base` (a `declarative_base()` binding) or `file:db` (Flask). */
  id: string;
  name: string;
  file: string;
  line: number;
}

export interface SqlTableDraft extends Omit<SchemaTable, 'key' | 'database'> {
  root: SqlRoot;
}

interface Lineage {
  /** The base the class descends from, or null if none (a mixin, a Pydantic shape, a plain class). */
  root: SqlRoot | null;
  /** The class is the declarative base itself (`class Base(DeclarativeBase)`). */
  isBase: boolean;
  sqlmodel: boolean;
  flask: boolean;
}

const DECLARATIVE = new Set(['DeclarativeBase', 'DeclarativeBaseNoMeta']);
const SKIP_CALLS = new Set(['column_property', 'synonym', 'deferred', 'composite', 'association_proxy', 'query_expression', 'hybrid_property']);
const NOT_TYPES = new Set(['ForeignKey', 'Sequence', 'Identity', 'Computed', 'CheckConstraint']);
const DIALECT_IMPORTS: [RegExp, string][] = [
  [/^sqlalchemy\.dialects\.postgresql/, 'PostgreSQL'],
  [/^sqlalchemy\.dialects\.mysql/, 'MySQL'],
  [/^sqlalchemy\.dialects\.sqlite/, 'SQLite'],
  [/^sqlalchemy\.dialects\.mssql/, 'SQL Server'],
  [/^sqlalchemy\.dialects\.oracle/, 'Oracle'],
];
const DRIVERS: [RegExp, string][] = [
  [/^(asyncpg|psycopg2?|pg8000)$/, 'PostgreSQL'],
  [/^(aiomysql|pymysql|MySQLdb|asyncmy)$/, 'MySQL'],
  [/^(aiosqlite)$/, 'SQLite'],
];
const URL_DIALECTS: [RegExp, string][] = [
  [/^postgres(ql)?(\+\w+)?:/, 'PostgreSQL'],
  [/^mysql(\+\w+)?:|^mariadb(\+\w+)?:/, 'MySQL'],
  [/^sqlite(\+\w+)?:/, 'SQLite'],
  [/^mssql(\+\w+)?:/, 'SQL Server'],
];

export class SqlAlchemyReader {
  private readonly lineage = new Map<string, Lineage>();

  constructor(private readonly index: ProjectIndex) {}

  read(): SqlTableDraft[] {
    const out: SqlTableDraft[] = [];
    for (const file of this.index.files.values()) {
      if (file.language !== 'python') continue;
      for (const cls of file.classes) {
        const table = this.tableOf(file, cls);
        if (table) out.push(table);
      }
      out.push(...this.coreTables(file));
    }
    return out;
  }

  /** PostgreSQL, MySQL… from dialect imports, an engine URL, or a driver imported anywhere in the project. */
  dialect(modelFiles: ReadonlySet<string>): string | null {
    for (const path of modelFiles) {
      for (const imp of this.index.files.get(path)?.imports ?? []) {
        const hit = DIALECT_IMPORTS.find(([re]) => re.test(imp.source));
        if (hit) return hit[1];
      }
    }
    for (const file of this.index.files.values()) {
      if (file.language !== 'python') continue;
      for (const call of file.calls) {
        const name = calleeName(call.callee);
        if (name !== 'create_engine' && name !== 'create_async_engine') continue;
        const url = call.args[0];
        if (url?.k === 'str' || url?.k === 'tpl') {
          const text = url.k === 'str' ? url.value : url.text.replace(/^f?["']/, '');
          const hit = URL_DIALECTS.find(([re]) => re.test(text));
          if (hit) return hit[1];
        }
      }
    }
    for (const file of this.index.files.values()) {
      if (file.language !== 'python') continue;
      for (const imp of file.imports) {
        const hit = DRIVERS.find(([re]) => re.test(imp.source.split('.')[0]));
        if (hit) return hit[1];
      }
    }
    return null;
  }

  // ---- classes ----

  private tableOf(file: ParsedFile, cls: ClassInfo): SqlTableDraft | null {
    const lin = this.lineageOf(file.path, cls);
    if (!lin.root || lin.isBase) return null;
    const own = attrMap(cls.attrs ?? []);
    if (lin.sqlmodel) {
      if (!isTrue(cls.keywords?.table)) return null;
    } else {
      if (isTrue(own.get('__abstract__')?.value ?? undefined)) return null;
      const declared = own.has('__tablename__') || own.has('__table__');
      // Without its own table name it shares its parent's table (single-table inheritance), unless a
      // mixin names tables for it (`@declared_attr def __tablename__`) or Flask-SQLAlchemy does.
      if (!declared && !lin.flask && !this.tablenameFromMixin(file.path, cls)) return null;
      if (!declared && this.parentIsTable(file.path, cls)) return null;
    }
    const tableName = strOf(own.get('__tablename__')?.value) ?? defaultTableName(cls.name, lin);
    const chain = this.chain(file.path, cls);
    const columns: SchemaColumn[] = [];
    const relations: SchemaRelation[] = [];
    const constraints: string[] = [];
    for (const { cls: c } of chain) {
      const from = c === cls ? null : c.name;
      for (const attr of c.attrs ?? []) {
        if (attr.name.startsWith('__')) {
          if (attr.name === '__table_args__' && c === cls) constraints.push(...tableArgs(attr.value));
          continue;
        }
        const col = lin.sqlmodel ? this.sqlmodelAttr(attr, from) : this.sqlAttr(attr, from);
        if (!col) continue;
        if ('cardinality' in col) {
          if (!relations.some((r) => r.name === col.name)) relations.push(col);
          continue;
        }
        const i = columns.findIndex((x) => (x.attr ?? x.name) === (col.attr ?? col.name));
        if (i >= 0) columns[i] = col; // redefined further down the chain
        else columns.push(col);
      }
    }
    // Primary keys first, then the table's own columns in the order written, then inherited ones.
    const rank = (c: SchemaColumn) => (c.primaryKey ? 0 : c.from ? 2 : 1);
    columns.sort((a, b) => rank(a) - rank(b));
    return {
      root: lin.root,
      orm: 'sqlalchemy',
      model: cls.name,
      tableName,
      file: file.path,
      startLine: cls.line,
      endLine: cls.endLine ?? cls.line,
      columns,
      relations,
      constraints,
    };
  }

  /** The project classes whose columns this table has: furthest base first, the class itself last. */
  private chain(filePath: string, cls: ClassInfo, seen = new Set<string>()): { file: string; cls: ClassInfo }[] {
    const id = `${filePath}#${cls.key}`;
    if (seen.has(id)) return [];
    seen.add(id);
    const out: { file: string; cls: ClassInfo }[] = [];
    for (const base of [...(cls.baseExprs ?? [])].reverse()) {
      const parent = this.projectClass(filePath, base);
      if (!parent) continue;
      const pl = this.lineageOf(parent.file, parent.cls);
      if (pl.isBase) continue; // the declarative base has no columns of its own
      out.push(...this.chain(parent.file, parent.cls, seen));
    }
    out.push({ file: filePath, cls });
    return out;
  }

  private lineageOf(filePath: string, cls: ClassInfo, depth = 0): Lineage {
    const id = `${filePath}#${cls.key}`;
    const cached = this.lineage.get(id);
    if (cached) return cached;
    const result: Lineage = { root: null, isBase: false, sqlmodel: false, flask: false };
    this.lineage.set(id, result); // guards against cycles
    if (depth > 12) return result;
    for (const base of cls.baseExprs ?? []) {
      const marker = this.rootMarker(filePath, base, cls);
      if (marker) {
        result.root ??= marker.root;
        result.isBase ||= marker.isBase;
        result.sqlmodel ||= marker.sqlmodel;
        result.flask ||= marker.flask;
        continue;
      }
      const parent = this.projectClass(filePath, base);
      if (!parent) continue;
      const pl = this.lineageOf(parent.file, parent.cls, depth + 1);
      if (pl.root) {
        result.root ??= pl.root;
        result.sqlmodel ||= pl.sqlmodel;
        result.flask ||= pl.flask;
      }
    }
    return result;
  }

  /** Is this base expression a declarative base from a package (or a `declarative_base()` binding)? */
  private rootMarker(filePath: string, base: Expr, cls: ClassInfo): (Omit<Lineage, 'root'> & { root: SqlRoot }) | null {
    const v = this.index.valueOf(filePath, base, null);
    if (v.k !== 'pkg') return null;
    const last = v.path[v.path.length - 1] ?? '';
    if (v.pkg === 'sqlalchemy' && DECLARATIVE.has(last) && !v.instanceOf) {
      return { root: { id: `${filePath}#${cls.key}`, name: cls.name, file: filePath, line: cls.line }, isBase: true, sqlmodel: false, flask: false };
    }
    if (v.pkg === 'sqlmodel' && last === 'SQLModel' && !v.instanceOf) {
      return { root: { id: 'sqlmodel', name: 'SQLModel', file: filePath, line: cls.line }, isBase: false, sqlmodel: true, flask: false };
    }
    const binding = base.k === 'id' ? this.index.topLevelDef(filePath, base.name) : base.k === 'mem' && base.obj.k === 'id' ? this.index.topLevelDef(filePath, base.obj.name) : null;
    const where = binding?.k === 'binding' ? { file: binding.file, name: binding.name, line: binding.binding.line } : { file: filePath, name: exprName(base), line: cls.line };
    if (v.pkg === 'sqlalchemy' && (v.instanceOf === 'declarative_base' || v.instanceOf === 'generate_base') && v.path.length === 0) {
      return { root: { id: `${where.file}:${where.name}`, name: where.name, file: where.file, line: where.line }, isBase: false, sqlmodel: false, flask: false };
    }
    if (v.pkg === 'flask_sqlalchemy' && last === 'Model') {
      return { root: { id: `${where.file}:${where.name}`, name: where.name, file: where.file, line: where.line }, isBase: false, sqlmodel: false, flask: true };
    }
    return null;
  }

  private projectClass(filePath: string, base: Expr): { file: string; cls: ClassInfo } | null {
    const v = this.index.valueOf(filePath, base, null);
    if (v.k !== 'class') return null;
    const cls = this.index.cls(v.file, v.key);
    return cls ? { file: v.file, cls } : null;
  }

  private parentIsTable(filePath: string, cls: ClassInfo): boolean {
    for (const base of cls.baseExprs ?? []) {
      const parent = this.projectClass(filePath, base);
      if (!parent) continue;
      const own = attrMap(parent.cls.attrs ?? []);
      const pl = this.lineageOf(parent.file, parent.cls);
      if (pl.root && !pl.isBase && (own.has('__tablename__') || own.has('__table__')) && !isTrue(own.get('__abstract__')?.value ?? undefined)) return true;
    }
    return false;
  }

  /** A mixin with `@declared_attr def __tablename__(cls)`: it names the table, usually from the class name. */
  private tablenameFromMixin(filePath: string, cls: ClassInfo): boolean {
    return this.chain(filePath, cls).some(({ cls: c }) => Boolean(c.methods.__tablename__));
  }

  // ---- attributes ----

  private sqlAttr(attr: ClassAttr, from: string | null): SchemaColumn | SchemaRelation | null {
    const value = attr.value;
    const call = value?.k === 'call' ? value : null;
    const name = call ? calleeName(call.callee) : null;
    if (name && SKIP_CALLS.has(name)) return null;
    if (call && (name === 'relationship' || name === 'relation')) return relationOf(attr, call);
    if (call && (name === 'mapped_column' || name === 'Column')) return columnOf(attr, call, from, 'sqlalchemy');
    // `name: Mapped[str]` with no value is a column too (SQLAlchemy 2.0).
    if (!value && attr.annotation && /^(?:\w+\.)?Mapped\[/.test(attr.annotation)) return columnOf(attr, null, from, 'sqlalchemy');
    return null;
  }

  private sqlmodelAttr(attr: ClassAttr, from: string | null): SchemaColumn | SchemaRelation | null {
    if (attr.name === 'model_config' || /^(?:typing\.)?ClassVar\b/.test(attr.annotation ?? '')) return null;
    const call = attr.value?.k === 'call' ? attr.value : null;
    const name = call ? calleeName(call.callee) : null;
    if (call && name === 'Relationship') return relationOf(attr, call);
    if (!attr.annotation) return null;
    if (call && name === 'Field') {
      const sa = call.kwargs.sa_column;
      if (sa?.k === 'call' && calleeName(sa.callee) === 'Column') return columnOf(attr, sa, from, 'sqlmodel');
      return columnOf(attr, call, from, 'sqlmodel');
    }
    if (call) return null;
    return columnOf(attr, null, from, 'sqlmodel');
  }

  // ---- Table("name", metadata, Column(...)) ----

  private coreTables(file: ParsedFile): SqlTableDraft[] {
    const out: SqlTableDraft[] = [];
    for (const [variable, binding] of Object.entries(file.bindings)) {
      const init = binding.init;
      if (init?.k !== 'call' || calleeName(init.callee) !== 'Table') continue;
      const v = this.index.valueOf(file.path, init.callee, null);
      if (v.k !== 'pkg' || v.pkg !== 'sqlalchemy') continue;
      const tableName = strOf(init.args[0]);
      if (!tableName) continue;
      const root = this.metadataRoot(file.path, init.args[1]) ?? { id: `${file.path}:metadata`, name: 'metadata', file: file.path, line: binding.line };
      const columns: SchemaColumn[] = [];
      const constraints: string[] = [];
      for (const arg of init.args.slice(2)) {
        if (arg.k !== 'call') continue;
        const n = calleeName(arg.callee);
        if (n === 'Column') {
          const col = columnOf({ name: strOf(arg.args[0]) ?? '?', annotation: null, value: arg, line: binding.line }, arg, null, 'sqlalchemy');
          columns.push(col);
        } else constraints.push(...tableArgs({ k: 'list', items: [arg] }));
      }
      out.push({ root, orm: 'sqlalchemy', model: variable, tableName, file: file.path, startLine: binding.line, endLine: binding.line, columns, relations: [], constraints });
    }
    return out;
  }

  /** `Base.metadata` → Base's root. */
  private metadataRoot(filePath: string, arg: Expr | undefined): SqlRoot | null {
    if (arg?.k !== 'mem' || arg.prop !== 'metadata') return null;
    const v = this.index.valueOf(filePath, arg.obj, null);
    if (v.k === 'class') {
      const cls = this.index.cls(v.file, v.key);
      return cls ? this.lineageOf(v.file, cls).root : null;
    }
    const marker = this.rootMarker(filePath, arg.obj, { key: exprName(arg.obj), name: exprName(arg.obj), line: 0 } as ClassInfo);
    return marker?.root ?? null;
  }
}

// ---- helpers ----

function attrMap(attrs: readonly ClassAttr[]): Map<string, ClassAttr> {
  return new Map(attrs.map((a) => [a.name, a]));
}

function isTrue(e: Expr | undefined | null): boolean {
  return e?.k === 'other' && e.text === 'True';
}

function isFalse(e: Expr | undefined | null): boolean {
  return e?.k === 'other' && e.text === 'False';
}

function strOf(e: Expr | null | undefined): string | null {
  return e?.k === 'str' ? e.value : null;
}

export function calleeName(e: Expr): string {
  return e.k === 'id' ? e.name : e.k === 'mem' ? e.prop : '';
}

function exprName(e: Expr): string {
  return e.k === 'id' ? e.name : e.k === 'mem' ? `${exprName(e.obj)}.${e.prop}` : '?';
}

function defaultTableName(className: string, lin: Lineage): string {
  // SQLModel lowercases the class name; Flask-SQLAlchemy and `declared_attr` mixins usually snake_case it.
  if (lin.sqlmodel) return className.toLowerCase();
  return className.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

/** `Mapped[Optional[uuid.UUID]]` → { type: 'UUID', optional: true, many: false }. */
export function readAnnotation(text: string | null): { type: string | null; optional: boolean; many: boolean; target: string | null } {
  if (!text) return { type: null, optional: false, many: false, target: null };
  let t = text.trim();
  const mapped = /^(?:\w+\.)?Mapped\[(.*)\]$/s.exec(t);
  if (mapped) t = mapped[1].trim();
  let optional = false;
  const opt = /^(?:typing\.)?Optional\[(.*)\]$/s.exec(t);
  if (opt) {
    t = opt[1].trim();
    optional = true;
  }
  const parts = splitUnion(t);
  if (parts.some((p) => p === 'None' || p === '"None"')) optional = true;
  t = parts.filter((p) => p !== 'None').join(' | ').trim();
  t = t.replace(/^["']|["']$/g, '');
  // A quoted whole annotation: Mapped["Comment | None"].
  if (/\|\s*None$/.test(t)) {
    optional = true;
    t = t.replace(/\s*\|\s*None$/, '');
  }
  const list = /^(?:typing\.)?(?:list|List|set|Set|Sequence|tuple|Tuple)\[(.*)\]$/s.exec(t);
  const inner = (list ? list[1] : t).trim().replace(/^["']|["']$/g, '');
  const simple = /^[\w.]+$/.test(inner) ? inner.split('.').pop()! : null;
  return { type: list ? t : simple ?? t, optional, many: Boolean(list), target: simple };
}

function splitUnion(t: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch === '[' || ch === '(') depth++;
    else if (ch === ']' || ch === ')') depth--;
    else if (ch === '|' && depth === 0) {
      out.push(t.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(t.slice(start).trim());
  return out;
}

/** A column type as written, shortened: `String(255)`, `UUID`, `DateTime`. */
function typeText(e: Expr): string | null {
  if (e.k === 'id') return e.name;
  if (e.k === 'mem') return e.prop;
  if (e.k === 'call') {
    const name = calleeName(e.callee);
    if (!name) return null;
    const args = e.args
      .map((a) => (a.k === 'other' ? a.text : a.k === 'str' ? JSON.stringify(a.value) : a.k === 'id' ? a.name : a.k === 'mem' ? a.prop : null))
      .filter((a): a is string => a !== null);
    return args.length ? `${name}(${args.join(', ')})` : name;
  }
  return null;
}

function defaultText(e: Expr | undefined): string | null {
  if (!e) return null;
  switch (e.k) {
    case 'str':
      return JSON.stringify(e.value);
    case 'id':
      return e.name;
    case 'mem':
      return e.prop;
    case 'call': {
      const name = calleeName(e.callee);
      if (name === 'text' && e.args[0]?.k === 'str') return e.args[0].value;
      return name ? `${name}()` : null;
    }
    case 'other':
      return e.text === 'None' ? null : e.text;
    default:
      return null;
  }
}

function foreignKeyOf(e: Expr): SchemaColumn['foreignKey'] {
  if (e.k === 'str') {
    const [table, column] = splitTarget(e.value);
    return { table, column, onDelete: null };
  }
  if (e.k !== 'call' || calleeName(e.callee) !== 'ForeignKey') return null;
  const target = e.args[0];
  const onDelete = strOf(e.kwargs.ondelete);
  if (target?.k === 'str') {
    const [table, column] = splitTarget(target.value);
    return { table, column, onDelete: onDelete?.toUpperCase() ?? null };
  }
  // ForeignKey(Review.id): the model's name, turned into its table name when the tables are linked.
  if (target?.k === 'mem') return { table: exprName(target.obj).split('.').pop()!, column: target.prop, onDelete: onDelete?.toUpperCase() ?? null };
  return null;
}

/** `reviews.id` → ['reviews', 'id']; `schema.reviews.id` → ['reviews', 'id']. */
function splitTarget(s: string): [string, string | null] {
  const parts = s.split('.');
  if (parts.length === 1) return [parts[0], null];
  return [parts[parts.length - 2], parts[parts.length - 1]];
}

function columnOf(attr: ClassAttr, call: Extract<Expr, { k: 'call' }> | null, from: string | null, flavour: 'sqlalchemy' | 'sqlmodel'): SchemaColumn {
  const ann = readAnnotation(attr.annotation);
  let dbName: string | null = null;
  let type: string | null = null;
  let foreignKey: SchemaColumn['foreignKey'] = null;
  const kw = call?.kwargs ?? {};
  for (const arg of call?.args ?? []) {
    if (arg.k === 'str' && dbName === null && type === null && flavour === 'sqlalchemy') {
      dbName = arg.value;
      continue;
    }
    if (arg.k === 'call' && calleeName(arg.callee) === 'ForeignKey') {
      foreignKey = foreignKeyOf(arg);
      continue;
    }
    if (type === null && (arg.k === 'id' || arg.k === 'mem' || arg.k === 'call') && !NOT_TYPES.has(calleeName(arg.k === 'call' ? arg.callee : arg))) {
      type = typeText(arg);
    }
  }
  if (!foreignKey && kw.foreign_key) foreignKey = foreignKeyOf(kw.foreign_key);
  if (kw.name?.k === 'str') dbName = kw.name.value;
  if (type === null && kw.type_) type = typeText(kw.type_);
  type ??= ann.type;
  const primaryKey = isTrue(kw.primary_key);
  let nullable: boolean;
  if (isTrue(kw.nullable)) nullable = true;
  else if (isFalse(kw.nullable)) nullable = false;
  else if (primaryKey) nullable = false;
  else if (attr.annotation) nullable = ann.optional;
  else nullable = flavour === 'sqlalchemy'; // a legacy Column() is nullable unless it says otherwise
  return {
    name: dbName ?? attr.name,
    attr: dbName && dbName !== attr.name ? attr.name : null,
    type,
    primaryKey,
    nullable,
    unique: isTrue(kw.unique),
    indexed: isTrue(kw.index),
    default: defaultText(kw.server_default) ?? defaultText(kw.default) ?? defaultText(kw.default_factory) ?? (isTrue(kw.autoincrement) ? 'autoincrement' : null),
    foreignKey,
    from,
    line: attr.line,
  };
}

function relationOf(attr: ClassAttr, call: Extract<Expr, { k: 'call' }>): SchemaRelation {
  const ann = readAnnotation(attr.annotation);
  const first = call.args[0];
  const target = first?.k === 'str' ? first.value.split('.').pop()! : first?.k === 'id' ? first.name : ann.target ?? '?';
  const uselist = call.kwargs.uselist;
  const secondary = call.kwargs.secondary ?? call.kwargs.link_model;
  const custom = Boolean(call.kwargs.primaryjoin || call.kwargs.secondaryjoin);
  // Without an annotation it's worked out from the foreign keys once every table is read.
  let cardinality: SchemaRelation['cardinality'] = null;
  if (attr.annotation) cardinality = ann.many ? 'many' : 'one';
  else if (isFalse(uselist)) cardinality = 'one';
  else if (isTrue(uselist) || secondary) cardinality = 'many';
  return {
    name: attr.name,
    target,
    targetKey: null,
    cardinality,
    custom,
    backPopulates: strOf(call.kwargs.back_populates) ?? strOf(call.kwargs.backref),
    through: secondary ? (secondary.k === 'str' ? secondary.value : secondary.k === 'id' ? secondary.name : exprName(secondary)) : null,
    line: attr.line,
  };
}

/** `__table_args__ = (UniqueConstraint("a", "b"), Index("ix", "c"), {...})` → readable rules. */
function tableArgs(value: Expr | null): string[] {
  if (!value) return [];
  const items = value.k === 'list' ? value.items : [value];
  const out: string[] = [];
  for (const item of items) {
    if (item.k !== 'call') continue;
    const name = calleeName(item.callee);
    const cols = item.args.filter((a) => a.k === 'str' || a.k === 'mem').map((a) => (a.k === 'str' ? a.value : (a as { prop: string }).prop));
    if (name === 'UniqueConstraint') out.push(`unique (${cols.join(', ')})`);
    else if (name === 'PrimaryKeyConstraint') out.push(`primary key (${cols.join(', ')})`);
    else if (name === 'Index') out.push(`${isTrue(item.kwargs.unique) ? 'unique ' : ''}index (${cols.slice(1).join(', ') || cols.join(', ')})`);
    else if (name === 'CheckConstraint' && item.args[0]?.k === 'str') out.push(`check (${item.args[0].value})`);
    else if (name === 'ForeignKeyConstraint') out.push(`foreign key (${cols.join(', ')})`);
  }
  return out;
}
