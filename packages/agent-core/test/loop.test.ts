// Tests the agent loop with a FAKE model, so no API key or tokens are needed.
// The fake returns scripted replies and records every request it receives.
import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AnthropicProvider, defineTool, runAgent, type AgentEvent, type AgentResult, type Workspace } from "../src/index.ts";

type Block = Record<string, unknown>;

function reply(content: Block[], stop_reason: string) {
  return {
    id: "msg_fake",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content,
    stop_reason,
    stop_details: null,
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  };
}

function fakeClient(script: ReturnType<typeof reply>[]) {
  const requests: Record<string, unknown>[] = [];
  const client = {
    beta: {
      messages: {
        stream(params: Record<string, unknown>) {
          // Deep-copy: the loop keeps mutating its messages array afterwards.
          requests.push(structuredClone(params));
          const next = script.shift();
          if (!next) throw new Error("fake model: script exhausted");
          return {
            async *[Symbol.asyncIterator]() {
              for (const b of next.content) {
                if (b.type === "text") yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: b.text } };
              }
            },
            finalMessage: async () => next,
          };
        },
      },
    },
  };
  return { provider: new AnthropicProvider({ client: client as unknown as Anthropic }), requests };
}

const workspace = { root: "/repo", description: "fake" } as Workspace;

const echo = defineTool({
  name: "echo",
  description: "Echo text back.",
  schema: z.object({ text: z.string() }),
  async run({ text }) {
    return `echo: ${text}`;
  },
});

const dangerous = defineTool({
  name: "dangerous",
  description: "Needs approval.",
  requiresApproval: true,
  schema: z.object({}),
  async run() {
    return "ran!";
  },
});

async function collect(gen: AsyncGenerator<AgentEvent>) {
  const events: AgentEvent[] = [];
  for await (const e of gen) events.push(e);
  const last = events.at(-1);
  if (last?.type !== "done") throw new Error("last event was not done");
  return { events, result: last.result as AgentResult };
}

describe("runAgent", () => {
  it("runs tools, sends results back, and stops when the model stops calling tools", async () => {
    const { provider, requests } = fakeClient([
      reply([{ type: "tool_use", id: "t1", name: "echo", input: { text: "hi" } }], "tool_use"),
      reply([{ type: "text", text: "All done." }], "end_turn"),
    ]);
    const { events, result } = await collect(runAgent({ task: "say hi", workspace, tools: [echo], provider }));

    expect(result.status).toBe("completed");
    expect(result.summary).toBe("All done.");
    expect(result.steps).toBe(2);
    expect(events.map((e) => e.type)).toContain("tool_call");

    // The second request must carry the WHOLE history: task, tool call, tool result.
    const second = requests[1]!.messages as Anthropic.Beta.BetaMessageParam[];
    expect(second).toHaveLength(3);
    expect(second[2]).toEqual({ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "echo: hi" }] });

    // Cost: 2 calls x (100 in x $4 + 20 out x $20) / 1M
    expect(result.costUsd).toBeCloseTo(2 * (100 * 4 + 20 * 20) / 1e6);
  });

  it("returns invalid tool input to the model as an error instead of running the tool", async () => {
    const { provider, requests } = fakeClient([
      reply([{ type: "tool_use", id: "t1", name: "echo", input: { text: 42 } }], "tool_use"),
      reply([{ type: "text", text: "ok" }], "end_turn"),
    ]);
    await collect(runAgent({ task: "x", workspace, tools: [echo], provider }));
    const toolResult = ((requests[1]!.messages as any[])[2].content as any[])[0];
    expect(toolResult.is_error).toBe(true);
    expect(toolResult.content).toContain("INVALID_JSON");
  });

  it("asks for approval and reports a declined call to the model", async () => {
    const { provider, requests } = fakeClient([
      reply([{ type: "tool_use", id: "t1", name: "dangerous", input: {} }], "tool_use"),
      reply([{ type: "text", text: "fine" }], "end_turn"),
    ]);
    const asked: string[] = [];
    await collect(
      runAgent({
        task: "x",
        workspace,
        tools: [dangerous],
        provider,
        approveToolCall: async ({ tool }) => (asked.push(tool.name), false),
      }),
    );
    expect(asked).toEqual(["dangerous"]);
    const toolResult = ((requests[1]!.messages as any[])[2].content as any[])[0];
    expect(toolResult.is_error).toBe(true);
    expect(toolResult.content).toMatch(/declined/);
  });

  it("stops at maxSteps", async () => {
    const loopForever = Array.from({ length: 5 }, (_, i) =>
      reply([{ type: "tool_use", id: `t${i}`, name: "echo", input: { text: "again" } }], "tool_use"),
    );
    const { provider } = fakeClient(loopForever);
    const { result } = await collect(runAgent({ task: "x", workspace, tools: [echo], provider, maxSteps: 3 }));
    expect(result.status).toBe("max_steps");
    expect(result.steps).toBe(3);
  });

  it("stops at the cost cap", async () => {
    const { provider } = fakeClient([
      reply([{ type: "tool_use", id: "t1", name: "echo", input: { text: "a" } }], "tool_use"),
      reply([{ type: "text", text: "never reached" }], "end_turn"),
    ]);
    const { result } = await collect(runAgent({ task: "x", workspace, tools: [echo], provider, maxCostUsd: 0.0001 }));
    expect(result.status).toBe("cost_cap");
  });

  it("never runs tools from a refused turn", async () => {
    const { provider } = fakeClient([reply([{ type: "tool_use", id: "t1", name: "dangerous", input: {} }], "refusal")]);
    let ran = false;
    const spy = defineTool({ ...dangerous, requiresApproval: false, async run() { ran = true; return ""; } });
    const { result } = await collect(runAgent({ task: "x", workspace, tools: [spy], provider }));
    expect(result.status).toBe("refused");
    expect(ran).toBe(false);
  });

  it("sends a stable request: system prompt, tool schemas, caching and fallbacks", async () => {
    const { provider, requests } = fakeClient([reply([{ type: "text", text: "hi" }], "end_turn")]);
    await collect(runAgent({ task: "x", workspace, tools: [echo], provider }));
    const req = requests[0]!;
    expect(req.model).toBe("claude-opus-5-5");
    expect(req.cache_control).toEqual({ type: "ephemeral" });
    expect(req.fallbacks).toBe("default");
    expect(req.tools).toEqual([
      {
        name: "echo",
        description: "Echo text back.",
        eager_input_streaming: true,
        input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      },
    ]);
  });
});
