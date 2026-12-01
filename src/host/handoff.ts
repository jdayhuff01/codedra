// HandoffService (spec §4, screen 7): turns a change request on a box or route into a context package
// for a coding agent, saves it to .flowmap/handoffs/, and records it. The extension then opens Claude
// Code in a terminal pointed at the file, or copies the package to the clipboard.
//
// What goes in (focused, so the agent starts in the right place and reads more itself if needed):
// - a box: its description, inputs and outputs, code, and the code of the functions it calls directly;
//   its callers; the flows it's part of, step by step
// - a route: its whole flow step by step, and the code of its handler
// - the relevant parts of the app brief
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Database } from 'node-sqlite3-wasm';
import type { FlowInfo, NodeDetail } from '../shared/protocol';
import { BRIEF_PATH } from './llm/briefAgent';
import { readSnippet } from './source';
import type { MapReader } from './store/mapReader';
import { now } from './store/store';

export const HANDOFF_DIR = '.flowmap/handoffs';

const MAX_TARGET_LINES = 200;
const MAX_CALLEE_LINES = 120;
const MAX_CALLEES_WITH_CODE = 6;
const MAX_FLOWS = 3;
/** App brief sections that help an agent understand a change; the rest is left out. */
const BRIEF_SECTIONS = ['What it is', 'Domain terms', "How it's built", 'Data', 'Conventions'];

export interface HandoffPackage {
  markdown: string;
  targetType: 'node' | 'flow';
  title: string;
}

export async function buildHandoff(reader: MapReader, root: string, targetId: string, prompt: string): Promise<HandoffPackage> {
  const detail = reader.node(targetId);
  if (!detail) throw new Error('That box is no longer on the map. Rescan and try again.');
  const n = detail.node;
  const isRoute = n.kind === 'route';
  const request = prompt.trim();
  const parts: string[] = [];

  parts.push(`# Change request: ${firstLine(request)}`);
  parts.push(
    `Prepared by FlowMap from its map of this codebase (${new Date().toISOString().slice(0, 10)}). The map is built from the code, but read the files to confirm before you change anything.`,
  );
  parts.push(`## The request\n\n${request}`);

  // Where.
  const where = isRoute
    ? `The route **${n.httpMethod} ${n.routePath}**${n.filePath ? `, registered in \`${n.filePath}${n.startLine ? `:${n.startLine}` : ''}\`` : ''}.`
    : `**${n.name}** (${n.kind})${n.filePath ? ` in \`${n.filePath}:${n.startLine}-${n.endLine}\`` : ''}.`;
  parts.push(`## Where\n\n${where}`);

  // What it does.
  const what: string[] = [];
  if (n.description) what.push(n.description);
  if (n.descriptionStatus !== 'done') what.push('_This description may be out of date: the code changed since it was written._');
  if (!isRoute) {
    const meaning = (name: string) => n.inputsDesc?.find((d) => d.name === name.replace(/^\*+/, ''))?.meaning;
    if (n.params?.length) {
      what.push(`Inputs:\n${n.params.map((p) => `- \`${p.name}\`${p.type ? ` (${p.type})` : ''}${meaning(p.name) ? `: ${meaning(p.name)}` : ''}`).join('\n')}`);
    }
    if (n.outputsDesc?.length) what.push(`Outputs:\n${n.outputsDesc.map((o) => `- ${o.name}: ${o.meaning}`).join('\n')}`);
    else if (n.returnsType) what.push(`Returns \`${n.returnsType}\`.`);
    if (n.throws?.length) what.push(`Can raise: ${n.throws.join(', ')}.`);
  }
  if (what.length) parts.push(`## What it does now\n\n${what.join('\n\n')}`);

  // Flows.
  const flowIds = isRoute ? [n.id] : detail.flows.slice(0, MAX_FLOWS).map((f) => f.routeId);
  const flows = flowIds.map((id) => reader.flow(id)).filter((f): f is FlowInfo => Boolean(f));
  if (flows.length) {
    const more = !isRoute && detail.flows.length > MAX_FLOWS ? `\n\nAlso part of: ${detail.flows.slice(MAX_FLOWS).map((f) => f.name).join(', ')}.` : '';
    parts.push(`## ${isRoute ? 'Flow' : 'Flows it is part of'}\n\n${flows.map((f) => renderFlow(f, n.id)).join('\n\n')}${more}`);
  }

  // Code.
  const code: string[] = [];
  if (isRoute) {
    const handler = flows[0]?.steps.find((s) => s.depth === 0 && s.edgeKind === 'handler');
    if (handler) {
      const block = await codeBlock(reader, root, handler.toId, handler.toName, MAX_TARGET_LINES);
      if (block) code.push(block);
    }
  } else {
    const block = await codeBlock(reader, root, n.id, n.name, MAX_TARGET_LINES);
    if (block) code.push(block);
  }
  if (code.length) parts.push(`## Code\n\n${code.join('\n\n')}`);

  // What it calls (with code) and who calls it.
  if (!isRoute) {
    const callees = uniqueBy(detail.callees, (c) => c.nodeId);
    const withCode = callees.filter((c) => c.kind !== 'db' && c.kind !== 'external').slice(0, MAX_CALLEES_WITH_CODE);
    const blocks: string[] = [];
    for (const c of withCode) {
      const block = await codeBlock(reader, root, c.nodeId, c.name, MAX_CALLEE_LINES, reader.node(c.nodeId)?.node.description ?? null);
      if (block) blocks.push(block);
    }
    const others = callees.filter((c) => !withCode.includes(c));
    if (blocks.length || others.length) {
      const list = others.map((c) => `- **${c.name}** (${c.kind === 'db' ? 'database' : c.kind === 'external' ? 'external service' : c.kind})${c.callText ? `: \`${c.callText}\`` : ''}`);
      parts.push(`## What it calls\n\n${[...blocks, ...(list.length ? [list.join('\n')] : [])].join('\n\n')}`);
    }
    if (detail.callers.length) {
      parts.push(`## Called by\n\n${callersList(reader, detail)}`);
    }
  }

  // App brief excerpt.
  const brief = await briefExcerpt(root);
  if (brief) parts.push(`## About the app (from FlowMap's app brief)\n\n${brief}`);

  parts.push(
    [
      '## Notes',
      '',
      '- Keep the change focused on the request. If it needs changes elsewhere (callers, tests), say so and make them.',
      '- The code above was read from disk when this was prepared; the files are the source of truth.',
      '- FlowMap updates its map when files are saved, so there is no need to edit anything under `.flowmap/`.',
    ].join('\n'),
  );

  return { markdown: `${parts.join('\n\n')}\n`, targetType: isRoute ? 'flow' : 'node', title: isRoute ? `${n.httpMethod} ${n.routePath}` : n.name };
}

