// The schema step of the parser map (Database Schema plan): reads the ORM models, links foreign keys and
// relations across tables, and puts the database and table boxes on the graph. Today's per-model
// database boxes (`db:sqlalchemy.Comment`, `db:prisma.order`) become the table boxes, so every flow that
// reached a model now reaches its table.
import { createHash } from 'node:crypto';
import type { GraphNode, ParserGraph } from '../graph/model';
import type { ProjectIndex } from '../resolve/project';
import { databaseName, type DbSchema, type SchemaDatabase, type SchemaTable } from './model';
import { prismaAccessor, providerName, readPrisma } from './prisma';
import { SqlAlchemyReader } from './sqlalchemy';

export function buildSchema(index: ProjectIndex, prismaFiles: readonly { path: string; text: string }[]): DbSchema {
  const schema: DbSchema = { databases: [], tables: [] };

  // SQLAlchemy: one database per declarative base, the one with the most tables keyed plainly.
  const reader = new SqlAlchemyReader(index);
  const drafts = reader.read();
  const roots = new Map<string, typeof drafts>();
  for (const d of drafts) roots.set(d.root.id, [...(roots.get(d.root.id) ?? []), d]);
  const ordered = [...roots.values()].sort((a, b) => b.length - a.length);
  ordered.forEach((tables, i) => {
    const root = tables[0].root;
    const key = i === 0 ? 'db:sqlalchemy' : `db:sqlalchemy:${root.name}`;
    const files = [...new Set(tables.map((t) => t.file))].sort();
    schema.databases.push({ key, orm: 'sqlalchemy', dialect: reader.dialect(new Set(files)), files, file: root.file, line: root.line, rootName: root.name });
    for (const { root: _root, ...t } of tables) schema.tables.push({ ...t, key: `db:sqlalchemy.${t.model}`, database: key });
  });

  // Prisma: one database per schema.
  if (prismaFiles.length) {
    const prisma = readPrisma(prismaFiles);
    if (prisma.models.length) {
      schema.databases.push({
        key: 'db:prisma',
        orm: 'prisma',
        dialect: providerName(prisma.provider),
        files: prismaFiles.map((f) => f.path).sort(),
        file: prisma.file ?? prismaFiles[0].path,
        line: prisma.datasourceLine,
      });
      for (const m of prisma.models) schema.tables.push({ ...m, key: `db:prisma.${prismaAccessor(m.model)}`, database: 'db:prisma' });
    }
  }

  // Several databases with the same name ("PostgreSQL"): each is named by its base as well.
  const names = new Map<string, number>();
  for (const db of schema.databases) names.set(databaseName(db), (names.get(databaseName(db)) ?? 0) + 1);
  for (const db of schema.databases) if ((names.get(databaseName(db)) ?? 0) > 1 && db.rootName) db.label = db.rootName;

  linkTables(schema);
  return schema;
}

/**
 * Foreign keys point at table names, relations at model names: both are resolved to table boxes here.
 * A relation with no cardinality written takes it from the foreign keys.
 */
export function linkTables(schema: DbSchema): void {
  const byDb = new Map<string, SchemaTable[]>();
  for (const t of schema.tables) byDb.set(t.database, [...(byDb.get(t.database) ?? []), t]);
  for (const tables of byDb.values()) {
    const byTable = new Map(tables.map((t) => [t.tableName, t]));
    const byModel = new Map(tables.map((t) => [t.model, t]));
    const find = (name: string) => byModel.get(name) ?? byTable.get(name) ?? null;
    for (const t of tables) {
      for (const c of t.columns) {
        // ForeignKey(Review.id) and Prisma's @relation name a model: show the table name instead.
        if (c.foreignKey && !byTable.has(c.foreignKey.table)) {
          const m = byModel.get(c.foreignKey.table);
          if (m) c.foreignKey = { ...c.foreignKey, table: m.tableName };
        }
      }
    }
    for (const t of tables) {
      for (const r of t.relations) {
        const target = find(r.target);
        r.targetKey = target?.key ?? null;
        if (r.cardinality === null && target) {
          // This table holds a key to the other: many of these point at one of it.
          const holdsKey = t.columns.some((c) => c.foreignKey?.table === target.tableName);
          r.cardinality = holdsKey ? 'one' : 'many';
        }
        const keyed = target
          ? t.columns.some((c) => c.foreignKey?.table === target.tableName) || target.columns.some((c) => c.foreignKey?.table === t.tableName)
          : false;
        // A custom join only counts as "no foreign key" when neither table has one to the other.
        if (r.custom && keyed) r.custom = false;
        // Prisma's implicit many-to-many (`tags Tag[]` and `posts Post[]`): a hidden join table `_PostToTag`.
        if (t.orm === 'prisma' && target && !keyed && !r.through && r.cardinality === 'many') {
          const back = target.relations.some((x) => x.target === t.model && x.cardinality === 'many');
          if (back) r.through = `_${[t.model, target.model].sort().join('To')}`;
        }
      }
    }
  }
}

/** Database and table boxes on the graph. Existing per-model boxes are replaced by the table boxes. */
export function addSchemaNodes(graph: ParserGraph, schema: DbSchema): void {
  for (const db of schema.databases) {
    const tables = schema.tables.filter((t) => t.database === db.key);
    graph.nodes.set(db.key, databaseNode(db, tables));
  }
  for (const t of schema.tables) graph.nodes.set(t.key, tableNode(t));
}

function databaseNode(db: SchemaDatabase, tables: SchemaTable[]): GraphNode {
  return {
    ...emptyNode(db.key, databaseName(db)),
    filePath: db.file,
    startLine: db.line,
    endLine: db.line,
    signature: `${tables.length} ${tables.length === 1 ? 'table' : 'tables'}`,
    // Its summary is rewritten when the list of tables changes.
    bodyHash: hash([db.dialect, ...tables.map((t) => t.tableName).sort()]),
  };
}

function tableNode(t: SchemaTable): GraphNode {
  return {
    ...emptyNode(t.key, t.model),
    filePath: t.file,
    startLine: t.startLine,
    endLine: t.endLine,
    signature: t.tableName,
    // Its description is rewritten when its columns or relations change.
    bodyHash: schemaHash(t),
  };
}

export function schemaHash(t: SchemaTable): string {
  return hash([
    t.tableName,
    ...t.columns.map((c) => [c.name, c.type, c.primaryKey, c.nullable, c.unique, c.foreignKey?.table, c.foreignKey?.column].join('|')),
    ...t.relations.map((r) => [r.name, r.target, r.cardinality, r.through].join('|')),
    ...t.constraints,
  ]);
}

function hash(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

function emptyNode(key: string, name: string): GraphNode {
  return {
    symbolKey: key,
    kind: 'db',
    name,
    filePath: null,
    httpMethod: null,
    routePath: null,
    routePathResolved: null,
    startLine: null,
    endLine: null,
    signature: null,
    params: null,
    returnsType: null,
    throws: null,
    isAsync: false,
    isExported: false,
    bodyHash: null,
    bodySig: null,
  };
}
