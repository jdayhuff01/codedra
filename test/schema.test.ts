// Database Schema plan: tables, columns and relations read from SQLAlchemy, SQLModel and Prisma models,
// reads and writes on the arrows into them, and the schema view, Inspector and Groups view data.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { indexWorkspace } from '../src/host/indexer/fileIndexer';
import { buildParserMap, type ParserMap } from '../src/host/scan/parserMap';
import type { SchemaTable } from '../src/host/schema/model';
import { readPrisma } from '../src/host/schema/prisma';
import { MapReader } from '../src/host/store/mapReader';
import { Store } from '../src/host/store/store';
import { FIXTURES, loadParsers, scanInto } from './helpers';

async function mapOf(folder: string, frameworks: string[]): Promise<ParserMap> {
  const root = path.join(FIXTURES, folder);
  const index = await indexWorkspace({ root });
  return buildParserMap({ root, files: index.files.filter((f) => f.status === 'pending').map((f) => f.path), parsers: await loadParsers(), frameworks });
}

let sql: ParserMap;
let prisma: ParserMap;

beforeAll(async () => {
  sql = await mapOf('schema-sqlalchemy', ['fastapi']);
  prisma = await mapOf('schema-prisma', ['express']);
});

const table = (map: ParserMap, key: string): SchemaTable => {
  const t = map.schema.tables.find((x) => x.key === key);
  if (!t) throw new Error(`no table ${key}`);
  return t;
};
const col = (t: SchemaTable, name: string) => t.columns.find((c) => c.name === name)!;
const rel = (t: SchemaTable, name: string) => t.relations.find((r) => r.name === name)!;

describe('SQLAlchemy and SQLModel models', () => {
  it('reads every model and nothing that only looks like one', () => {
    expect(sql.parseErrors).toEqual([]);
    expect(sql.schema.tables.map((t) => `${t.key} ${t.tableName}`).sort()).toEqual([
      'db:sqlalchemy.AuditLog audit_log',
      'db:sqlalchemy.Comment comments',
      'db:sqlalchemy.Hero hero',
      'db:sqlalchemy.Post posts',
      'db:sqlalchemy.Reaction reactions',
      'db:sqlalchemy.Team team',
      'db:sqlalchemy.User users',
      'db:sqlalchemy.audit_tags audit_tags',
    ]);
    // Never tables: the declarative base, a mixin, an abstract base, single-table inheritance, a
    // Pydantic shape, a dataclass, a SQLModel class without table=True, a test factory.
    const models = sql.schema.tables.map((t) => t.model);
    for (const name of ['Base', 'TimestampMixin', 'SoftDelete', 'PinnedPost', 'CommentOut', 'Bookmark', 'HeroBase', 'CommentFactory']) {
      expect(models).not.toContain(name);
    }
  });

  it('makes one database per declarative base, named by dialect and told apart by base', () => {
    expect(sql.schema.databases.map((d) => `${d.key} ${d.dialect} ${d.label ?? ''}`.trim())).toEqual([
      'db:sqlalchemy PostgreSQL Base',
      'db:sqlalchemy:SQLModel PostgreSQL SQLModel',
      'db:sqlalchemy:LegacyBase PostgreSQL LegacyBase',
    ]);
    expect(sql.graph.nodes.get('db:sqlalchemy')?.name).toBe('PostgreSQL (Base)');
    expect(sql.graph.nodes.get('db:sqlalchemy')?.signature).toBe('4 tables');
    expect(table(sql, 'db:sqlalchemy.Comment').database).toBe('db:sqlalchemy');
    expect(table(sql, 'db:sqlalchemy.Hero').database).toBe('db:sqlalchemy:SQLModel');
  });

  it('reads columns: types, keys, optional, defaults, foreign keys with their delete rule', () => {
    const c = table(sql, 'db:sqlalchemy.Comment');
    expect(c.columns.map((x) => x.name)).toEqual(['id', 'post_id', 'author_id', 'parent_id', 'body', 'created_at']);
    expect(col(c, 'id')).toMatchObject({ type: 'Integer', primaryKey: true, nullable: false, default: null });
    expect(col(c, 'post_id')).toMatchObject({ indexed: true, nullable: false, foreignKey: { table: 'posts', column: 'id', onDelete: 'CASCADE' } });
    expect(col(c, 'parent_id')).toMatchObject({ nullable: true, foreignKey: { table: 'comments' } });
    expect(col(table(sql, 'db:sqlalchemy.Post'), 'id')).toMatchObject({ type: 'UUID', primaryKey: true, default: 'uuid4' });
    expect(col(c, 'created_at')).toMatchObject({ type: 'DateTime', default: 'now()' });
    const u = table(sql, 'db:sqlalchemy.User');
    expect(col(u, 'email')).toMatchObject({ type: 'String(255)', unique: true });
    expect(col(u, 'handle').nullable).toBe(true);
    expect(u.constraints).toEqual(['unique (email, handle)']);
  });

  it('adds columns from mixins and abstract bases, after the table’s own', () => {
    expect(table(sql, 'db:sqlalchemy.User').columns.map((x) => `${x.name}${x.from ? `<${x.from}` : ''}`)).toEqual([
      'id', 'email', 'handle', 'created_at<TimestampMixin',
    ]);
    expect(col(table(sql, 'db:sqlalchemy.Post'), 'deleted_at')).toMatchObject({ from: 'SoftDelete', nullable: true });
    expect(col(table(sql, 'db:sqlalchemy.Hero'), 'name').from).toBe('HeroBase');
  });

  it('reads relations, one or many, and marks joins with no foreign key', () => {
    const c = table(sql, 'db:sqlalchemy.Comment');
    // Comment's relations name their target only in the type annotation (`Mapped["Post"]`).
    expect(rel(c, 'post')).toMatchObject({ targetKey: 'db:sqlalchemy.Post', cardinality: 'one', custom: false });
    expect(rel(c, 'replies')).toMatchObject({ targetKey: 'db:sqlalchemy.Comment', cardinality: 'many' });
    expect(rel(c, 'reactions')).toMatchObject({ targetKey: 'db:sqlalchemy.Reaction', cardinality: 'many', custom: true });
    expect(rel(table(sql, 'db:sqlalchemy.Post'), 'comments').cardinality).toBe('many');
    expect(rel(table(sql, 'db:sqlalchemy.Team'), 'heroes')).toMatchObject({ targetKey: 'db:sqlalchemy.Hero', cardinality: 'many' });
    expect(col(table(sql, 'db:sqlalchemy.Hero'), 'team_id').foreignKey).toMatchObject({ table: 'team', column: 'id' });
  });

  it('reads the older style: Column(), a renamed column, Table(), and a relation to a model that isn’t there', () => {
    const a = table(sql, 'db:sqlalchemy.AuditLog');
    expect(col(a, 'details')).toMatchObject({ attr: 'detail', nullable: true, type: 'String' });
    expect(col(a, 'action').nullable).toBe(false);
    expect(rel(a, 'tags')).toMatchObject({ target: 'AuditTag', targetKey: null, through: 'audit_tags' });
    const tags = table(sql, 'db:sqlalchemy.audit_tags');
    expect(tags.database).toBe('db:sqlalchemy:LegacyBase');
    expect(col(tags, 'audit_id')).toMatchObject({ primaryKey: true, foreignKey: { table: 'audit_log' } });
  });

  it('marks database calls as reads or writes', () => {
    const calls = sql.graph.edges.filter((e) => e.to.startsWith('db:')).map((e) => `${e.from.split('#')[1]} ${e.access} ${e.to}`);
    expect(calls.sort()).toEqual([
      'add_comment write db:sqlalchemy.Comment',
      'hide_post write db:sqlalchemy.Post',
      'list_comments read db:sqlalchemy.Comment',
      // A joined table is read too.
      'top_authors read db:sqlalchemy.Post',
      'top_authors read db:sqlalchemy.User',
    ]);
  });
});

