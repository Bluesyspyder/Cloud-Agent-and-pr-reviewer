import type { TokenUsage } from "./types.ts";

/** USD per 1M tokens. Check https://www.anthropic.com/pricing — these go stale. */
interface Price {
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute cache writes bill at 1.25x input. */
  cacheWrite: number;
}

const PRICES: Record<string, Price> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
};

const DEFAULT_PRICE = PRICES["claude-opus-5-5"]!;

/**
 * Rough cost of one response. Good enough for a cost cap and a dashboard.
 * Note: if a refusal fallback ran, the top-level usage covers only the attempt
 * that produced the reply; exact per-attempt numbers are in `usage.iterations`.
 */
export function estimateCostUsd(model: string, usage: TokenUsage): number {
  const p = PRICES[model] ?? DEFAULT_PRICE;
  return (
    (usage.inputTokens * p.input +
      usage.outputTokens * p.output +
      usage.cacheReadTokens * p.cacheRead +
      usage.cacheWriteTokens * p.cacheWrite) /
    1_000_000
  );
}

export function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}
