// Gemini provider against a FAKE @google/genai client: no key, no network.
import { ApiError, type GoogleGenAI } from "@google/genai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineTool, GeminiProvider, runAgent, type AgentEvent, type AgentResult, type Workspace } from "../src/index.ts";

type Chunk = Record<string, unknown>;
type Step = Chunk[] | Error;

function chunk(parts: Record<string, unknown>[], extra: Chunk = {}): Chunk {
  return {
    candidates: [{ content: { role: "model", parts }, ...extra }],
    usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, thoughtsTokenCount: 5 },
    modelVersion: "gemini-test",
  };
}

function fakeGemini(script: Step[]) {
  const requests: { contents: unknown[] }[] = [];
  const client = {
    models: {
      async generateContentStream(params: { contents: unknown[] }) {
        requests.push(structuredClone({ contents: params.contents }));
        const next = script.shift();
        if (!next) throw new Error("fake gemini: script exhausted");
        if (next instanceof Error) throw next;
        return (async function* () {
          yield* next;
        })();
      },
    },
  };
  const sleeps: number[] = [];
  const provider = new GeminiProvider({
    model: "gemini-test",
    client: client as unknown as GoogleGenAI,
    sleep: async (ms) => void sleeps.push(ms),
  });
  return { provider, requests, sleeps };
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

async function collect(gen: AsyncGenerator<AgentEvent>) {
  const events: AgentEvent[] = [];
  for await (const e of gen) events.push(e);
  const last = events.at(-1);
  if (last?.type !== "done") throw new Error("last event was not done");
  return { events, result: last.result as AgentResult };
}

describe("GeminiProvider", () => {
  it("runs tool calls (even with finishReason STOP) and echoes thought signatures back unchanged", async () => {
    const { provider, requests } = fakeGemini([
      [
        chunk([{ text: "Let me check.", thought: true }]),
        chunk([{ functionCall: { id: "fc1", name: "echo", args: { text: "hi" } }, thoughtSignature: "SIG123" }], {
          finishReason: "STOP",
        }),
      ],
      [chunk([{ text: "Done." }], { finishReason: "STOP" })],
    ]);
    const { events, result } = await collect(runAgent({ task: "say hi", workspace, tools: [echo], provider }));

    expect(result.status).toBe("completed");
    expect(result.summary).toBe("Done.");
    expect(events).toContainEqual({ type: "thinking_delta", text: "Let me check." });

    const second = requests[1]!.contents as any[];
    expect(second).toHaveLength(3);
    // The model turn is replayed with its signature intact...
    expect(second[1].parts[1]).toEqual({ functionCall: { id: "fc1", name: "echo", args: { text: "hi" } }, thoughtSignature: "SIG123" });
    // ...and the tool result goes back as a functionResponse with the same id.
    expect(second[2]).toEqual({
      role: "user",
      parts: [{ functionResponse: { id: "fc1", name: "echo", response: { output: "echo: hi" } } }],
    });
    expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });

  it("makes up ids when Gemini sends none, and sends errors as { error }", async () => {
    const { provider, requests } = fakeGemini([
      [chunk([{ functionCall: { name: "echo", args: { text: 5 } } }])],
      [chunk([{ text: "ok" }])],
    ]);
    await collect(runAgent({ task: "x", workspace, tools: [echo], provider }));
    const response = (requests[1]!.contents as any[])[2].parts[0].functionResponse;
    expect(response.id).toBeUndefined();
    expect(response.name).toBe("echo");
    expect(response.response.error).toContain("INVALID_JSON");
  });

  it("waits and retries when the model is busy (503) or rate-limited (429)", async () => {
    const busy = new ApiError({ message: "high demand", status: 503 });
    const limited = new ApiError({ message: '{"retryDelay": "7s"}', status: 429 });
    const { provider, sleeps } = fakeGemini([busy, limited, [chunk([{ text: "finally" }])]]);
    const { result } = await collect(runAgent({ task: "x", workspace, tools: [echo], provider }));
    expect(result.status).toBe("completed");
    expect(sleeps).toEqual([5000, 7000]); // default backoff, then the server's retryDelay
  });

  it("gives up with an error when the model stays busy", async () => {
    const busy = () => new ApiError({ message: "high demand", status: 503 });
    const { provider } = fakeGemini([busy(), busy(), busy(), busy(), busy()]);
    const { result } = await collect(runAgent({ task: "x", workspace, tools: [echo], provider }));
    expect(result.status).toBe("error");
    expect(result.error).toMatch(/503 after 5 attempts/);
  });

  it("treats a bad key as fatal and a safety block as a refusal", async () => {
    const badKey = fakeGemini([new ApiError({ message: "API key not valid", status: 400 })]);
    expect((await collect(runAgent({ task: "x", workspace, tools: [echo], provider: badKey.provider }))).result.status).toBe("error");

    const blocked = fakeGemini([[chunk([], { finishReason: "SAFETY" })]]);
    const { result } = await collect(runAgent({ task: "x", workspace, tools: [echo], provider: blocked.provider }));
    expect(result.status).toBe("refused");
  });

  it("retries a malformed function call without adding it to the history", async () => {
    const { provider, requests } = fakeGemini([
      [chunk([], { finishReason: "MALFORMED_FUNCTION_CALL" })],
      [chunk([{ text: "ok" }])],
    ]);
    const { events, result } = await collect(runAgent({ task: "x", workspace, tools: [echo], provider }));
    expect(result.status).toBe("completed");
    expect(events.some((e) => e.type === "retry")).toBe(true);
    expect(requests[1]!.contents).toHaveLength(1);
  });
});
