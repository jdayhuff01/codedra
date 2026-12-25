import { describe, expect, it } from 'vitest';
import type { LlmPassResult } from '../src/host/scan/llmPasses';
import { updateOutcome } from '../src/host/scan/updateOutcome';

const result: LlmPassResult = {
  skipped: null,
  briefGenerated: false,
  edgesInferred: 0,
  edgesRejected: 0,
  described: 0,
  descriptionsFailed: 0,
  flowsSummarized: 0,
  reviewed: 0,
  keptByReview: 0,
  flaggedByReview: 0,
  groups: 0,
  lastError: null,
};

describe('what an Update reports', () => {
  it('says what it did', () => {
    expect(updateOutcome({ ...result, described: 3, keptByReview: 1, flowsSummarized: 1 }, 0)).toEqual({
      message: 'Updated: 3 descriptions written, 1 checked and still accurate, 1 flow summary.',
      failed: false,
    });
    expect(updateOutcome(result, 0).message).toBe('Everything was already up to date.');
  });

  it('never calls a run with failures or leftovers up to date', () => {
    expect(updateOutcome({ ...result, descriptionsFailed: 2 }, 2)).toEqual({
      message: 'Nothing was updated. 2 descriptions failed, 2 boxes are still out of date.',
      failed: true,
    });
  });

  it('gives the reason when descriptions fail', () => {
    expect(updateOutcome({ ...result, descriptionsFailed: 1, lastError: 'Request timed out.' }, 1).message).toContain('Last error: Request timed out.');
  });

  it('says why it stopped', () => {
    expect(updateOutcome(null, 1).message).toContain('stopped');
    expect(updateOutcome({ ...result, skipped: 'declined' }, 1).message).toContain('chose not to');
    expect(updateOutcome({ ...result, skipped: 'no_brief' }, 1).failed).toBe(true);
  });
});
