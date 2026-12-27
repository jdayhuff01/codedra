// The tools the model is offered (Phase 2 spec §3), and the dispatcher that turns a call by name into a
// method call. `map_search` reaches `MapTools.search()` only through this file.
//
// The list is the same on every turn of every session: the API caches it, and rejects a conversation whose
// tools changed underneath it.
import type { BetaTool } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { FileTools, ToolOutput } from './fileTools';
import type { MapTools } from './mapTools';

type Property =
  | { type: 'string'; description: string; enum?: string[] }
  | { type: 'integer'; description: string }
  | { type: 'array'; description: string; items: Property }
  | { type: 'object'; description: string; properties: Record<string, Property>; required: string[]; additionalProperties: false };

interface ToolDefinition {
  name: string;
  description: string;
  properties: Record<string, Property>;
  required: string[];
  /** Changes nothing, so several can run at once. */
  readOnly: boolean;
}

const text = (description: string): Property => ({ type: 'string', description });
const int = (description: string): Property => ({ type: 'integer', description });
const list = (description: string, items: Property): Property => ({ type: 'array', description, items });
const object = (description: string, properties: Record<string, Property>, required: string[]): Property => ({
  type: 'object',
  description,
  properties,
  required,
  additionalProperties: false,
});

const PLAN_STEP = object(
  'One step of the plan.',
  {
    title: text('A few words, e.g. "Add the health route".'),
    description: text('What will change and why, in a sentence or two.'),
    boxes: list('IDs of the map boxes this step changes.', text('A box ID.')),
    new_boxes: list(
      'Functions, routes, screens or tables this step will create.',
      object('A box that does not exist yet.', { name: text('Its name, e.g. "GET /health".'), file: text('The file it will go in.') }, ['name', 'file']),
    ),
  },
  ['title', 'description'],
);

const COMMAND_SHELL =
  process.platform === 'win32'
    ? 'Windows PowerShell 5.1. It has no && or ||: use ; or "if ($?) { }".'
    : 'bash.';

const DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'map_search',
    description: 'Search CodedraMap for routes, functions, screens and tables by name, route path or words in their descriptions. Boxes matching more of the words come first. If what you want is missing, search again with related terms: for "login" try "sign in", "auth" and "session". Returns box IDs for the other map tools. Usually the fastest way to find the code a request is about.',
    properties: { query: text('A few words, e.g. "cancel order". Not every word has to match.') },
    required: ['query'],
    readOnly: true,
  },
  {
    name: 'map_get_node',
    description: 'Everything the map knows about one box: what it does, where its code is, what calls it and what it calls.',
    properties: { id: text('A box ID from map_search or another map tool.') },
    required: ['id'],
    readOnly: true,
  },
  {
    name: 'map_get_flow',
    description: "A route's flow, step by step, with what is passed at each step.",
    properties: { route_id: text("The route's box ID.") },
    required: ['route_id'],
    readOnly: true,
  },
  {
    name: 'map_impact',
    description: 'What changing a box could affect: its callers up to the routes and screens, what it calls, and the tables it touches. Check this before changing code that other code depends on.',
    properties: { id: text('A box ID.') },
    required: ['id'],
    readOnly: true,
  },
  {
    name: 'map_changes',
    description: "How the map differs from the user's branch on GitHub, from your edits and theirs: boxes added, changed and removed, and arrows added and removed, with their IDs. Use it to check that your change reaches what you meant it to.",
    properties: {},
    required: [],
    readOnly: true,
  },
  {
    name: 'map_show',
    description: "Show the user how something works, on the map: it zooms to these boxes, fades the rest and numbers the steps, with your note and example data as a slide for each. Use it when they ask how something works. Follow the calls the map and the code show: a step with no arrow to or from an earlier step is marked \"not confirmed by the parser\". It changes only what is displayed.",
    properties: {
      title: text('A few words, e.g. "Placing an order".'),
      steps: list('The steps in order. A box may appear more than once.', object('One step.', { node_id: text('A box ID.'), note: text('One to three plain sentences: what happens here and what is done to the data.'), example: text('Example data arriving at this step, a few short lines such as JSON or a row. Make up realistic values, follow one example all the way through so the viewer sees it change, and never use real secrets or personal data.') }, ['node_id', 'note'])),
    },
    required: ['title', 'steps'],
    readOnly: true,
  },
  {
    name: 'map_add_link',
    description: "Add an arrow the parser can't see in your changed code, such as a callback or a dynamic call. You must quote the call exactly, and it's checked against the file.",
    properties: {
      from_id: text('The box that makes the call.'),
      to_id: text('The box that gets called.'),
      file: text('The file the call is in, relative to the workspace root.'),
      line: int('The line the call is on.'),
      call_text: text('The call exactly as written there.'),
    },
    required: ['from_id', 'to_id', 'file', 'line', 'call_text'],
    readOnly: false,
  },
  {
    name: 'map_set_description',
    description: 'Describe a box you added or edited, for the map. Do this once its code is finished: if the code changes again, the description is dropped. IDs come from map_changes.',
    properties: {
      id: text('A box you added or edited.'),
      description: text('What it does and why, in one to three plain sentences.'),
      inputs: list('What it takes in.', object('One input.', { name: text('Its name.'), meaning: text('What it is, in a few words.') }, ['name', 'meaning'])),
      outputs: list('What it gives back or writes.', object('One output.', { name: text('Its name.'), meaning: text('What it is, in a few words.') }, ['name', 'meaning'])),
    },
    required: ['id', 'description'],
    readOnly: false,
  },
  {
    name: 'read_file',
    description: 'Read a file with line numbers, at most 400 lines per call.',
    properties: {
      path: text('Relative to the workspace root.'),
      start_line: int('First line to read, counting from 1.'),
      end_line: int('Last line to read.'),
    },
    required: ['path'],
    readOnly: true,
  },
  {
    name: 'list_dir',
    description: 'List a folder. Folders end with "/". Dependency and build folders are left out.',
    properties: { path: text('Relative to the workspace root; "." for the root.') },
    required: ['path'],
    readOnly: true,
  },
  {
    name: 'glob',
    description: 'Find files by path pattern, e.g. "**/*.py" or "src/routes/*.ts".',
    properties: { pattern: text('A glob pattern.') },
    required: ['pattern'],
    readOnly: true,
  },
  {
    name: 'grep',
    description: 'Search file contents with a JavaScript regular expression. Returns file:line: text.',
    properties: { pattern: text('The regular expression.'), path_glob: text('Only search files matching this glob.') },
    required: ['pattern'],
    readOnly: true,
  },
  {
    name: 'edit_file',
    description: 'Replace one piece of text in a file. old_text must match the file exactly, including indentation, and appear only once.',
    properties: {
      path: text('Relative to the workspace root.'),
      old_text: text('The text to replace, without line numbers.'),
      new_text: text('The text to put in its place.'),
    },
    required: ['path', 'old_text', 'new_text'],
    readOnly: false,
  },
  {
    name: 'write_file',
    description: 'Create a file, or replace all of an existing one. Use edit_file to change part of a file.',
    properties: { path: text('Relative to the workspace root.'), content: text("The file's full contents.") },
    required: ['path', 'content'],
    readOnly: false,
  },
  {
    name: 'run_command',
    description: `Run a shell command in the workspace root, e.g. to run tests or a build. The shell is ${COMMAND_SHELL} Commands that do more than read may need the user's approval. Interactive commands and servers that never exit will time out.`,
    properties: {
      command: text('The command line.'),
      timeout_seconds: int('Stop it after this long. Default 120, at most 600.'),
    },
    required: ['command'],
    readOnly: false,
  },
  {
    name: 'enter_plan_mode',
    description: 'Switch to plan mode: read-only until the user approves a plan. Use it before a large or unclear change. You may already be in it.',
    properties: {},
    required: [],
    readOnly: false,
  },
  {
    name: 'exit_plan_mode',
    description: 'In plan mode, show the user your plan and wait for them to approve it or ask for changes. Look up the boxes it touches with the map tools first.',
    properties: {
      summary: text('What the change does, in two or three sentences.'),
      steps: list('The steps in order.', PLAN_STEP),
    },
    required: ['summary', 'steps'],
    readOnly: false,
  },
  {
    name: 'update_plan_step',
    description: "Record progress on the approved plan, so the user can follow along. Mark a step in_progress when you start it and done when it's finished.",
    properties: {
      step: int("The step's number, counting from 1."),
      status: { type: 'string', description: 'The new status.', enum: ['in_progress', 'done', 'skipped'] },
      note: text('Anything worth saying, e.g. why it was skipped.'),
    },
    required: ['step', 'status'],
    readOnly: false,
  },
];

export const AGENT_TOOLS: BetaTool[] = DEFINITIONS.map((d) => ({
  name: d.name,
  description: d.description,
  // Large file writes stream as they're written. The API then doesn't check the input, so `checkInput` does.
  eager_input_streaming: true,
  input_schema: { type: 'object', properties: d.properties, required: d.required, additionalProperties: false },
}));

/** Sessions started before their tool list was saved had only these. */
const ORIGINAL_TOOLS = new Set([
  'map_search', 'map_get_node', 'map_get_flow', 'map_impact', 'read_file', 'list_dir', 'glob', 'grep', 'edit_file', 'write_file', 'run_command',
]);
export const originalTools = (): BetaTool[] => AGENT_TOOLS.filter((t) => ORIGINAL_TOOLS.has(t.name));

export function isReadOnlyTool(name: string): boolean {
  return DEFINITIONS.find((d) => d.name === name)?.readOnly ?? false;
}

