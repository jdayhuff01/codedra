// Rule table: calls into known packages become `db` or `external` nodes (spec §4b, last paragraph).
// Everything else in node_modules / site-packages / the standard library is left off the map.
import type { Expr } from '../parser/types';

export interface PackageValue {
  pkg: string;
  /** Member path after the import or the last instance creation: `prisma.order.create` → ['order', 'create']. */
  path: string[];
  /** Set when the value is an instance (`new PrismaClient()`, `AsyncSessionLocal()`). */
  instanceOf: string | null;
}

/** `access`: whether a database call reads or writes (Database Schema plan), when the call says. */
export type Classified = { kind: 'db' | 'external'; key: string; name: string; access?: Access } | null;
export type Access = 'read' | 'write';

const SQLALCHEMY_READS = new Set(['get', 'scalars', 'scalar', 'stream', 'stream_scalars', 'refresh']);
const SQLALCHEMY_WRITES = new Set(['add', 'add_all', 'delete', 'merge']);
const PRISMA_READ = /^(find\w*|count|aggregate|groupBy)$/;
const PRISMA_WRITE = /^(create\w*|update\w*|upsert|delete\w*)$/;
/** Mongoose, Sequelize, TypeORM and Knex share these names. */
const GENERIC_READ = /^(find\w*|get\w*|count\w*|aggregate|select|where|first|exists)$/;
const GENERIC_WRITE = /^(insert\w*|create\w*|update\w*|upsert|delete\w*|destroy|remove|save|bulkCreate|bulkWrite|replaceOne|increment|decrement|truncate)$/;

/** Package (npm name, or top-level Python module) → name used in `ext:<name>`. */
const EXTERNAL_PACKAGES: Record<string, string> = {
  stripe: 'stripe',
  bull: 'bull',
  bullmq: 'bullmq',
  axios: 'axios',
  'node-fetch': 'http',
  got: 'http',
  undici: 'http',
  httpx: 'httpx',
  requests: 'requests',
  aiohttp: 'aiohttp',
  openai: 'openai',
  '@anthropic-ai/sdk': 'anthropic',
  anthropic: 'anthropic',
  twilio: 'twilio',
  '@sendgrid/mail': 'sendgrid',
  sendgrid: 'sendgrid',
  nodemailer: 'email',
  resend: 'resend',
  'firebase-admin': 'firebase',
  firebase_admin: 'firebase',
  // Frontend services (spec §4e step 5)
  firebase: 'firebase',
  '@supabase/supabase-js': 'supabase',
  '@react-native-google-signin/google-signin': 'google-sign-in',
  'expo-auth-session': 'oauth',
  '@stripe/stripe-js': 'stripe',
  '@stripe/stripe-react-native': 'stripe',
  'aws-sdk': 'aws',
  boto3: 'aws',
  '@slack/web-api': 'slack',
  slack_sdk: 'slack',
  '@octokit/rest': 'github',
  kafkajs: 'kafka',
  amqplib: 'rabbitmq',
  pika: 'rabbitmq',
};

/** Generic database clients: any call on an instance becomes `db:<name>`. */
const DB_PACKAGES: Record<string, string> = {
  pg: 'postgres',
  postgres: 'postgres',
  mysql: 'mysql',
  mysql2: 'mysql',
  knex: 'knex',
  sequelize: 'sequelize',
  typeorm: 'typeorm',
  mongodb: 'mongodb',
  mongoose: 'mongodb',
  redis: 'redis',
  ioredis: 'redis',
  'better-sqlite3': 'sqlite',
  sqlite3: 'sqlite',
  psycopg2: 'postgres',
  psycopg: 'postgres',
  asyncpg: 'postgres',
  pymongo: 'mongodb',
  motor: 'mongodb',
};

/** SQLAlchemy session methods that read or write the database. commit/flush/rollback aren't mapped. */
const SQLALCHEMY_OPS = new Set(['execute', 'scalars', 'scalar', 'get', 'add', 'add_all', 'delete', 'merge', 'refresh', 'stream', 'stream_scalars']);
const SQLALCHEMY_STATEMENTS = new Set(['select', 'update', 'delete', 'insert']);

/**
 * Classifies a call on a package value. `modelOf` finds the SQLAlchemy model a call works on
 * (from `select(Model)` in the arguments, or the type of an `add(obj)` argument).
 */
export function classifyPackageCall(
  value: PackageValue,
  args: readonly Expr[],
  modelOf: (args: readonly Expr[]) => string | null,
): Classified {
  const { pkg, path, instanceOf } = value;
  const last = path[path.length - 1] ?? instanceOf ?? '';
  // Constructors (`new Stripe()`, `httpx.AsyncClient()`) set things up; they aren't calls to the service.
  if (/^[A-Z]/.test(last) && !instanceOf) return null;

  if (pkg === '@prisma/client' && instanceOf) {
    const model = path[0];
    if (!model) return null;
    if (model.startsWith('$')) return { kind: 'db', key: 'db:prisma', name: 'prisma', ...accessOf(model, /^\$query/, /^\$execute/) };
    return { kind: 'db', key: `db:prisma.${model}`, name: `prisma.${model}`, ...accessOf(path[1] ?? '', PRISMA_READ, PRISMA_WRITE) };
  }
  if (pkg === 'sqlalchemy' || pkg === 'sqlmodel') {
    // Only sessions (AsyncSession, Session, sessionmaker()): `result.scalars()` on a query result isn't a DB call.
    if (!instanceOf || !/session/i.test(instanceOf) || path.length !== 1 || !SQLALCHEMY_OPS.has(last)) return null;
    const model = modelOf(args);
    const access = sqlalchemyAccess(last, args);
    return model
      ? { kind: 'db', key: `db:sqlalchemy.${model}`, name: model, ...(access ? { access } : {}) }
      : { kind: 'db', key: 'db:sqlalchemy', name: 'SQL', ...(access ? { access } : {}) };
  }
  const db = DB_PACKAGES[pkg];
  if (db) return instanceOf || path.length > 1 ? { kind: 'db', key: `db:${db}`, name: db, ...accessOf(last, GENERIC_READ, GENERIC_WRITE) } : null;
  const ext = EXTERNAL_PACKAGES[pkg]
    ?? (pkg.startsWith('@aws-sdk/') ? 'aws' : pkg.startsWith('@google-cloud/') ? 'gcp' : pkg.startsWith('@react-native-firebase/') ? 'firebase' : null);
  if (ext) return { kind: 'external', key: `ext:${ext}`, name: ext };
  return null;
}

