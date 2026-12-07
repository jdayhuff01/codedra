// Reads `.prisma` schema files: datasource, models, fields and their attributes (Database Schema plan).
// The format is small and regular, so a line reader is enough; no grammar is needed.
import type { SchemaColumn, SchemaRelation, SchemaTable } from './model';

export interface PrismaSchema {
  /** `postgresql`, `mysql`, `sqlite`… from the datasource block. */
  provider: string | null;
  datasourceLine: number | null;
  file: string | null;
  models: Omit<SchemaTable, 'key' | 'database'>[];
  enums: string[];
}

const PROVIDERS: Record<string, string> = {
  postgresql: 'PostgreSQL',
  postgres: 'PostgreSQL',
  mysql: 'MySQL',
  sqlite: 'SQLite',
  sqlserver: 'SQL Server',
  mongodb: 'MongoDB',
  cockroachdb: 'CockroachDB',
};

export function providerName(provider: string | null): string | null {
  return provider ? PROVIDERS[provider] ?? provider : null;
}

/** Reads every file of a Prisma schema (one file, or a `prismaSchemaFolder` of several). */
export function readPrisma(files: readonly { path: string; text: string }[]): PrismaSchema {
  const out: PrismaSchema = { provider: null, datasourceLine: null, file: null, models: [], enums: [] };
  const drafts: { file: string; name: string; start: number; end: number; lines: { text: string; line: number }[] }[] = [];
  for (const { path, text } of files) {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const head = /^\s*(model|enum|datasource|view|type)\s+(\w+)\s*\{/.exec(stripComment(lines[i]));
      if (!head) continue;
      const body: { text: string; line: number }[] = [];
      let j = i + 1;
      for (; j < lines.length && !/^\s*\}/.test(lines[j]); j++) {
        const t = stripComment(lines[j]).trim();
        if (t) body.push({ text: t, line: j + 1 });
      }
      const [, kind, name] = head;
      if (kind === 'datasource') {
        const provider = body.map((b) => /^provider\s*=\s*"([^"]+)"/.exec(b.text)?.[1]).find(Boolean) ?? null;
        out.provider ??= provider;
        out.datasourceLine ??= i + 1;
        out.file ??= path;
      } else if (kind === 'enum') out.enums.push(name);
      else if (kind === 'model') drafts.push({ file: path, name, start: i + 1, end: j + 1, lines: body });
      i = j;
    }
  }
  const modelNames = new Set(drafts.map((d) => d.name));
  for (const d of drafts) out.models.push(readModel(d, modelNames));
  return out;
}

function readModel(
  d: { file: string; name: string; start: number; end: number; lines: { text: string; line: number }[] },
  modelNames: ReadonlySet<string>,
): Omit<SchemaTable, 'key' | 'database'> {
  const columns: SchemaColumn[] = [];
  const relations: SchemaRelation[] = [];
  const constraints: string[] = [];
  let tableName = d.name;
  // Scalar fields that hold a relation's foreign key: `authorId` in `@relation(fields: [authorId], …)`.
  const fkOf = new Map<string, { table: string; column: string | null; onDelete: string | null }>();
  for (const { text } of d.lines) {
    if (text.startsWith('@@')) continue;
    const f = /^(\w+)\s+(\w+)(\[\])?(\?)?\s*(.*)$/.exec(text);
    if (!f || !modelNames.has(f[2])) continue;
    const rel = /@relation\(([^)]*)\)/.exec(f[5]);
    if (!rel) continue;
    const fields = /fields:\s*\[([^\]]*)\]/.exec(rel[1])?.[1].split(',').map((s) => s.trim()).filter(Boolean) ?? [];
    const refs = /references:\s*\[([^\]]*)\]/.exec(rel[1])?.[1].split(',').map((s) => s.trim()).filter(Boolean) ?? [];
    const onDelete = /onDelete:\s*(\w+)/.exec(rel[1])?.[1] ?? null;
    fields.forEach((field, i) => fkOf.set(field, { table: f[2], column: refs[i] ?? null, onDelete: onDelete ? onDeleteText(onDelete) : null }));
  }
  for (const { text, line } of d.lines) {
    if (text.startsWith('@@')) {
      const map = /^@@map\(\s*"([^"]+)"/.exec(text);
      if (map) tableName = map[1];
      const rule = /^@@(id|unique|index)\(\s*(?:fields:\s*)?\[([^\]]*)\]/.exec(text);
      if (rule) constraints.push(`${rule[1] === 'id' ? 'primary key' : rule[1]} (${rule[2].split(',').map((s) => s.trim()).join(', ')})`);
      continue;
    }
    const f = /^(\w+)\s+(\w+)(\[\])?(\?)?\s*(.*)$/.exec(text);
    if (!f) continue;
    const [, name, type, list, optional, attrs] = f;
    if (modelNames.has(type)) {
      relations.push({
        name,
        target: type,
        targetKey: null,
        cardinality: list ? 'many' : 'one',
        custom: false,
        backPopulates: null,
        through: null,
        line,
      });
      continue;
    }
    const mapped = /@map\(\s*"([^"]+)"/.exec(attrs)?.[1] ?? null;
    const def = /@default\(((?:[^()]|\([^()]*\))*)\)/.exec(attrs)?.[1] ?? (/@updatedAt\b/.test(attrs) ? 'updatedAt' : null);
    columns.push({
      name: mapped ?? name,
      attr: mapped ? name : null,
      type: `${type}${list ? '[]' : ''}`,
      primaryKey: /@id\b/.test(attrs),
      nullable: Boolean(optional),
      unique: /@unique\b/.test(attrs),
      indexed: false,
      default: def,
      foreignKey: fkOf.get(name) ?? null,
      from: null,
      line,
    });
  }
  columns.sort((a, b) => Number(b.primaryKey) - Number(a.primaryKey));
  return { orm: 'prisma', model: d.name, tableName, file: d.file, startLine: d.start, endLine: d.end, columns, relations, constraints };
}

function onDeleteText(action: string): string {
  return action.replace(/([a-z])([A-Z])/g, '$1 $2').toUpperCase(); // SetNull → SET NULL
}

function stripComment(line: string): string {
  const i = line.indexOf('//');
  return i >= 0 ? line.slice(0, i) : line;
}

/** Prisma client accessor for a model: `Order` → `order` (`prisma.order.create`). */
export function prismaAccessor(model: string): string {
  return model.charAt(0).toLowerCase() + model.slice(1);
}
