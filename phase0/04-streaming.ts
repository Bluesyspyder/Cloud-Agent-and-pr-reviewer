// Phase 0, idea 4: streaming.
//   npm run phase0:streaming
//
// What to notice:
//  - The reply arrives as a series of events instead of one blob:
//    message_start -> (content_block_start -> content_block_delta x N -> content_block_stop) x blocks
//    -> message_delta (stop_reason, usage) -> message_stop
//  - thinking_delta = the model's (summarised) reasoning; text_delta = the answer.
//  - This is what the web UI's live log will be built on in Phase 4.
import Anthropic from "@anthropic-ai/sdk";
import { loadProjectEnv } from "@cloud-agent/core";

loadProjectEnv(".env"); // see packages/agent-core/src/env.ts for why not process.loadEnvFile
const client = new Anthropic();

const stream = client.beta.messages.stream({
  model: "claude-opus-5-5",
  max_tokens: 64000,
  // Opus 5.5 always thinks; "summarized" makes the thinking text visible.
  thinking: { type: "adaptive", display: "summarized" },
  output_config: { effort: "medium" },
  betas: ["server-side-fallback-2026-07-01"],
  fallbacks: "default",
  messages: [
    { role: "user", content: "A bat and a ball cost $1.10 in total. The bat costs $1.00 more than the ball. How much is the ball?" },
  ],
});

const counts: Record<string, number> = {};
for await (const event of stream) {
  counts[event.type] = (counts[event.type] ?? 0) + 1;
  if (event.type === "content_block_start") {
    if (event.content_block.type === "thinking") process.stdout.write("\n\x1b[2m[thinking] ");
    if (event.content_block.type === "text") process.stdout.write("\x1b[0m\n[answer] ");
  } else if (event.type === "content_block_delta") {
    if (event.delta.type === "thinking_delta") process.stdout.write(event.delta.thinking);
    if (event.delta.type === "text_delta") process.stdout.write(event.delta.text);
  }
}

const final = await stream.finalMessage(); // the complete message, assembled for you
console.log("\x1b[0m\n\nevent counts:", counts);
console.log("stop_reason:", final.stop_reason, "| usage:", final.usage.input_tokens, "in /", final.usage.output_tokens, "out");