/** Saves the package and records the hand-off. Returns the path relative to the workspace root. */
export async function saveHandoff(
  db: Database,
  projectId: string,
  root: string,
  targetId: string,
  prompt: string,
  pkg: HandoffPackage,
  destination: 'claude_code' | 'clipboard',
): Promise<string> {
  const dir = path.join(root, HANDOFF_DIR);
  await fs.mkdir(dir, { recursive: true });
  await ensureIgnored(root);
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, '').replace(/:/g, '-');
  const file = `${HANDOFF_DIR}/${stamp}-${slug(prompt)}.md`;
  await fs.writeFile(path.join(root, file), pkg.markdown);
  db.run(
    `INSERT INTO handoffs (id, project_id, target_type, target_id, prompt, file_path, destination, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [randomUUID(), projectId, pkg.targetType, targetId, prompt, file, destination, now()],
  );
  return file;
}

/** The short prompt Claude Code starts with: it points at the package rather than pasting it. */
export function agentPrompt(file: string): string {
  return `Read ${file} and make the change it asks for. It has the request, the code involved and how it fits into the app.`;
}

/** `Refund the card if saving fails!` → `refund-the-card-if-saving-fails`. Safe in any shell. */
export function slug(text: string): string {
  const s = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return s || 'change';
}

function renderFlow(flow: FlowInfo, highlight: string): string {
  const lines = flow.steps.map((s) => {
    const kind = s.edgeKind === 'middleware' || s.edgeKind === 'dependency' ? ` [${s.edgeKind}]` : s.toKind === 'db' ? ' [database]' : s.toKind === 'external' ? ' [external service]' : '';
    const flags = [s.fireAndForget ? 'runs later, not awaited' : '', s.isBackEdge ? 'loops back' : ''].filter(Boolean).join(', ');
    const where = s.toFilePath ? ` \`${s.toFilePath}${s.toStartLine ? `:${s.toStartLine}` : ''}\`` : '';
    const mark = s.toId === highlight ? ' ← **this one**' : '';
    const detail = [s.toDescription, s.dataDesc ? `Passed: ${s.dataDesc}.` : '', flags ? `(${flags})` : ''].filter(Boolean).join(' ');
    return `${'  '.repeat(s.depth)}${s.order}. **${s.toName}**${kind}${where}${mark}${detail ? `: ${detail}` : ''}`;
  });
  return [`### ${flow.name}`, flow.summary ? `\n${flow.summary}\n` : '', ...lines].join('\n');
}

