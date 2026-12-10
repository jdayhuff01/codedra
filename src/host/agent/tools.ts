// The tools the model is offered (Phase 2 spec §3), and the dispatcher that turns a call by name into a
// method call. `map_search` reaches `MapTools.search()` only through this file.
//
// The list is the same on every turn of every session: the API caches it, and rejects a conversation whose
// tools changed underneath it.
import type { BetaTool } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { FileTools, ToolOutput } from './fileTools';
import type { MapTools } from './mapTools';

interface Property {
  type: 'string' | 'integer';
  description: string;
}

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

const COMMAND_SHELL =
  process.platform === 'win32'
    ? 'Windows PowerShell 5.1. It has no && or ||: use ; or "if ($?) { }".'
    : 'bash.';

const DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'map_search',
    description: 'Search the code map for routes, functions, screens and tables by name, route path or words in their descriptions. Returns box IDs for the other map tools. Usually the fastest way to find the code a request is about.',
    properties: { query: text('Words that must all appear, e.g. "cancel order".') },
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
];

export const AGENT_TOOLS: BetaTool[] = DEFINITIONS.map((d) => ({
  name: d.name,
  description: d.description,
  // Large file writes stream as they're written. The API then doesn't check the input, so `checkInput` does.
  eager_input_streaming: true,
  input_schema: { type: 'object', properties: d.properties, required: d.required, additionalProperties: false },
}));

export function isReadOnlyTool(name: string): boolean {
  return DEFINITIONS.find((d) => d.name === name)?.readOnly ?? false;
}

/** What's wrong with a tool call's input, or null if it can run. */
export function checkInput(name: string, input: unknown): string | null {
  const definition = DEFINITIONS.find((d) => d.name === name);
  if (!definition) return `There is no tool called ${name}.`;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'The input must be a JSON object.';
  const given = input as Record<string, unknown>;
  for (const key of definition.required) {
    if (given[key] === undefined || given[key] === null) return `"${key}" is required.`;
  }
  for (const [key, value] of Object.entries(given)) {
    const property = definition.properties[key];
    if (!property) return `"${key}" isn't an input of ${name}.`;
    if (value === null && !definition.required.includes(key)) continue;
    if (property.type === 'string' && typeof value !== 'string') return `"${key}" must be a string.`;
    if (property.type === 'integer' && !Number.isInteger(value)) return `"${key}" must be a whole number.`;
  }
  return null;
}

export interface ToolHandlers {
  files: FileTools;
  map: MapTools;
}

/** Runs a file or map tool. `run_command` needs the user's permission first, so the loop handles it. */
export async function runTool(name: string, input: Record<string, unknown>, { files, map }: ToolHandlers): Promise<ToolOutput> {
  const str = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '');
  const num = (key: string) => (typeof input[key] === 'number' ? (input[key] as number) : null);
  switch (name) {
    case 'map_search':
      return map.search(str('query'));
    case 'map_get_node':
      return map.getNode(str('id'));
    case 'map_get_flow':
      return map.getFlow(str('route_id'));
    case 'map_impact':
      return map.impact(str('id'));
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
    default:
      return name;
  }
}
