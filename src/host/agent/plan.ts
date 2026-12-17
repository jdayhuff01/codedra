// Plan mode (Phase 2 spec §5): turning the model's proposed steps into a plan tied to boxes on the map.
import type { Database } from 'node-sqlite3-wasm';
import type { AgentPlan, PlanBox, PlanStep } from '../../shared/protocol';
import { isReadOnlyCommand } from './commandPolicy';

type Row = Record<string, string | number | null>;

/** What plan mode refuses (spec §5). Everything else only reads. */
export function blockedInPlanMode(tool: string, input: unknown, isSecret: (file: string) => boolean): boolean {
  if (['edit_file', 'write_file', 'update_plan_step', 'map_add_link', 'map_set_description'].includes(tool)) return true;
  if (tool !== 'run_command') return false;
  return !isReadOnlyCommand(String((input as { command?: unknown }).command ?? ''), isSecret);
}

interface ProposedStep {
  title: string;
  description: string;
  boxes?: string[] | null;
  new_boxes?: { name: string; file: string }[] | null;
}

/**
 * Checks every box ID against the map, so a plan can't point at something that isn't there. Returns the
 * plan, or the error to give the model. The input has already passed the tool's schema.
 */
export function buildPlan(db: Database, projectId: string, input: Record<string, unknown>): AgentPlan | string {
  const proposed = input.steps as ProposedStep[];
  if (proposed.length === 0) return 'A plan needs at least one step.';
  const unknown: string[] = [];
  const steps: PlanStep[] = proposed.map((step) => {
    const boxes: PlanBox[] = [];
    for (const id of step.boxes ?? []) {
      const r = db.get(
        `SELECT n.name, n.feature_group_id, f.path FROM nodes n LEFT JOIN files f ON f.id = n.file_id WHERE n.id = ? AND n.project_id = ?`,
        [id, projectId],
      ) as Row | null;
      if (!r) unknown.push(id);
      else boxes.push({ nodeId: id, name: String(r.name), filePath: r.path as string | null, groupId: r.feature_group_id as string | null });
    }
    for (const box of step.new_boxes ?? []) {
      const file = box.file.replace(/\\/g, '/').replace(/^\.\//, '');
      boxes.push({ nodeId: null, name: box.name, filePath: file, groupId: groupForFile(db, projectId, file) });
    }
    return { title: step.title, description: step.description, status: 'pending', note: null, boxes };
  });
  if (unknown.length) {
    return `There are no boxes with these IDs: ${unknown.join(', ')}. Find the right ones with map_search, or list code that doesn't exist yet under new_boxes.`;
  }
  return { summary: String(input.summary), approved: false, steps };
}

/** The feature group a new box would land in: that of the other code in its file, or else in its folder. */
export function groupForFile(db: Database, projectId: string, file: string): string | null {
  const folder = file.includes('/') ? file.slice(0, file.lastIndexOf('/') + 1) : '';
  for (const [clause, value] of [
    ['f.path = ?', file],
    ["f.path LIKE ? ESCAPE '\\'", `${folder.replace(/[%_\\]/g, (c) => `\\${c}`)}%`],
  ] as const) {
    if (!value || value === '%') continue;
    const r = db.get(
      `SELECT n.feature_group_id AS g, COUNT(*) AS c FROM nodes n JOIN files f ON f.id = n.file_id
       WHERE n.project_id = ? AND n.feature_group_id IS NOT NULL AND ${clause}
       GROUP BY n.feature_group_id ORDER BY c DESC LIMIT 1`,
      [projectId, value],
    ) as Row | null;
    if (r) return String(r.g);
  }
  return null;
}

/** The plan as text, to remind the model of it after the earlier conversation has been summarized. */
export function planAsText(plan: AgentPlan): string {
  const steps = plan.steps.map((s, i) => `${i + 1}. [${s.status.replace('_', ' ')}] ${s.title}: ${s.description}${s.note ? ` (${s.note})` : ''}`);
  return `The approved plan, with progress so far:\n${plan.summary}\n${steps.join('\n')}`;
}
