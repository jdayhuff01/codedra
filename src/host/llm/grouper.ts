// FeatureGrouper (spec §4d): sorts routes into named feature groups with one LLM call, gives every
// function the group of the routes that reach it (Shared if several), and sends only the functions
// no route reaches back to the LLM. Groups keep their IDs across rescans.
import { randomUUID } from 'node:crypto';
import type { FeatureGroupRow, LlmStore } from '../store/llmStore';
import { LlmCancelledError, LlmFatalError, type LlmClient } from './client';

const LEFTOVER_BATCH = 150;

const ROUTES_SYSTEM = `You sort the routes of an app into feature groups for Codedra, a map of a codebase. Groups let someone read a big map one area at a time, so they should match how a user or product person thinks about the app (e.g. "Accounts and sign-in", "Reviews and comments"), not how the code is laid out.

Rules:
- Make between 3 and 12 groups, fewer for a small app. Every route goes in exactly one group.
- Each group gets a short name (1-4 words) and a one-line description of what it covers.
- If existing groups are listed, keep them: reuse their ref, and only change a name or move a route if it's clearly wrong. Put new routes into existing groups where they fit, and add a new group only for something genuinely new.`;

const LEFTOVER_SYSTEM = `You place functions into the feature groups of an app, for Codedra, a map of a codebase. These functions aren't reached from any route (they may be background jobs, scripts, commands, or code the framework calls directly). Put each one in the group it belongs to by purpose. Use "other" if none fits. You may add a new group only if several functions clearly share a purpose no existing group covers.`;

const ROUTES_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['groups'],
  properties: {
    groups: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['ref', 'name', 'description', 'routes'],
        properties: {
          ref: { type: 'string', description: 'An existing group ref like "G2", or a new one like "N1".' },
          name: { type: 'string' },
          description: { type: 'string' },
          routes: { type: 'array', items: { type: 'integer' }, description: 'Route numbers.' },
        },
      },
    },
  },
};

const LEFTOVER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['new_groups', 'assignments'],
  properties: {
    new_groups: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['ref', 'name', 'description'],
        properties: { ref: { type: 'string', description: 'New ref like "N1".' }, name: { type: 'string' }, description: { type: 'string' } },
      },
    },
    assignments: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['function', 'group'],
        properties: { function: { type: 'integer' }, group: { type: 'string', description: 'A group ref, or "other".' } },
      },
    },
  },
};

export interface GroupingInput {
  routes: { id: string; name: string; description: string | null; handler: string | null }[];
  /** Function-like nodes (not routes, databases or services). */
  functions: { id: string; name: string; filePath: string | null; description: string | null }[];
  /** Route id → ids of every node its flow reaches. */
  reach: Map<string, Set<string>>;
  existingGroups: FeatureGroupRow[];
  existingAssignments: Map<string, { groupId: string; source: string }>;
}

export interface GroupingResult {
  groups: number;
  llmCalls: number;
}

/** Step 2 (no LLM): each function takes its routes' group, or Shared when routes in several groups reach it. */
export function deriveFromRoutes(routeGroup: Map<string, string>, reach: Map<string, Set<string>>, functionIds: Iterable<string>, sharedId: string): Map<string, string> {
  const groupsOf = new Map<string, Set<string>>();
  for (const [routeId, nodes] of reach) {
    const group = routeGroup.get(routeId);
    if (!group) continue;
    for (const nodeId of nodes) {
      const set = groupsOf.get(nodeId) ?? new Set<string>();
      set.add(group);
      groupsOf.set(nodeId, set);
    }
  }
  const out = new Map<string, string>();
  for (const id of functionIds) {
    const set = groupsOf.get(id);
    if (!set) continue;
    out.set(id, set.size === 1 ? [...set][0] : sharedId);
  }
  return out;
}

