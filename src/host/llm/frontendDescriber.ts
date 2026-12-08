// Describes screens, components and App-wide (spec §4e step 9): what the user sees and can do there,
// what each prop means, and plain-English names for the actions that call the backend. Components first,
// then the screens that show them, so each description builds on the parts it's made of. Runs after flow
// summaries, so a screen's backend calls come with the route's own summary.
import type { FrontendBox, FrontendCallInfo, LlmStore } from '../store/llmStore';
import { LlmCancelledError, LlmFatalError, type LlmClient } from './client';
import { numberedRange } from './code';

const MAX_LINES = { screen: 300, component: 200, app: 0 } as const;
const CONCURRENCY_HINT = 4;

const SYSTEM = `You describe one part of an app's frontend for Codedra, a code map that shows developers how their app works. Write for a developer who is new to this code.

- "description": two or three plain sentences: what the user sees here and what they can do, and what it asks the backend for. No code names unless they help. Don't start with "This screen" or "This component"; start with what it shows.
- "props": for a component, what each prop (input) means in plain English. Empty for screens and App-wide.
- "actions": a short plain-English name (2 to 4 words, sentence case, e.g. "Post comment", "Pull to refresh") for each action listed under "Backend calls", keyed exactly as given. Name what the user does, not the function.`;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['description', 'props', 'actions'],
  properties: {
    description: { type: 'string' },
    props: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'meaning'],
        properties: { name: { type: 'string' }, meaning: { type: 'string' } },
      },
    },
    actions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'label'],
        properties: { key: { type: 'string' }, label: { type: 'string' } },
      },
    },
  },
};

interface Reply {
  description: string;
  props: { name: string; meaning: string }[];
  actions: { key: string; label: string }[];
}

export interface FrontendDescribeResult {
  described: number;
  failed: number;
}

/** Which boxes need a description: new, failed, stale, or written for older code. */
export function frontendNeedsDescribing(box: FrontendBox, scope: 'auto' | 'everything'): boolean {
  if (!box.reachable && box.kind === 'component') return false; // unused code isn't worth describing
  if (box.status === 'done') return false;
  if (box.status === 'stale' && box.staleReason === 'brief_changed') return scope === 'everything';
  return true;
}

export async function describeFrontend(o: {
  llm: LlmClient;
  store: LlmStore;
  projectId: string;
  root: string;
  model: string;
  brief: string;
  scope: 'auto' | 'everything';
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}): Promise<FrontendDescribeResult> {
  const boxes = o.store.frontendBoxes(o.projectId);
  const result: FrontendDescribeResult = { described: 0, failed: 0 };
  const todo = new Set(boxes.filter((b) => frontendNeedsDescribing(b, o.scope)).map((b) => b.id));
  if (!todo.size) return result;
  const byId = new Map(boxes.map((b) => [b.id, b]));
  const calls = o.store.frontendCallsFor(o.projectId);
  const renders = new Map<string, string[]>();
  for (const e of o.store.rendersEdges(o.projectId)) {
    if (e.from === e.to) continue;
    renders.set(e.from, [...(renders.get(e.from) ?? []), e.to]);
  }
  const total = todo.size;
  let done = 0;

  // Bottom-up along `renders`: a box goes once every component it shows is settled.
  const settled = new Set(boxes.filter((b) => !todo.has(b.id)).map((b) => b.id));
  while (todo.size) {
    let ready = [...todo].filter((id) => (renders.get(id) ?? []).every((c) => settled.has(c) || !todo.has(c)));
    if (!ready.length) ready = [...todo]; // a render cycle (rare): describe the rest anyway
    for (let i = 0; i < ready.length; i += CONCURRENCY_HINT * 2) {
      const slice = ready.slice(i, i + CONCURRENCY_HINT * 2);
      await Promise.all(
        slice.map(async (id) => {
          const box = byId.get(id)!;
          try {
            const prompt = await promptFor(o.root, box, calls.get(id) ?? [], (renders.get(id) ?? []).map((c) => byId.get(c)).filter(Boolean) as FrontendBox[]);
            const reply = await o.llm.json<Reply>(
              {
                purpose: 'describe_screen',
                targetId: id,
                model: o.model,
                system: [SYSTEM, `App brief:\n${o.brief}`],
                messages: [{ role: 'user', content: prompt }],
                maxTokens: 2_000,
                effort: 'low',
                signal: o.signal,
              },
              SCHEMA,
            );
            const keys = new Set((calls.get(id) ?? []).filter((c) => c.triggerKind === 'action').map((c) => c.triggerKey));
            o.store.writeFrontendDescription(id, box.bodyHash, {
              description: reply.description.trim(),
              props: box.kind === 'component' ? reply.props ?? [] : [],
              actions: (reply.actions ?? []).filter((a) => keys.has(a.key)),
            });
            box.description = reply.description.trim();
            result.described++;
          } catch (err) {
            if (o.signal?.aborted || err instanceof LlmFatalError || err instanceof LlmCancelledError) throw err;
            o.store.markDescriptionFailed(id);
            result.failed++;
          }
          todo.delete(id);
          settled.add(id);
          o.onProgress?.(++done, total);
        }),
      );
    }
  }
  return result;
}

async function promptFor(root: string, box: FrontendBox, calls: FrontendCallInfo[], shows: FrontendBox[]): Promise<string> {
  const kind = box.kind === 'app' ? 'App-wide code (runs whichever screen is open)' : box.kind;
  const parts: string[] = [`# ${box.name} (${kind})`];
  if (box.screenNames.length) parts.push(`Registered as: ${box.screenNames.join(', ')}`);
  if (box.kind === 'app' && box.signature) parts.push(`Made of: ${box.signature}`);
  if (box.kind === 'component' && box.params.length) parts.push(`Props: ${box.params.map((p) => p.name).join(', ')}`);
  const max = MAX_LINES[box.kind];
  if (max && box.filePath && box.startLine && box.endLine) {
    const code = await numberedRange(root, box.filePath, box.startLine, box.endLine, max);
    // The component's own lines: a `StyleSheet.create` block below it in the file isn't included.
    if (code) parts.push(`Code (${box.filePath}):\n\`\`\`tsx\n${code}\n\`\`\``);
  }
  if (shows.length) {
    parts.push(`Components it shows:\n${shows.map((c) => `- ${c.name}${c.description ? `: ${c.description}` : ''}`).join('\n')}`);
  }
  if (calls.length) {
    const lines: string[] = [];
    const byKey = new Map<string, FrontendCallInfo[]>();
    for (const c of calls) byKey.set(c.triggerKey, [...(byKey.get(c.triggerKey) ?? []), c]);
    for (const [key, list] of byKey) {
      const first = list[0];
      const head = first.triggerKind === 'open' ? 'When it opens' : `Action key "${key}" (currently labelled "${first.label}")`;
      lines.push(`- ${head}:`);
      for (const c of list) lines.push(`  - ${c.target}${c.targetDescription ? `: ${oneLine(c.targetDescription)}` : ''}`);
    }
    parts.push(`Backend calls:\n${lines.join('\n')}`);
  } else parts.push('Backend calls: none of its own.');
  return parts.join('\n\n');
}

function oneLine(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > 220 ? `${t.slice(0, 219)}…` : t;
}