function accessOf(method: string, read: RegExp, write: RegExp): { access?: Access } {
  if (write.test(method)) return { access: 'write' };
  if (read.test(method)) return { access: 'read' };
  return {};
}

/** `session.add(x)` writes; `session.execute(select(...))` reads; `execute(update(...))` writes. */
export function sqlalchemyAccess(op: string, args: readonly Expr[]): Access | null {
  if (SQLALCHEMY_WRITES.has(op)) return 'write';
  if (SQLALCHEMY_READS.has(op)) return 'read';
  if (op !== 'execute' && op !== 'scalars' && op !== 'scalar') return null;
  const statement = statementKind(args);
  if (!statement) return null;
  return statement === 'select' ? 'read' : 'write';
}

/** The outermost select/update/delete/insert in the arguments. */
function statementKind(args: readonly Expr[]): string | null {
  const visit = (e: Expr): string | null => {
    if (e.k === 'call') {
      const callee = e.callee;
      const name = callee.k === 'id' ? callee.name : callee.k === 'mem' ? callee.prop : '';
      if (SQLALCHEMY_STATEMENTS.has(name)) return name;
      return visit(callee) ?? e.args.map(visit).find(Boolean) ?? null;
    }
    if (e.k === 'mem') return visit(e.obj);
    return null;
  };
  for (const a of args) {
    const s = visit(a);
    if (s) return s;
  }
  return null;
}

const SQLALCHEMY_JOINS = new Set(['join', 'outerjoin', 'join_from']);

/**
 * Every model a select statement reads besides its first: other columns and aggregates
 * (`select(Track, Album.title, func.avg(Rating.rating))`) and joined tables (`.join(ArtistCredit, ...)`).
 * Names as written; the caller keeps those that are project classes. Filters (`where`) are text, so
 * a model named only in a filter isn't counted.
 */
export function sqlalchemySelectModels(args: readonly Expr[]): string[] {
  const out: string[] = [];
  const add = (e: Expr | undefined) => {
    if (!e) return;
    if (e.k === 'id' && /^[A-Z]/.test(e.name)) out.push(e.name);
    else if (e.k === 'mem') {
      // Album.title → Album; Album.title.label("x") is a call on a member, handled below.
      let obj: Expr = e;
      while (obj.k === 'mem') obj = obj.obj;
      if (obj.k === 'id' && /^[A-Z]/.test(obj.name)) out.push(obj.name);
      else if (obj.k === 'call') add(obj);
    } else if (e.k === 'call') {
      // func.avg(X.rating), Album.title.label("t"), aliased(X)
      add(e.callee.k === 'mem' ? e.callee.obj : undefined);
      e.args.forEach(add);
    }
  };
  const visit = (e: Expr) => {
    if (e.k === 'call') {
      const callee = e.callee;
      const name = callee.k === 'id' ? callee.name : callee.k === 'mem' ? callee.prop : '';
      if (name === 'select') e.args.forEach(add);
      if (SQLALCHEMY_JOINS.has(name)) add(e.args[0]);
      if (name === 'join_from') add(e.args[1]);
      visit(callee);
      e.args.forEach(visit);
    } else if (e.k === 'mem') visit(e.obj);
  };
  args.forEach(visit);
  return [...new Set(out)];
}

/** Global functions that reach outside the app. */
export function classifyGlobalCall(name: string): Classified {
  if (name === 'fetch') return { kind: 'external', key: 'ext:http', name: 'http' };
  return null;
}

/** First `select(Model)` / `update(Model)` / `delete(Model)` / `insert(Model)` inside the arguments. */
export function sqlalchemyStatementModel(args: readonly Expr[]): string | null {
  const visit = (e: Expr): string | null => {
    if (e.k === 'call') {
      const callee = e.callee;
      const name = callee.k === 'id' ? callee.name : callee.k === 'mem' ? callee.prop : '';
      if (SQLALCHEMY_STATEMENTS.has(name) && e.args[0]) {
        const target = e.args[0];
        if (target.k === 'id') return target.name;
        if (target.k === 'mem' && target.obj.k === 'id') return target.obj.name; // select(Album.id) → Album
      }
      return visit(callee) ?? e.args.map(visit).find(Boolean) ?? null;
    }
    if (e.k === 'mem') return visit(e.obj);
    return null;
  };
  for (const a of args) {
    const m = visit(a);
    if (m) return m;
  }
  return null;
}