describe('Prisma schema', () => {
  it('reads models, @@map names, and leaves enums out', () => {
    expect(prisma.parseErrors).toEqual([]);
    expect(prisma.schema.databases).toMatchObject([{ key: 'db:prisma', dialect: 'PostgreSQL', files: ['prisma/schema.prisma'] }]);
    expect(prisma.schema.tables.map((t) => `${t.key} ${t.model} ${t.tableName}`)).toEqual([
      'db:prisma.user User users',
      'db:prisma.profile Profile Profile',
      'db:prisma.post Post posts',
      'db:prisma.tag Tag Tag',
      'db:prisma.auditEvent AuditEvent AuditEvent',
    ]);
    expect(prisma.graph.nodes.get('db:prisma.post')?.name).toBe('Post');
  });

  it('reads fields, @map, defaults and foreign keys from @relation', () => {
    const u = table(prisma, 'db:prisma.user');
    expect(col(u, 'created_at')).toMatchObject({ attr: 'createdAt', type: 'DateTime', default: 'now()' });
    expect(col(u, 'name').nullable).toBe(true);
    expect(col(table(prisma, 'db:prisma.profile'), 'userId')).toMatchObject({ unique: true, foreignKey: { table: 'users', column: 'id', onDelete: 'CASCADE' } });
    expect(table(prisma, 'db:prisma.post').constraints).toEqual(['index (authorId, published)']);
  });

  it('finds the hidden join table of an implicit many-to-many', () => {
    expect(rel(table(prisma, 'db:prisma.post'), 'tags')).toMatchObject({ targetKey: 'db:prisma.tag', cardinality: 'many', through: '_PostToTag' });
    expect(rel(table(prisma, 'db:prisma.user'), 'profile').cardinality).toBe('one');
  });

  it('marks Prisma calls as reads or writes', () => {
    const calls = prisma.graph.edges.filter((e) => e.to.startsWith('db:')).map((e) => `${e.from.split('#')[1]} ${e.access} ${e.to}`);
    expect(calls.sort()).toEqual([
      'findUser read db:prisma.user',
      'listPosts read db:prisma.post',
      'publishPost write db:prisma.post',
      'publishPost write db:prisma.tag',
    ]);
  });

  it('ignores comments and reads a schema split over several files', () => {
    const s = readPrisma([
      { path: 'a.prisma', text: 'datasource db {\n  provider = "sqlite" // local\n}\n// model Ghost { id Int @id }\n' },
      { path: 'b.prisma', text: 'model Note {\n  id Int @id\n  body String // the text\n}\n' },
    ]);
    expect(s.provider).toBe('sqlite');
    expect(s.models.map((m) => m.model)).toEqual(['Note']);
    expect(s.models[0].columns.map((c) => c.name)).toEqual(['id', 'body']);
  });
});

