import type Anthropic from "@anthropic-ai/sdk";

type Block = Anthropic.Beta.BetaContentBlock;

/**
 * Server-side refusal fallbacks: if the main model declines a request on policy
 * grounds, the API re-runs it on a fallback model inside the same call and
 * marks the switch with a `fallback` block.
 *
 * When that happens mid-output, the rule for sending the turn back is: drop
 * thinking / redacted_thinking / tool_use blocks (and unpaired server tool
 * blocks) that come BEFORE the last `fallback` block, keep the `fallback` block
 * itself in place, and keep everything after it. Only tool_use blocks after
 * the boundary should be executed.
 *
 * This agent uses no server tools, so keeping only the text blocks before the
 * boundary satisfies that rule. Without a fallback block the content is
 * returned unchanged.
 */
export function echoableContent(content: Block[]): Block[] {
  let boundary = -1;
  content.forEach((b, i) => {
    if (b.type === "fallback") boundary = i;
  });
  if (boundary === -1) return content;

  const before = content.slice(0, boundary).filter((b) => b.type === "text");
  return [...before, ...content.slice(boundary)];
}
