// Describes the tables and databases read from the models (Database Schema plan): what each table holds,
// in the app's terms, and one summary per database. Runs before the function descriptions, so a function
// that writes a table is described knowing what the table is. One small call per table, written once and
// again only when its columns or relations change.
import type { LlmStore, SchemaTableTarget } from '../store/llmStore';
import { LlmCancelledError, LlmFatalError, type LlmClient } from './client';

const TABLE_SYSTEM = `You describe one database table for FlowMap, a code map that shows developers how their app works. Readers understand software but haven't read this code.

Write 1-3 plain sentences: what one row of this table stands for in the app (use the app's own terms from the brief), the columns that matter most, and how it links to other tables (e.g. "each comment belongs to a review and a user, and can reply to another comment"). Mention which parts of the app write it if that's useful. Don't list every column, don't repeat the types, and don't start with "This table".`;

const DATABASE_SYSTEM = `You summarise an app's database for FlowMap, a code map that shows developers how their app works. Write 2-3 plain sentences on what the app keeps in it, grouping the tables by what they're for (e.g. "music catalogue", "reviews and comments", "accounts and follows"). Use the app's terms from the brief. Don't list every table.`;

const SCHEMA = { type: 'object', additionalProperties: false, required: ['description'], properties: { description: { type: 'string' } } };

export interface SchemaDescribeResult {
  described: number;
  failed: number;
}

export async function describeSchema(o: {
  llm: LlmClient;
  store: LlmStore;
  projectId: string;
  model: string;
  brief: string;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}): Promise<SchemaDescribeResult> {
  const result: SchemaDescribeResult = { described: 0, failed: 0 };
  const tables = o.store.schemaTables(o.projectId).filter((t) => t.status !== 'done');
  const total = tables.length;
  let done = 0;
  if (total) o.onProgress?.(0, total);

  await Promise.all(
    tables.map(async (t) => {
      try {
        const reply = await o.llm.json<{ description: string }>(
          {
            purpose: 'describe_node',
            targetId: t.id,
            model: o.model,
            system: [TABLE_SYSTEM, `App brief:\n${o.brief}`],
            messages: [{ role: 'user', content: `${tablePrompt(t)}\n\nDescribe this table.` }],
            maxTokens: 2_000,
            effort: 'low',
            signal: o.signal,
          },
          SCHEMA,
        );
        if (!reply.description?.trim()) throw new Error('Empty description');
        o.store.writeDescription(t.id, { description: reply.description.trim(), inputs: [], outputs: [], bodyHash: t.bodyHash });
        result.described++;
      } catch (err) {
        if (err instanceof LlmFatalError || err instanceof LlmCancelledError || o.signal?.aborted) throw err;
        o.store.markDescriptionFailed(t.id);
        result.failed++;
      }
      o.onProgress?.(++done, total);
    }),
  );

  // Each database's summary, from its tables' descriptions.
  for (const db of o.store.schemaDatabases(o.projectId)) {
    if (db.status === 'done' || !db.tables.length) continue;
    try {
      const lines = db.tables.map((t) => `- ${t.name} (table ${t.tableName})${t.description ? `: ${t.description}` : ''}`);
      const reply = await o.llm.json<{ description: string }>(
        {
          purpose: 'describe_node',
          targetId: db.id,
          model: o.model,
          system: [DATABASE_SYSTEM, `App brief:\n${o.brief}`],
          messages: [{ role: 'user', content: `Database: ${db.name}, through ${db.orm === 'prisma' ? 'Prisma' : 'SQLAlchemy'}.\n\nTables:\n${lines.join('\n')}\n\nSummarise this database.` }],
          maxTokens: 2_000,
          effort: 'low',
          signal: o.signal,
        },
        SCHEMA,
      );
      if (!reply.description?.trim()) throw new Error('Empty description');
      o.store.writeDescription(db.id, { description: reply.description.trim(), inputs: [], outputs: [], bodyHash: db.bodyHash });
      result.described++;
    } catch (err) {
      if (err instanceof LlmFatalError || err instanceof LlmCancelledError || o.signal?.aborted) throw err;
      o.store.markDescriptionFailed(db.id);
      result.failed++;
    }
  }
  return result;
}

/** The schema as the model declares it, in a compact form. */
export function tablePrompt(t: SchemaTableTarget): string {
  const col = (c: SchemaTableTarget['columns'][number]) =>
    [
      `- ${c.name}`,
      c.type ? `: ${c.type}` : '',
      c.primaryKey ? ', primary key' : '',
      c.foreignKey ? `, refers to ${c.foreignKey.table}${c.foreignKey.column ? `.${c.foreignKey.column}` : ''}` : '',
      c.unique ? ', unique' : '',
      c.nullable && !c.primaryKey ? ', optional' : '',
    ].join('');
  const rel = (r: SchemaTableTarget['relations'][number]) =>
    `- ${r.name}: ${r.cardinality === 'many' ? 'many' : r.cardinality === 'one' ? 'one' : 'linked'} ${r.target}${r.through ? ` (through ${r.through})` : ''}${r.custom ? ' (custom join, no foreign key)' : ''}`;
  const used = [
    t.usedBy.writes.length ? `Written by: ${t.usedBy.writes.slice(0, 12).join(', ')}` : '',
    t.usedBy.reads.length ? `Read by: ${t.usedBy.reads.slice(0, 12).join(', ')}` : '',
    t.usedBy.other.length ? `Also used by: ${t.usedBy.other.slice(0, 8).join(', ')}` : '',
  ].filter(Boolean);
  return [
    `Table: ${t.tableName} (model ${t.model}, ${t.orm === 'prisma' ? 'Prisma' : 'SQLAlchemy'}${t.databaseName ? `, ${t.databaseName}` : ''})`,
    t.filePath ? `Defined in: ${t.filePath}${t.startLine ? `, line ${t.startLine}` : ''}` : '',
    `Columns:\n${t.columns.map(col).join('\n') || '(none found)'}`,
    t.relations.length ? `Relations:\n${t.relations.map(rel).join('\n')}` : '',
    t.constraints.length ? `Rules: ${t.constraints.join('; ')}` : '',
    used.length ? used.join('\n') : 'Nothing on the map reads or writes it.',
  ]
    .filter(Boolean)
    .join('\n');
}
