// Phase 0, idea 3: the agent loop. An agent is tool calling in a loop.
//   npm run phase0:mini-loop
//   npm run phase0:mini-loop -- "How many lines of TypeScript are in packages/?"
//
// This is the whole idea in about 30 lines. packages/agent-core/src/loop.ts is
// the same loop with streaming, validation, cost tracking and limits added.
//
// It runs real shell commands on YOUR machine, so it asks before each one.
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import Anthropic from "@anthropic-ai/sdk";
import { loadProjectEnv } from "@cloud-agent/core";

loadProjectEnv(".env"); // see packages/agent-core/src/env.ts for why not process.loadEnvFile
const client = new Anthropic();
const rl = createInterface({ input: process.stdin, output: process.stdout });
const SHELL = process.env.AGENT_SHELL ?? (process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "/bin/bash");

const tools: Anthropic.Beta.BetaTool[] = [
  {
    name: "bash",
    description: "Run a bash command in the current folder and return its output.",
    input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  },
];

async function runBash(command: string): Promise<string> {
  const answer = await rl.question(`\n  run \x1b[36m${command}\x1b[0m ? [y/N] `);
  if (answer.trim().toLowerCase() !== "y") return "The user declined to run this command.";
  const r = spawnSync(SHELL, ["-c", command], { encoding: "utf8", timeout: 60_000 });
  return `exit ${r.status}\n${r.stdout}${r.stderr}`.slice(-10_000); // keep the last 10k chars
}

const task = process.argv[2] ?? "Count the .ts files in this folder, not counting node_modules.";
const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: task }];
const MAX_STEPS = 10;

for (let step = 1; step <= MAX_STEPS; step++) {
  const reply = await client.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    system: "You are a helpful agent. Use the bash tool to find things out. Be brief.",
    tools,
    messages, // the WHOLE conversation, every time
    output_config: { effort: "low" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
  });
  messages.push({ role: "assistant", content: reply.content });
  for (const b of reply.content) if (b.type === "text") console.log(`\n[step ${step}] ${b.text}`);

  const calls = reply.content.filter((b) => b.type === "tool_use");
  if (calls.length === 0) break; // no tool calls = the model says it's done

  const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
  for (const call of calls) {
    const output = await runBash((call.input as { command: string }).command);
    results.push({ type: "tool_result", tool_use_id: call.id, content: output });
  }
  messages.push({ role: "user", content: results });
}

console.log(`\n(${messages.length} messages in the final history)`);
rl.close();
