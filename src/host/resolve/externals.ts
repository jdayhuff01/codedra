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

export type Classified = { kind: 'db' | 'external'; key: string; name: string } | null;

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
    if (model.startsWith('$')) return { kind: 'db', key: 'db:prisma', name: 'prisma' };
    return { kind: 'db', key: `db:prisma.${model}`, name: `prisma.${model}` };
  }
  if (pkg === 'sqlalchemy' || pkg === 'sqlmodel') {
    // Only sessions (AsyncSession, Session, sessionmaker()): `result.scalars()` on a query result isn't a DB call.
    if (!instanceOf || !/session/i.test(instanceOf) || path.length !== 1 || !SQLALCHEMY_OPS.has(last)) return null;
    const model = modelOf(args);
    return model
      ? { kind: 'db', key: `db:sqlalchemy.${model}`, name: model }
      : { kind: 'db', key: 'db:sqlalchemy', name: 'SQL' };
  }
  const db = DB_PACKAGES[pkg];
  if (db) return instanceOf || path.length > 1 ? { kind: 'db', key: `db:${db}`, name: db } : null;
  const ext = EXTERNAL_PACKAGES[pkg]
    ?? (pkg.startsWith('@aws-sdk/') ? 'aws' : pkg.startsWith('@google-cloud/') ? 'gcp' : pkg.startsWith('@react-native-firebase/') ? 'firebase' : null);
  if (ext) return { kind: 'external', key: `ext:${ext}`, name: ext };
  return null;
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
