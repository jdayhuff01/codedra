// BriefAgent (spec §4): explores the codebase with read-only tools and writes the app brief, the
// shared context for every description. Saved to .flowmap/app-brief.md, which the user can edit; an
// existing brief is reused, never overwritten.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { BetaContentBlock, BetaMessageParam, BetaTool, BetaToolResultBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { checkStop, type LlmClient } from './client';
import type { Digest } from './digest';
import { WorkspaceTools } from './workspaceTools';

export const BRIEF_PATH = '.flowmap/app-brief.md';

const MAX_TURNS = 24;
/** Stop exploring once this many input tokens (cached or not) have been sent in total. */
const MAX_INPUT_TOKENS = 600_000;

export interface AppBrief {
  purpose: string;
  users: string[];
  features: { name: string; description: string }[];
  domain_terms: { term: string; meaning: string }[];
  architecture: string;
  data: string;
  external_services: { name: string; used_for: string }[];
  conventions: string[];
  open_questions: string[];
}

export interface BriefResult {
  text: string;
  hash: string;
  /** False when an existing brief file was reused. */
  generated: boolean;
}

const SYSTEM = `You are writing the app brief for FlowMap, a tool that turns a codebase into a map of its routes and functions, with a plain-English description of each one.

The brief is the shared context for describing every function in this codebase. Readers of those descriptions understand software but haven't read this code. So the brief must explain what the app is for, who uses it, its main features, the words it uses for things in its domain, and how it's built.

How to work:
- Start from the parser summary and route table below. They are accurate for structure, but say nothing about purpose.
- Read the README if there is one, the dependency manifests, the app's entry point, and a few representative routes, services and data models. Use glob and grep to find things rather than listing every folder.
- Aim for about 10 to 15 tool calls. You don't need to read everything: the brief is a summary, and each function will be described later from its own code.
- Never guess. If something can't be worked out from the code, put it in open_questions.
- When you're done, call submit_app_brief once. Plain, direct language; no marketing tone.`;

const TOOLS: BetaTool[] = [
  tool('list_dir', 'List a folder in the workspace. Folders end with "/". Dependency and build folders are left out.', {
    path: { type: 'string', description: 'Folder relative to the workspace root, e.g. "src" or "." for the root.' },
  }),
  tool('glob', 'Find files by path pattern, e.g. "**/*.py", "src/routes/*.ts" or "README*".', {
    pattern: { type: 'string' },
  }),
  tool('grep', 'Search file contents with a regular expression. Returns matching lines as file:line: text.', {
    pattern: { type: 'string', description: 'JavaScript regular expression.' },
    path_glob: { type: ['string', 'null'], description: 'Only search files matching this glob, or null for all files.' },
  }),
  tool('read_file', 'Read a file (up to 400 lines per call), with line numbers.', {
    path: { type: 'string' },
    start_line: { type: ['integer', 'null'], description: '1-based first line, or null for the start.' },
    end_line: { type: ['integer', 'null'], description: 'Last line, or null.' },
  }),
  tool('get_route_table', "Every route the parser found: method, path, file, and its middleware chain and handler.", {}),
  tool('get_parser_summary', 'Folders, languages, counts, dependencies, and the databases and services the code calls.', {}),
  tool('submit_app_brief', 'Submit the finished app brief. Call this once, at the end.', {
    purpose: { type: 'string', description: 'What the app is and what problem it solves, in 2-4 sentences.' },
    users: { type: 'array', items: { type: 'string' }, description: 'Who uses it, e.g. "listeners who review albums".' },
    features: {
      type: 'array',
      items: obj({ name: { type: 'string' }, description: { type: 'string' } }),
      description: 'The main features, as a user would see them.',
    },
    domain_terms: {
      type: 'array',
      items: obj({ term: { type: 'string' }, meaning: { type: 'string' } }),
      description: 'Words this app uses with a specific meaning (e.g. "release status").',
    },
    architecture: { type: 'string', description: 'How it is built: framework, layers, how a request flows, background jobs.' },
    data: { type: 'string', description: 'What it stores and where.' },
    external_services: { type: 'array', items: obj({ name: { type: 'string' }, used_for: { type: 'string' } }) },
    conventions: { type: 'array', items: { type: 'string' }, description: 'Naming and code patterns that help read the code.' },
    open_questions: { type: 'array', items: { type: 'string' }, description: "Things that couldn't be worked out from the code." },
  }),
];

/** Returns the existing brief if there is one, otherwise runs the agent and writes it. */
export async function ensureBrief(options: {
  root: string;
  projectName: string;
  llm: LlmClient;
  model: string;
  digest: Digest;
  files: readonly string[];
  signal?: AbortSignal;
}): Promise<BriefResult> {
  const file = path.join(options.root, BRIEF_PATH);
  try {
    const text = await fs.readFile(file, 'utf8');
    if (text.trim()) return { text, hash: hashOf(text), generated: false };
  } catch {
    // no brief yet
  }
  const brief = await runBriefAgent(options);
  const text = renderBrief(options.projectName, brief);
  await writeBrief(options.root, text);
  return { text, hash: hashOf(text), generated: true };
}

