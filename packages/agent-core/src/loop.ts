import { z } from "zod";
import { addUsage, emptyUsage } from "./pricing.ts";
import { buildTaskMessage, DEFAULT_SYSTEM_PROMPT } from "./prompt.ts";
import { ProviderError, type ModelTurn, type ToolCall, type ToolResultInput, type ToolSpec } from "./provider.ts";
import { createProviderFromEnv } from "./providers/index.ts";
import {
  ToolError,
  type AgentEvent,
  type AgentResult,
  type AgentStatus,
  type RunAgentOptions,
  type Tool,
} from "./types.ts";

const DEFAULT_MAX_STEPS = 50;
/** Retries for a turn that failed in a retryable way (dropped stream, malformed tool call). */
const MAX_TURN_RETRIES = 2;

/**
 * The agent loop:
 *
 *   conversation = [task]
 *   repeat up to maxSteps:
 *     reply = model(system, tools, conversation)   <- the WHOLE history every time
 *     conversation += reply
 *     if reply has no tool calls: done
 *     conversation += [run each tool call]
 *
 * It's an async generator: callers `for await` over the events and the last
 * one is always `{ type: "done", result }`. Which model runs is decided by
 * `opts.provider` (Claude, Gemini, ...); this file doesn't know or care.
 */
export async function* runAgent(opts: RunAgentOptions): AsyncGenerator<AgentEvent, void, undefined> {
  const provider = opts.provider ?? createProviderFromEnv();
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const { signal } = opts;

  const toolsByName = new Map(opts.tools.map((t) => [t.name, t]));
  const conversation = provider.startConversation(
    {
      system: opts.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
      tools: opts.tools.map(toToolSpec),
      effort: opts.effort ?? "high",
    },
    buildTaskMessage(opts.task, opts.workspace),
  );

  let usage = emptyUsage();
  let costUsd = 0;
  let lastText = "";
  let step = 0;
  let failures = 0;

  const done = (status: AgentStatus, error?: string): AgentEvent => {
    const result: AgentResult = {
      status,
      summary: lastText,
      steps: step,
      usage,
      costUsd,
      provider: provider.name,
      model: provider.model,
      messages: conversation.transcript(),
    };
    if (error) result.error = error;
    return { type: "done", result };
  };

  while (step < maxSteps) {
    if (signal?.aborted) return yield done("aborted");
    step++;
    yield { type: "turn_start", step };

    // ---- 1. Call the model (streamed) -------------------------------------
    let turn: ModelTurn;
    try {
      const stream = conversation.next(signal);
      let r = await stream.next();
      while (!r.done) {
        yield r.value.type === "text" ? { type: "text_delta", text: r.value.text } : { type: "thinking_delta", text: r.value.text };
        r = await stream.next();
      }
      turn = r.value;
      failures = 0;
    } catch (err) {
      if (signal?.aborted) return yield done("aborted");
      const retryable = err instanceof ProviderError && err.retryable;
      if (!retryable || failures >= MAX_TURN_RETRIES) return yield done("error", errorMessage(err));
      // The failed turn was never added to the history, so just ask again.
      failures++;
      step--;
      yield { type: "retry", reason: errorMessage(err) };
      continue;
    }

    // ---- 2. Book-keeping ---------------------------------------------------
    usage = addUsage(usage, turn.usage);
    costUsd += turn.costUsd;
    yield { type: "usage", step, model: turn.model, usage: turn.usage, costUsd: turn.costUsd, totalCostUsd: costUsd };
    if (turn.text) lastText = turn.text;

    // ---- 3. Decide whether we're done --------------------------------------
    switch (turn.stop) {
      case "refusal":
        // A refusal can cut a tool call off mid-input: never run that turn's tools.
        return yield done("refused", turn.refusalReason);
      case "max_tokens":
        // A truncated tool input can still look valid. Don't run it.
        if (turn.toolCalls.length > 0) return yield done("error", "The reply hit max_tokens in the middle of a tool call.");
        return yield done("completed");
      case "pause":
        continue;
      case "end_turn":
        if (turn.toolCalls.length === 0) return yield done("completed");
    }

    // ---- 4. Run the tools, send ALL results back in ONE message ------------
    const results: ToolResultInput[] = [];
    for (const call of turn.toolCalls) {
      yield { type: "tool_call", id: call.id, name: call.name, input: call.input };
      const { output, isError } = await executeToolCall(call, toolsByName, opts);
      yield { type: "tool_result", id: call.id, name: call.name, output, isError };
      results.push({ id: call.id, name: call.name, output, isError });
    }
    conversation.addToolResults(results);

    if (opts.maxCostUsd !== undefined && costUsd >= opts.maxCostUsd) {
      return yield done("cost_cap", `Spent $${costUsd.toFixed(2)}, cap is $${opts.maxCostUsd.toFixed(2)}.`);
    }
  }

  yield done("max_steps", `Stopped after ${maxSteps} steps.`);
}

async function executeToolCall(
  call: ToolCall,
  toolsByName: Map<string, Tool>,
  opts: RunAgentOptions,
): Promise<{ output: string; isError: boolean }> {
  const tool = toolsByName.get(call.name);
  if (!tool) return { output: `Unknown tool "${call.name}".`, isError: true };

  // Never trust tool input: with streamed tool calls the provider may not have
  // validated it, and a tolerant JSON parser can return a silently truncated
  // object. Validate against the schema before running anything.
  const parsed = tool.schema.safeParse(call.input);
  if (!parsed.success) {
    return {
      output: JSON.stringify({ INVALID_JSON: JSON.stringify(call.input), problems: z.prettifyError(parsed.error) }),
      isError: true,
    };
  }

  if (tool.requiresApproval && opts.approveToolCall) {
    const ok = await opts.approveToolCall({ tool, input: parsed.data });
    if (!ok) return { output: "The user declined to run this. Try a different approach or ask for guidance.", isError: true };
  }

  try {
    const output = await tool.run(parsed.data, { workspace: opts.workspace, signal: opts.signal });
    return { output: output || "(no output)", isError: false };
  } catch (err) {
    // ToolError = expected failure (file not found, edit didn't match...).
    // Anything else is a bug in the tool, but the model may still route around it.
    const prefix = err instanceof ToolError ? "" : "Tool crashed: ";
    return { output: prefix + errorMessage(err), isError: true };
  }
}

/** Zod schema -> the JSON Schema shape the model sees. */
function toToolSpec(tool: Tool): ToolSpec {
  // io: "input" describes what the model must SEND, so fields with a .default()
  // are optional (the default "output" mode would mark them required).
  const { $schema: _ignored, ...schema } = z.toJSONSchema(tool.schema, { io: "input" }) as Record<string, unknown>;
  return { name: tool.name, description: tool.description, inputSchema: schema };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
