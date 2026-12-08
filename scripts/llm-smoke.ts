// Sends one tiny request for each structured-output shape Codedra uses, to check the API accepts the
// schemas (nullable fields, strict tools, effort, refusal fallback) before a real scan.
// Costs well under one cent on Haiku. Usage: ANTHROPIC_API_KEY=... npm run llm-smoke [model]
import { LlmClient } from '../src/host/llm/client';

async function main() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('Set ANTHROPIC_API_KEY first.');
  const model = process.argv[2] ?? 'claude-haiku-5-5';
  let cost = 0;
  const llm = new LlmClient(LlmClient.anthropicTransport(apiKey), (r) => {
    cost += r.costUsd;
    console.log(`  ${r.purpose.padEnd(14)} ${r.status} ${r.model} in=${r.usage.inputTokens} out=${r.usage.outputTokens} $${r.costUsd.toFixed(5)}${r.error ? ` ${r.error}` : ''}`);
  });
  const base = { model, system: ['You answer tersely.', 'Brief: a tiny test app.'], maxTokens: 2_000, effort: 'low' as const };

  // Structured output with nullable fields (gap fill shape).
  const gap = await llm.json<{ results: unknown[] }>(
    { ...base, purpose: 'gap_fill', messages: [{ role: 'user', content: 'Item 1: you cannot tell. Answer "none" with nulls.' }] },
    {
      type: 'object',
      additionalProperties: false,
      required: ['results'],
      properties: {
        results: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['item', 'decision', 'target', 'evidence_line'],
            properties: {
              item: { type: 'integer' },
              decision: { type: 'string', enum: ['edge', 'prefix', 'none'] },
              target: { type: ['string', 'null'] },
              evidence_line: { type: ['integer', 'null'] },
            },
          },
        },
      },
    },
  );
  console.log('gap fill shape:', JSON.stringify(gap));

  // Strict tool with nullable parameters (brief agent shape).
  const message = await llm.request({
    ...base,
    purpose: 'brief',
    messages: [{ role: 'user', content: 'Call read_file for README.md with null line numbers.' }],
    tools: [
      {
        name: 'read_file',
        description: 'Read a file.',
        strict: true,
        input_schema: {
          type: 'object',
          additionalProperties: false,
          required: ['path', 'start_line', 'end_line'],
          properties: { path: { type: 'string' }, start_line: { type: ['integer', 'null'] }, end_line: { type: ['integer', 'null'] } },
        },
      },
    ],
    cacheConversation: true,
  });
  console.log('tool call:', JSON.stringify(message.content.filter((b) => b.type === 'tool_use').map((b) => (b as { input: unknown }).input)));
  console.log(`total $${cost.toFixed(5)}`);
}

main().catch((err) => {
  console.error('FAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
