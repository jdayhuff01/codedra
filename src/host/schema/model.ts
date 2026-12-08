// The database schema as the app's code declares it (Database Schema plan). Read from ORM models by the
// parser; the live database is never contacted.

export type Orm = 'sqlalchemy' | 'prisma';

export interface SchemaColumn {
  /** The column's name in the database. */
  name: string;
  /** The attribute or field name in the code, when it differs from `name`. */
  attr: string | null;
  /** As written, shortened: `UUID`, `String(255)`, `DateTime`, `Int`. Null if not written. */
  type: string | null;
  primaryKey: boolean;
  nullable: boolean;
  unique: boolean;
  indexed: boolean;
  /** `uuid4`, `now()`, `autoincrement()`… */
  default: string | null;
  foreignKey: { table: string; column: string | null; onDelete: string | null } | null;
  /** A mixin or abstract base it comes from (`TimestampMixin`), or null if declared on the table itself. */
  from: string | null;
  line: number | null;
}

export interface SchemaRelation {
  /** The attribute or field holding it (`comments`, `author`). */
  name: string;
  /** The model or table name it points at, as written (`Review`). */
  target: string;
  /** Resolved to a table on the map (its symbol key), or null if Codedra couldn't find it. */
  targetKey: string | null;
  /** From this table's point of view: one Review, many Comments. Null if the code doesn't say. */
  cardinality: 'one' | 'many' | null;
  /** Joined on something other than a foreign key (a custom join): "linked in code, no foreign key". */
  custom: boolean;
  /** The other side's attribute (`back_populates`), when given. */
  backPopulates: string | null;
  /** A many-to-many link through another table. */
  through: string | null;
  line: number | null;
}

export interface SchemaTable {
  /** Node symbol key: `db:sqlalchemy.Comment`, `db:prisma.order`. */
  key: string;
  /** The database it belongs to (node symbol key). */
  database: string;
  orm: Orm;
  /** The model's name in the code (`Comment`), or the variable for a `Table(...)`. */
  model: string;
  tableName: string;
  file: string;
  startLine: number;
  endLine: number;
  columns: SchemaColumn[];
  relations: SchemaRelation[];
  /** Composite keys, unique rules and indexes: `unique (user_id, album_id)`. */
  constraints: string[];
}

export interface SchemaDatabase {
  /** Node symbol key: `db:sqlalchemy`, `db:prisma`. */
  key: string;
  orm: Orm;
  /** PostgreSQL, MySQL, SQLite… or null if the code doesn't say. */
  dialect: string | null;
  /** Files the schema was read from. */
  files: string[];
  /** Where the base or datasource is declared. */
  file: string | null;
  line: number | null;
  /** The base's name (`LegacyBase`), to tell apart several databases with the same dialect. */
  rootName?: string | null;
  /** Set when several databases would otherwise share a name. */
  label?: string | null;
}

export interface DbSchema {
  databases: SchemaDatabase[];
  tables: SchemaTable[];
}

export const emptySchema = (): DbSchema => ({ databases: [], tables: [] });

/** Display name for a database box: its dialect, or the ORM. */
export function databaseName(db: SchemaDatabase): string {
  const base = db.dialect ?? (db.orm === 'prisma' ? 'Prisma database' : 'SQL database');
  return db.label ? `${base} (${db.label})` : base;
}