async function codeBlock(reader: MapReader, root: string, nodeId: string, name: string, maxLines: number, description: string | null = null): Promise<string | null> {
  const location = reader.location(nodeId);
  if (!location) return null;
  const snippet = await readSnippet(root, { ...location, endLine: Math.min(location.endLine, location.startLine + maxLines - 1) });
  if (!snippet) return null;
  const cut = snippet.endLine < location.endLine ? `\n_(cut at ${maxLines} lines; the function continues to line ${location.endLine})_` : '';
  return [
    `### ${name}: \`${snippet.filePath}:${snippet.startLine}-${snippet.endLine}\``,
    description ? `${description}\n` : '',
    `\`\`\`${fence(snippet.filePath)}\n${snippet.code}\n\`\`\`${cut}`,
  ]
    .filter(Boolean)
    .join('\n');
}

function callersList(reader: MapReader, detail: NodeDetail): string {
  return uniqueBy(detail.callers, (c) => c.nodeId)
    .slice(0, 12)
    .map((c) => {
      const loc = reader.location(c.nodeId);
      const where = loc ? ` \`${loc.filePath}:${c.callLine ?? loc.startLine}\`` : '';
      return `- **${c.name}**${where}${c.callText && c.edgeKind === 'call' ? `: \`${c.callText}\`` : c.edgeKind !== 'call' ? ` (as ${c.edgeKind})` : ''}`;
    })
    .join('\n');
}

/** The useful sections of .flowmap/app-brief.md (or its start, if it was rewritten freely). */
async function briefExcerpt(root: string): Promise<string | null> {
  let text: string;
  try {
    text = await fs.readFile(path.join(root, BRIEF_PATH), 'utf8');
  } catch {
    return null;
  }
  const body = text.replace(/<!--[\s\S]*?-->/g, '');
  const sections = [...body.matchAll(/^## (.+)\n([\s\S]*?)(?=^## |(?![\s\S]))/gm)];
  const wanted = sections.filter((m) => BRIEF_SECTIONS.includes(m[1].trim())).map((m) => `**${m[1].trim()}**\n${m[2].trim()}`);
  if (wanted.length) return wanted.join('\n\n');
  const plain = body.replace(/^# .*\n/, '').trim();
  return plain ? plain.slice(0, 3000) : null;
}

/** Hand-off packages stay local: make sure .flowmap/.gitignore lists them. */
async function ensureIgnored(root: string): Promise<void> {
  const file = path.join(root, '.flowmap', '.gitignore');
  let current = '';
  try {
    current = await fs.readFile(file, 'utf8');
  } catch {
    // none yet
  }
  if (!/^handoffs\/?$/m.test(current)) await fs.writeFile(file, `${current}${current && !current.endsWith('\n') ? '\n' : ''}handoffs/\n`);
}

function fence(file: string): string {
  const ext = path.extname(file).slice(1);
  return { py: 'python', ts: 'ts', tsx: 'tsx', js: 'js', jsx: 'jsx', mjs: 'js', cjs: 'js' }[ext] ?? '';
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/)[0].trim();
  return line.length > 80 ? `${line.slice(0, 77)}…` : line;
}

function uniqueBy<T>(items: T[], key: (t: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((i) => (seen.has(key(i)) ? false : (seen.add(key(i)), true)));
}
