// Phase 0, idea 2: tool calling.
//   npm run phase0:tool-calling
//
// What to notice:
//  - You describe a tool with a JSON schema. The model never runs anything;
//    it replies with a `tool_use` block asking YOU to run it.
//  - You run it and send the answer back as a `tool_result` block in a new
//    user message, together with the whole history so far.
import Anthropic from "@anthropic-ai/sdk";
import { loadProjectEnv } from "@cloud-agent/core";

loadProjectEnv(".env"); // see packages/agent-core/src/env.ts for why not process.loadEnvFile
const client = new Anthropic();

const tools: Anthropic.Beta.BetaTool[] = [
  {
    name: "get_time",
    description: "Get the current date and time in a given IANA time zone.",
    input_schema: {
      type: "object",
      properties: { timezone: { type: "string", description: "IANA zone, e.g. Asia/Kolkata" } },
      required: ["timezone"],
    },
  },
];

function getTime(timezone: string): string {
  return new Date().toLocaleString("en-GB", { timeZone: timezone, dateStyle: "full", timeStyle: "long" });
}

const request = {
  model: "claude-opus-5-5",
  max_tokens: 16000,
  tools,
  output_config: { effort: "low" as const },
  betas: ["server-side-fallback-2026-07-01"],
  fallbacks: "default" as const,
};

const messages: Anthropic.Beta.BetaMessageParam[] = [
  { role: "user", content: "What time is it in Delhi and in London right now?" },
];

// Round 1: the model asks for tool calls.
const first = await client.beta.messages.create({ ...request, messages });
console.log("stop_reason:", first.stop_reason);
console.log("content blocks:", JSON.stringify(first.content, null, 2), "\n");

// Run every tool call and send ALL results back in ONE user message.
const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
for (const block of first.content) {
  if (block.type !== "tool_use") continue;
  const { timezone } = block.input as { timezone: string };
  let content: string;
  let isError = false;
  try {
    content = getTime(timezone);
  } catch (err) {
    content = `Error: ${(err as Error).message}`; // e.g. an invalid time zone
    isError = true;
  }
  console.log(`ran get_time(${timezone}) -> ${content}`);
  results.push({ type: "tool_result", tool_use_id: block.id, content, ...(isError ? { is_error: true } : {}) });
}
messages.push({ role: "assistant", content: first.content });
messages.push({ role: "user", content: results });

// Round 2: the model reads the results and answers.
const second = await client.beta.messages.create({ ...request, messages });
console.log("\nstop_reason:", second.stop_reason);
for (const b of second.content) if (b.type === "text") console.log(b.text);
