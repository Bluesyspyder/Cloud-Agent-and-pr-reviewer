import type { ModelProvider } from "../provider.ts";
import { AnthropicProvider, DEFAULT_ANTHROPIC_MODEL } from "./anthropic.ts";
import { DEFAULT_GEMINI_MODEL, GeminiProvider } from "./gemini.ts";

export { AnthropicProvider, DEFAULT_ANTHROPIC_MODEL } from "./anthropic.ts";
export { GeminiProvider, DEFAULT_GEMINI_MODEL } from "./gemini.ts";
export { echoableContent } from "./anthropic-fallback.ts";

export const PROVIDERS = ["anthropic", "gemini"] as const;
export type ProviderName = (typeof PROVIDERS)[number];

/**
 * Pick the model provider from environment variables:
 *   AGENT_PROVIDER  anthropic | gemini   (default: gemini if GEMINI_API_KEY is set, else anthropic)
 *   AGENT_MODEL     model id             (default depends on the provider)
 *   GEMINI_API_KEY / ANTHROPIC_API_KEY
 */
export function createProviderFromEnv(env: NodeJS.ProcessEnv = process.env): ModelProvider {
  const name = (env.AGENT_PROVIDER || (env.GEMINI_API_KEY ? "gemini" : "anthropic")).toLowerCase();
  const model = env.AGENT_MODEL || undefined;

  switch (name) {
    case "gemini":
      return new GeminiProvider({ model: model ?? DEFAULT_GEMINI_MODEL, apiKey: env.GEMINI_API_KEY });
    case "anthropic":
      return new AnthropicProvider({ model: model ?? DEFAULT_ANTHROPIC_MODEL });
    default:
      throw new Error(`Unknown AGENT_PROVIDER "${name}". Use one of: ${PROVIDERS.join(", ")}.`);
  }
}
