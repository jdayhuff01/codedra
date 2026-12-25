import type { MessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { describe, expect, it } from 'vitest';
import { LlmClient } from '../src/host/llm/client';

/** What the user hears while a call to Anthropic is being retried, with a fake network. */

const params: MessageCreateParamsNonStreaming = { model: 'claude-haiku-5-5', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] };

describe('the Anthropic transport', () => {
  it('gives up on a silent call after the tries it was given, saying so each time', async () => {
    const heard: string[] = [];
    let sent = 0;
    // Never answers: only the timeout ends each attempt.
    const silent: typeof fetch = (_, init) => {
      sent++;
      return new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    };
    const transport = LlmClient.anthropicTransport('test-key', (m) => heard.push(m), silent);
    await expect(transport(params, { timeout: 20, maxRetries: 2 })).rejects.toThrow(/timed out/i);
    expect(sent).toBe(3);
    expect(heard).toEqual(['No reply from Anthropic, retrying (2 of 3)…', 'No reply from Anthropic, retrying (3 of 3)…']);
  });

  it('reports the status of an error reply', async () => {
    const heard: string[] = [];
    const failing: typeof fetch = async () => new Response('{}', { status: 529, headers: { 'retry-after-ms': '1' } });
    const transport = LlmClient.anthropicTransport('test-key', (m) => heard.push(m), failing);
    await expect(transport(params, { maxRetries: 1 })).rejects.toThrow(/529/);
    expect(heard).toEqual(['Anthropic returned an error (529), retrying (2 of 2)…']);
  });
});
