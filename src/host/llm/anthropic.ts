// Anthropic access (spec §4 LLMClient). Build step 1 only needs the connection test;
// the message calls for the brief, descriptions and reviews are added in step 4.
import Anthropic from '@anthropic-ai/sdk';
import type { ModelCheck, TestConnectionResult } from '../../shared/protocol';

/**
 * Checks the API key and each model by looking the model up in the Models API.
 * This validates both without generating any tokens, so it costs nothing.
 */
export async function testConnection(apiKey: string, models: readonly string[]): Promise<TestConnectionResult> {
  const client = new Anthropic({ apiKey, maxRetries: 1, timeout: 15_000 });
  const unique = [...new Set(models.map((m) => m.trim()).filter(Boolean))];
  const checks: ModelCheck[] = [];
  const started = Date.now();

  for (const model of unique) {
    try {
      await client.models.retrieve(model);
      checks.push({ model, ok: true });
    } catch (error) {
      const message = describeError(error, model);
      // A bad key or no network fails every model the same way: report it once.
      if (isConnectionLevel(error)) return { ok: false, error: message, models: checks };
      checks.push({ model, ok: false, error: message });
    }
  }

  const latencyMs = Date.now() - started;
  const failed = checks.filter((c) => !c.ok);
  if (failed.length > 0) {
    return { ok: false, error: failed.map((c) => c.error).join(' '), models: checks };
  }
  return { ok: true, latencyMs, models: checks };
}

function isConnectionLevel(error: unknown): boolean {
  return (
    error instanceof Anthropic.AuthenticationError ||
    error instanceof Anthropic.PermissionDeniedError ||
    error instanceof Anthropic.APIConnectionError
  );
}

function describeError(error: unknown, model: string): string {
  if (error instanceof Anthropic.AuthenticationError) return 'The API key was rejected. Check that it was copied correctly.';
  if (error instanceof Anthropic.PermissionDeniedError) return "This API key doesn't have permission to use the API.";
  if (error instanceof Anthropic.NotFoundError) return `Model "${model}" wasn't found. Check the model name.`;
  if (error instanceof Anthropic.RateLimitError) return 'Rate limited by Anthropic. Try again in a moment.';
  if (error instanceof Anthropic.APIConnectionError) return "Couldn't reach api.anthropic.com. Check your internet connection.";
  if (error instanceof Anthropic.APIError) return `Anthropic API error ${error.status ?? ''}: ${error.message}`.trim();
  return error instanceof Error ? error.message : String(error);
}