export async function groupFeatures(options: {
  llm: LlmClient;
  store: LlmStore;
  projectId: string;
  model: string;
  brief: string;
  input: GroupingInput;
  signal?: AbortSignal;
}): Promise<GroupingResult> {
  const { input } = options;
  let llmCalls = 0;

  // Working set of groups: existing ones (by id), plus any created now.
  const groups = new Map<string, FeatureGroupRow & { isNew: boolean }>(input.existingGroups.map((g) => [g.id, { ...g, isNew: false }]));
  const system = (kind: 'shared' | 'other', name: string, description: string) => {
    const existing = [...groups.values()].find((g) => g.kind === kind);
    if (existing) return existing.id;
    const id = randomUUID();
    groups.set(id, { id, name, description, kind, sortOrder: kind === 'shared' ? 1000 : 1001, source: 'llm', isNew: true });
    return id;
  };
  const sharedId = system('shared', 'Shared', 'Code used by several features.');
  const otherId = system('other', 'Other', "Code no route reaches that doesn't fit a feature.");

  // ---- step 1: routes ----
  const routeGroup = new Map<string, string>();
  for (const r of input.routes) {
    const a = input.existingAssignments.get(r.id);
    if (a && groups.has(a.groupId) && groups.get(a.groupId)!.kind === 'feature') routeGroup.set(r.id, a.groupId);
  }
  const unplaced = input.routes.filter((r) => !routeGroup.has(r.id));
  if (unplaced.length > 0) {
    const features = [...groups.values()].filter((g) => g.kind === 'feature');
    const refOf = new Map(features.map((g, i) => [`G${i + 1}`, g.id]));
    const routeLines = input.routes.map((r, i) => {
      const current = routeGroup.get(r.id);
      const ref = current ? [...refOf].find(([, id]) => id === current)?.[0] : undefined;
      return `${i + 1}. ${r.name}${r.handler ? ` (handler ${r.handler})` : ''}${ref ? ` [now in ${ref}]` : ''}${r.description ? `: ${r.description}` : ''}`;
    });
    const existingLines = features.map((g, i) => `G${i + 1}: ${g.name}${g.description ? `: ${g.description}` : ''}`);
    try {
      llmCalls++;
      const reply = await options.llm.json<{ groups: { ref: string; name: string; description: string; routes: number[] }[] }>(
        {
          purpose: 'group_features',
          model: options.model,
          system: [ROUTES_SYSTEM, `App brief:\n${options.brief}`],
          messages: [
            {
              role: 'user',
              content: `${existingLines.length ? `Existing groups:\n${existingLines.join('\n')}\n\n` : ''}Routes:\n${routeLines.join('\n')}\n\nSort every route into a group.`,
            },
          ],
          maxTokens: 8_000,
          effort: 'medium',
          signal: options.signal,
        },
        ROUTES_SCHEMA,
      );
      let order = 0;
      for (const g of reply.groups ?? []) {
        if (!g.name?.trim()) continue;
        let id = refOf.get(g.ref);
        if (id) {
          const existing = groups.get(id)!;
          groups.set(id, { ...existing, name: g.name.trim(), description: g.description?.trim() || existing.description, sortOrder: order++ });
        } else {
          id = randomUUID();
          groups.set(id, { id, name: g.name.trim(), description: g.description?.trim() || null, kind: 'feature', sortOrder: order++, source: 'llm', isNew: true });
        }
        for (const n of g.routes ?? []) {
          const route = input.routes[n - 1];
          // Each route once: the first group that claims it wins.
          if (route && !routeGroup.has(route.id)) routeGroup.set(route.id, id);
        }
      }
    } catch (err) {
      if (err instanceof LlmFatalError || err instanceof LlmCancelledError || options.signal?.aborted) throw err;
      // Grouping failed: routes without a group go to Other and the scan carries on.
    }
    for (const r of input.routes) if (!routeGroup.has(r.id)) routeGroup.set(r.id, otherId);
  }

  // ---- step 2: functions follow their routes ----
  const assignments = new Map<string, { groupId: string | null; source: 'derived' | 'llm' }>();
  for (const [routeId, groupId] of routeGroup) assignments.set(routeId, { groupId, source: 'llm' });
  const derived = deriveFromRoutes(routeGroup, input.reach, input.functions.map((f) => f.id), sharedId);
  for (const [id, groupId] of derived) assignments.set(id, { groupId, source: 'derived' });

  // ---- step 3: functions no route reaches ----
  const leftovers = input.functions.filter((f) => !derived.has(f.id));
  const needLlm: typeof leftovers = [];
  for (const f of leftovers) {
    const a = input.existingAssignments.get(f.id);
    if (a && a.source === 'llm' && groups.has(a.groupId)) assignments.set(f.id, { groupId: a.groupId, source: 'llm' });
    else needLlm.push(f);
  }
  for (let i = 0; i < needLlm.length; i += LEFTOVER_BATCH) {
    const batch = needLlm.slice(i, i + LEFTOVER_BATCH);
    const choices = [...groups.values()].filter((g) => g.kind === 'feature');
    const refOf = new Map(choices.map((g, j) => [`G${j + 1}`, g.id]));
    try {
      llmCalls++;
      const reply = await options.llm.json<{ new_groups: { ref: string; name: string; description: string }[]; assignments: { function: number; group: string }[] }>(
        {
          purpose: 'group_features',
          model: options.model,
          system: [LEFTOVER_SYSTEM, `App brief:\n${options.brief}`],
          messages: [
            {
              role: 'user',
              content: `Groups:\n${choices.map((g, j) => `G${j + 1}: ${g.name}${g.description ? `: ${g.description}` : ''}`).join('\n') || '(none yet)'}\n\nFunctions:\n${batch
                .map((f, j) => `${j + 1}. ${f.name} (${f.filePath ?? '?'})${f.description ? `: ${f.description}` : ''}`)
                .join('\n')}\n\nPlace every function.`,
            },
          ],
          maxTokens: 8_000,
          effort: 'medium',
          signal: options.signal,
        },
        LEFTOVER_SCHEMA,
      );
      for (const g of reply.new_groups ?? []) {
        if (!g.ref || !g.name?.trim() || refOf.has(g.ref)) continue;
        const id = randomUUID();
        groups.set(id, { id, name: g.name.trim(), description: g.description?.trim() || null, kind: 'feature', sortOrder: 500 + groups.size, source: 'llm', isNew: true });
        refOf.set(g.ref, id);
      }
      for (const a of reply.assignments ?? []) {
        const f = batch[a.function - 1];
        if (f) assignments.set(f.id, { groupId: refOf.get(a.group) ?? otherId, source: 'llm' });
      }
    } catch (err) {
      if (err instanceof LlmFatalError || err instanceof LlmCancelledError || options.signal?.aborted) throw err;
    }
    for (const f of batch) if (!assignments.has(f.id)) assignments.set(f.id, { groupId: otherId, source: 'llm' });
  }

  const used = new Set([...assignments.values()].map((a) => a.groupId));
  const keep = [...groups.values()].filter((g) => used.has(g.id) || (!g.isNew && g.source === 'user'));
  options.store.saveGrouping(options.projectId, keep, assignments);
  return { groups: keep.length, llmCalls };
}
