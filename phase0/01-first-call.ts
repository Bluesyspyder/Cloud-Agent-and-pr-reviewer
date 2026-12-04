// Phase 0, idea 1: how an LLM API call works.
//   npm run phase0:first-call
//
// What to notice:
//  - You send a list of messages and get one reply back.
//  - The model has NO memory between calls. Call 2 knows nothing about call 1
//    unless you send call 1's messages again (call 3).
//  - Every reply reports token usage; you pay per input and output token.
import Anthropic from "@anthropic-ai/sdk";
import { loadProjectEnv } from "@cloud-agent/core";

loadProjectEnv(".env"); // see packages/agent-core/src/env.ts for why not process.loadEnvFile
const client = new Anthropic(); // reads ANTHROPIC_API_KEY (or an `ant auth login` profile)
const MODEL = "claude-opus-5-5";

async function ask(messages: Anthropic.Beta.BetaMessageParam[]) {
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    system: "You are a concise teacher. Answer in at most two sentences.",
    messages,
    output_config: { effort: "low" }, // a trivial question; no need to think hard
    // Refusal fallback: if the model declines on policy grounds, the API
    // retries on a fallback model in the same call.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
  });
  const text = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  const u = response.usage;
  const cost = (u.input_tokens * 4 + u.output_tokens * 20) / 1_000_000; // Opus 5.5: $4 in / $20 out per 1M
  console.log(`> ${text}`);
  console.log(`  [${u.input_tokens} input + ${u.output_tokens} output tokens = ~$${cost.toFixed(5)}]\n`);
  return response;
}

const question = "My favourite number is 42. Why does an LLM API need the whole conversation on every call?";

console.log("Call 1: ask a question");
const first = await ask([{ role: "user", content: question }]);

console.log("Call 2: a follow-up WITHOUT the history");
await ask([{ role: "user", content: "What is my favourite number?" }]);

console.log("Call 3: the same follow-up WITH the history resent");
await ask([
  { role: "user", content: question },
  { role: "assistant", content: first.content },
  { role: "user", content: "What is my favourite number?" },
]);