export async function runBriefAgent(options: {
  llm: LlmClient;
  model: string;
  digest: Digest;
  root: string;
  files: readonly string[];
  signal?: AbortSignal;
}): Promise<AppBrief> {
  const tools = new WorkspaceTools(options.root, options.files);
  const messages: BetaMessageParam[] = [
    {
      role: 'user',
      content: `Parser summary:\n${options.digest.summary}\n\nRoute table:\n${options.digest.routeTable}\n\nExplore the codebase and write the app brief.`,
    },
  ];
  let inputTokens = 0;
  let nudged = false;

  for (let turn = 0; turn < MAX_TURNS + 2; turn++) {
    const outOfBudget = turn >= MAX_TURNS || inputTokens > MAX_INPUT_TOKENS;
    if (outOfBudget && !nudged) {
      nudged = true;
      messages.push({ role: 'user', content: 'That is enough exploring. Call submit_app_brief now with what you know, and list the rest under open_questions.' });
    }
    const message = await options.llm.request({
      purpose: 'brief',
      model: options.model,
      system: [SYSTEM],
      messages,
      tools: TOOLS,
      maxTokens: 16_000,
      effort: 'medium',
      signal: options.signal,
      cacheConversation: true,
    });
    inputTokens += message.usage.input_tokens + (message.usage.cache_read_input_tokens ?? 0) + (message.usage.cache_creation_input_tokens ?? 0);
    checkStop(message);
    messages.push({ role: 'assistant', content: message.content as BetaContentBlock[] });

    const calls = message.content.filter((b): b is Extract<BetaContentBlock, { type: 'tool_use' }> => b.type === 'tool_use');
    const submit = calls.find((c) => c.name === 'submit_app_brief');
    if (submit) {
      const brief = validateBrief(submit.input);
      if (brief) return brief;
    }
    if (calls.length === 0) {
      if (nudged) break;
      messages.push({ role: 'user', content: 'Please call submit_app_brief with the brief.' });
      nudged = true;
      continue;
    }
    const results: BetaToolResultBlockParam[] = [];
    for (const call of calls) {
      const input = (call.input ?? {}) as Record<string, unknown>;
      let content: string;
      let isError = false;
      if (call.name === 'submit_app_brief') {
        content = 'The brief is missing required fields. Fill in every field and call submit_app_brief again.';
        isError = true;
      } else if (outOfBudget) {
        content = 'No more exploring: call submit_app_brief now.';
        isError = true;
      } else {
        content = await runTool(tools, options.digest, call.name, input);
        isError = content.startsWith('Error:');
      }
      results.push({ type: 'tool_result', tool_use_id: call.id, content, ...(isError ? { is_error: true } : {}) });
    }
    messages.push({ role: 'user', content: results });
  }
  throw new Error("The app brief agent didn't submit a brief.");
}

async function runTool(tools: WorkspaceTools, digest: Digest, name: string, input: Record<string, unknown>): Promise<string> {
  const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : null);
  const n = (k: string) => (typeof input[k] === 'number' ? (input[k] as number) : null);
  switch (name) {
    case 'list_dir':
      return tools.listDir(s('path') ?? '.');
    case 'glob':
      return s('pattern') ? tools.glob(s('pattern')!) : 'Error: pattern is required.';
    case 'grep':
      return s('pattern') ? tools.grep(s('pattern')!, s('path_glob')) : 'Error: pattern is required.';
    case 'read_file':
      return s('path') ? tools.readFile(s('path')!, n('start_line'), n('end_line')) : 'Error: path is required.';
    case 'get_route_table':
      return digest.routeTable;
    case 'get_parser_summary':
      return digest.summary;
    default:
      return `Error: unknown tool ${name}.`;
  }
}

/** Checks a submitted brief has every field with the right type. Returns null if not. */
export function validateBrief(input: unknown): AppBrief | null {
  if (!input || typeof input !== 'object') return null;
  const b = input as Record<string, unknown>;
  const isStr = (v: unknown) => typeof v === 'string';
  const strList = (v: unknown) => Array.isArray(v) && v.every(isStr);
  const pairList = (v: unknown, a: string, c: string) =>
    Array.isArray(v) && v.every((x) => x && typeof x === 'object' && isStr((x as Record<string, unknown>)[a]) && isStr((x as Record<string, unknown>)[c]));
  if (!isStr(b.purpose) || !(b.purpose as string).trim() || !isStr(b.architecture) || !isStr(b.data)) return null;
  if (!strList(b.users) || !strList(b.conventions) || !strList(b.open_questions)) return null;
  if (!pairList(b.features, 'name', 'description') || !pairList(b.domain_terms, 'term', 'meaning') || !pairList(b.external_services, 'name', 'used_for')) {
    return null;
  }
  return b as unknown as AppBrief;
}

export function renderBrief(projectName: string, b: AppBrief): string {
  const list = (items: string[]) => (items.length ? items.map((i) => `- ${i}`).join('\n') : '- (none)');
  return `# App brief: ${projectName}

<!-- Written by FlowMap from the code. Edit it freely: FlowMap uses your version as the context for every description, and never overwrites it. Delete this file to have it written again. -->

## What it is
${b.purpose}

## Who uses it
${list(b.users)}

## Main features
${list(b.features.map((f) => `**${f.name}**: ${f.description}`))}

## Domain terms
${list(b.domain_terms.map((t) => `**${t.term}**: ${t.meaning}`))}

## How it's built
${b.architecture}

## Data
${b.data}

## External services
${list(b.external_services.map((s) => `**${s.name}**: ${s.used_for}`))}

## Conventions
${list(b.conventions)}

## Open questions
${list(b.open_questions)}
`;
}

async function writeBrief(root: string, text: string): Promise<void> {
  const dir = path.join(root, '.flowmap');
  await fs.mkdir(dir, { recursive: true });
  // Hand-off packages stay local; the brief is committed so the team shares it.
  const ignore = path.join(dir, '.gitignore');
  try {
    await fs.access(ignore);
  } catch {
    await fs.writeFile(ignore, 'handoffs/\n');
  }
  await fs.writeFile(path.join(root, BRIEF_PATH), text);
}

export function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function tool(name: string, description: string, properties: Record<string, unknown>): BetaTool {
  return {
    name,
    description,
    strict: true,
    input_schema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
  };
}

function obj(properties: Record<string, unknown>): Record<string, unknown> {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}
