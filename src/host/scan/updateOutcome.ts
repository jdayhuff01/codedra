// What an Update did, in a sentence or two, for the map's status line.
import type { LlmPassResult } from './llmPasses';

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** `llm` is null when the run stopped before its AI stages finished. `left` is how many boxes are still out of date. */
export function updateOutcome(llm: LlmPassResult | null, left: number): { message: string; failed: boolean } {
  if (!llm) return { message: 'Update stopped before it finished.', failed: false };
  if (llm.skipped === 'declined') return { message: 'Not updated: you chose not to go ahead.', failed: false };
  if (llm.skipped === 'no_brief') return { message: 'Not updated: there is no app brief yet. Rescan to write one.', failed: true };
  const done = [
    llm.described ? `${count(llm.described, 'description', 'descriptions')} written` : '',
    llm.keptByReview ? `${llm.keptByReview} checked and still accurate` : '',
    llm.flowsSummarized ? count(llm.flowsSummarized, 'flow summary', 'flow summaries') : '',
  ].filter(Boolean);
  const problems = [
    llm.descriptionsFailed ? `${count(llm.descriptionsFailed, 'description', 'descriptions')} failed` : '',
    left ? `${count(left, 'box is', 'boxes are')} still out of date` : '',
  ].filter(Boolean);
  const summary = done.length ? `Updated: ${done.join(', ')}.` : problems.length ? 'Nothing was updated.' : 'Everything was already up to date.';
  const why = llm.descriptionsFailed && llm.lastError ? `Last error: ${llm.lastError.slice(0, 200)}` : '';
  return { message: [summary, problems.length ? `${problems.join(', ')}.` : '', why].filter(Boolean).join(' '), failed: llm.descriptionsFailed > 0 };
}