describe('schema in the store and on the map', () => {
  let dir: string;
  let store: Store;
  let reader: MapReader;
  let projectId: string;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'codedra-schema-'));
    store = new Store(path.join(dir, 'db.sqlite'));
    const root = path.join(FIXTURES, 'schema-sqlalchemy');
    projectId = store.getOrCreateProject(root, 'schema').id;
    await scanInto(store, projectId, root, ['fastapi']);
    reader = new MapReader(store.sql);
  });
  afterAll(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const nodeId = (name: string) => reader.graph(projectId, null).nodes.find((n) => n.name === name)!.id;

  it('draws one database’s tables with foreign keys and code-only joins', () => {
    const g = reader.graph(projectId, null, null, { databaseId: nodeId('PostgreSQL (Base)') });
    expect(g.schemaView).toBeTruthy();
    expect(g.nodes.map((n) => n.name).sort()).toEqual(['Comment', 'Post', 'Reaction', 'User']);
    const name = new Map(g.nodes.map((n) => [n.id, n.name]));
    expect(g.edges.map((e) => `${name.get(e.from)}→${name.get(e.to)} ${e.label}${e.custom ? ' (dashed)' : ''}`).sort()).toEqual([
      'Comment→Comment parent_id · cascade',
      'Comment→Post post_id · cascade',
      'Comment→Reaction reactions · linked in code (dashed)',
      'Comment→User author_id · cascade',
      'Post→User author_id',
    ]);
    const comment = g.nodes.find((n) => n.name === 'Comment')!;
    expect(comment.table).toMatchObject({ tableName: 'comments', unused: false, reads: 1, writes: 1 });
    expect(g.nodes.find((n) => n.name === 'Reaction')!.table?.unused).toBe(true);
  });

  it('gives the Inspector a table’s columns, relations, what points at it and the code that uses it', () => {
    const d = reader.node(nodeId('Comment'))!;
    expect(d.table?.database?.name).toBe('PostgreSQL (Base)');
    expect(d.table?.columns).toHaveLength(6);
    expect(d.table?.relations.find((r) => r.name === 'reactions')).toMatchObject({ targetName: 'Reaction', custom: true });
    expect(d.table?.referencedBy).toEqual([{ id: nodeId('Comment'), name: 'Comment', column: 'parent_id' }]);
    expect(d.table?.uses.map((u) => `${u.name} ${u.access}`)).toEqual(['add_comment write', 'list_comments read']);
    const audit = reader.node(nodeId('AuditLog'))!;
    expect(audit.table?.relations[0]).toMatchObject({ targetId: null, targetName: 'AuditTag' });
  });

  it('gives a database its tables, and the Groups view its database boxes', () => {
    const db = reader.node(nodeId('PostgreSQL (Base)'))!;
    expect(db.database?.tables.map((t) => `${t.tableName}${t.unused ? ' (unused)' : ''}`)).toEqual(['comments', 'posts', 'reactions (unused)', 'users']);
    const groups = reader.groups(projectId);
    expect(groups.databases.map((d) => `${d.name}: ${d.tables}`)).toEqual(['PostgreSQL (Base): 4', 'PostgreSQL (LegacyBase): 2', 'PostgreSQL (SQLModel): 2']);
  });

  it('counts tables and databases for the Update button until they are described', () => {
    // 8 tables and 3 databases, on top of the functions.
    const before = reader.staleCount(projectId);
    const functions = store.sql.get("SELECT COUNT(*) AS n FROM nodes WHERE project_id = ? AND kind IN ('function', 'method')", [projectId]) as { n: number };
    expect(before).toBe(Number(functions.n) + 11);
  });

  it('keeps the schema and its IDs on a rescan', async () => {
    const id = nodeId('Comment');
    await scanInto(store, projectId, path.join(FIXTURES, 'schema-sqlalchemy'), ['fastapi']);
    expect(nodeId('Comment')).toBe(id);
    expect(reader.node(id)?.table?.columns).toHaveLength(6);
  });
});