/** What's wrong with a tool call's input, or null if it can run. */
export function checkInput(name: string, input: unknown): string | null {
  const definition = DEFINITIONS.find((d) => d.name === name);
  if (!definition) return `There is no tool called ${name}.`;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'The input must be a JSON object.';
  return checkObject(input as Record<string, unknown>, definition.properties, definition.required, name, '');
}

function checkObject(
  given: Record<string, unknown>,
  properties: Record<string, Property>,
  required: readonly string[],
  tool: string,
  at: string,
): string | null {
  for (const key of required) {
    if (given[key] === undefined || given[key] === null) return `"${at}${key}" is required.`;
  }
  for (const [key, value] of Object.entries(given)) {
    const property = properties[key];
    if (!property) return `"${at}${key}" isn't an input of ${tool}.`;
    if (value === null && !required.includes(key)) continue;
    const problem = checkValue(value, property, tool, `${at}${key}`);
    if (problem) return problem;
  }
  return null;
}

function checkValue(value: unknown, property: Property, tool: string, at: string): string | null {
  switch (property.type) {
    case 'string':
      if (typeof value !== 'string') return `"${at}" must be a string.`;
      return property.enum && !property.enum.includes(value) ? `"${at}" must be one of: ${property.enum.join(', ')}.` : null;
    case 'integer':
      return Number.isInteger(value) ? null : `"${at}" must be a whole number.`;
    case 'array': {
      if (!Array.isArray(value)) return `"${at}" must be a list.`;
      for (const [i, item] of value.entries()) {
        const problem = checkValue(item, property.items, tool, `${at}[${i}]`);
        if (problem) return problem;
      }
      return null;
    }
    case 'object':
      if (!value || typeof value !== 'object' || Array.isArray(value)) return `"${at}" must be an object.`;
      return checkObject(value as Record<string, unknown>, property.properties, property.required, tool, `${at}.`);
  }
}

export interface ToolHandlers {
  files: FileTools;
  map: MapTools;
}

/** Runs one of the map tools that only read or display, or returns null. The MCP server runs these too. */
export function runMapTool(name: string, input: Record<string, unknown>, map: MapTools): ToolOutput | null {
  const str = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '');
  switch (name) {
    case 'map_search':
      return map.search(str('query'));
    case 'map_get_node':
      return map.getNode(str('id'));
    case 'map_get_flow':
      return map.getFlow(str('route_id'));
    case 'map_impact':
      return map.impact(str('id'));
    case 'map_changes':
      return map.changes();
    case 'map_show':
      return map.show(str('title'), input.steps as { node_id: string; note: string; example?: string }[]);
    default:
      return null;
  }
}

/** Runs a file or map tool. `run_command` needs the user's permission first, so the loop handles it. */
export async function runTool(name: string, input: Record<string, unknown>, { files, map }: ToolHandlers): Promise<ToolOutput> {
  const str = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '');
  const num = (key: string) => (typeof input[key] === 'number' ? (input[key] as number) : null);
  const fromMap = runMapTool(name, input, map);
  if (fromMap) return fromMap;
  switch (name) {
    case 'read_file':
      return files.readFile(str('path'), num('start_line'), num('end_line'));
    case 'list_dir':
      return files.listDir(str('path'));
    case 'glob':
      return files.glob(str('pattern'));
    case 'grep':
      return files.grep(str('pattern'), str('path_glob') || null);
    case 'edit_file':
      return files.editFile(str('path'), str('old_text'), str('new_text'));
    case 'write_file':
      return files.writeFile(str('path'), str('content'));
    default:
      return { content: `Error: there is no tool called ${name}.`, isError: true };
  }
}

/** One line for the chat: what a call is doing. */
export function toolTitle(name: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const v = (key: string) => (typeof i[key] === 'string' ? (i[key] as string) : '');
  switch (name) {
    case 'map_search':
      return `Search the map for "${v('query')}"`;
    case 'map_get_node':
      return 'Look up a box on the map';
    case 'map_get_flow':
      return "Follow a route's flow";
    case 'map_impact':
      return 'Check what a change would affect';
    case 'map_changes':
      return 'Check the changes on the map';
    case 'map_show':
      return `Walk through "${v('title')}" on the map`;
    case 'map_add_link':
      return 'Add an arrow to the map';
    case 'map_set_description':
      return 'Describe a box on the map';
    case 'read_file':
      return `Read ${v('path')}`;
    case 'list_dir':
      return `List ${v('path') || '.'}`;
    case 'glob':
      return `Find files ${v('pattern')}`;
    case 'grep':
      return `Search code for ${v('pattern')}`;
    case 'edit_file':
      return `Edit ${v('path')}`;
    case 'write_file':
      return `Write ${v('path')}`;
    case 'run_command':
      return `Run ${v('command')}`;
    case 'enter_plan_mode':
      return 'Switch to plan mode';
    case 'exit_plan_mode':
      return 'Propose a plan';
    case 'update_plan_step':
      return `Plan step ${String(i.step ?? '')}: ${v('status').replace('_', ' ')}`;
    default:
      return name;
  }
}
