// Local price table for cost tracking (spec §1 llm_calls.cost_usd). US dollars per million tokens.
// Cache writes (5-minute TTL) cost 1.25x the input price.

interface Price {
  input: number;
  output: number;
  cacheRead: number;
  /** Claude Haiku 5.5 charges more for prompts over 100K tokens. */
  longPrompt?: { threshold: number; input: number; output: number; cacheRead: number };
}

const PRICES: Record<string, Price> = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, longPrompt: { threshold: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05 } },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  // Models a refusal fallback can route to.
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5 },
};

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export function costUsd(model: string, usage: TokenUsage): number {
  const price = PRICES[model] ?? PRICES['claude-opus-5-5'];
  const promptTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const p = price.longPrompt && promptTokens > price.longPrompt.threshold ? { ...price, ...price.longPrompt } : price;
  return (
    (usage.inputTokens * p.input +
      usage.cacheWriteTokens * p.input * 1.25 +
      usage.cacheReadTokens * p.cacheRead +
      usage.outputTokens * p.output) /
    1_000_000
  );
}
