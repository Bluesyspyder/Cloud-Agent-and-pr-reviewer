import Anthropic from "@anthropic-ai/sdk";
import { estimateCostUsd } from "../pricing.ts";
import {
  ProviderError,
  type Conversation,
  type ConversationOptions,
  type ModelProvider,
  type ModelTurn,
  type StreamDelta,
  type ToolCall,
  type ToolResultInput,
  type TurnStop,
} from "../provider.ts";
import type { TokenUsage } from "../types.ts";
import { echoableContent } from "./anthropic-fallback.ts";

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";
/** Streaming lets us use a large output cap without hitting HTTP timeouts. */
const MAX_OUTPUT_TOKENS = 64_000;

type MessageParam = Anthropic.Beta.BetaMessageParam;

export interface AnthropicProviderOptions {
  model?: string;
  /** Inject a client (tests pass a fake). Defaults to `new Anthropic()`. */
  client?: Anthropic;
}

/** Claude via the Anthropic Messages API (beta namespace, for refusal fallbacks). */
export class AnthropicProvider implements ModelProvider {
  readonly name = "anthropic";
  readonly model: string;
  #client: Anthropic | undefined;

  constructor(opts: AnthropicProviderOptions = {}) {
    this.model = opts.model ?? DEFAULT_ANTHROPIC_MODEL;
    this.#client = opts.client;
  }

  startConversation(opts: ConversationOptions, firstUserMessage: string): Conversation {
    const client = (this.#client ??= new Anthropic());
    return new AnthropicConversation(client, this.model, opts, firstUserMessage);
  }
}

class AnthropicConversation implements Conversation {
  readonly #messages: MessageParam[];
  readonly #tools: Anthropic.Beta.BetaTool[];

  constructor(
    private readonly client: Anthropic,
    private readonly model: string,
    private readonly opts: ConversationOptions,
    firstUserMessage: string,
  ) {
    this.#messages = [{ role: "user", content: firstUserMessage }];
    this.#tools = opts.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
      // Stream tool input (e.g. a whole file for write_file) as it's generated
      // instead of in one burst. The loop validates every input itself.
      eager_input_streaming: true,
    }));
  }

  async *next(signal?: AbortSignal): AsyncGenerator<StreamDelta, ModelTurn, undefined> {
    let message: Anthropic.Beta.BetaMessage;
    try {
      const stream = this.client.beta.messages.stream(
        {
          model: this.model,
          max_tokens: MAX_OUTPUT_TOKENS,
          system: this.opts.system,
          tools: this.#tools,
          messages: this.#messages,
          // Summarised thinking so the CLI can show "what it's thinking".
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort: this.opts.effort },
          // Auto-cache the longest stable prefix (tools + system + history so
          // far). Each turn re-reads the previous turn's prefix at ~10% price.
          cache_control: { type: "ephemeral" },
          // If the model declines on policy grounds, the API retries on a
          // fallback model inside the same call. See anthropic-fallback.ts.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        },
        { signal },
      );
      for await (const event of stream) {
        if (event.type === "content_block_delta") {
          if (event.delta.type === "text_delta") yield { type: "text", text: event.delta.text };
          else if (event.delta.type === "thinking_delta") yield { type: "thinking", text: event.delta.thinking };
        }
      }
      message = await stream.finalMessage();
    } catch (err) {
      // Typed API errors (bad key, bad request, rate limit after the SDK's own
      // 2 retries) aren't worth retrying. Anything else is a dropped stream or
      // tool-input JSON the SDK couldn't parse: retry.
      const retryable = !(err instanceof Anthropic.APIError);
      throw new ProviderError(err instanceof Error ? err.message : String(err), retryable, { cause: err });
    }

    const content = echoableContent(message.content);
    this.#messages.push({ role: "assistant", content });

    const usage = toTokenUsage(message.usage);
    const toolCalls: ToolCall[] = content.flatMap((b) =>
      b.type === "tool_use" ? [{ id: b.id, name: b.name, input: b.input }] : [],
    );
    const turn: ModelTurn = {
      model: message.model,
      text: content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim(),
      toolCalls,
      stop: mapStop(message.stop_reason, toolCalls.length > 0),
      usage,
      costUsd: estimateCostUsd(message.model, usage),
    };
    if (message.stop_reason === "refusal") {
      turn.refusalReason = message.stop_details?.explanation ?? "The model declined this request.";
    }
    return turn;
  }

  addToolResults(results: ToolResultInput[]): void {
    this.#messages.push({
      role: "user",
      content: results.map((r) => ({
        type: "tool_result" as const,
        tool_use_id: r.id,
        content: r.output,
        ...(r.isError ? { is_error: true } : {}),
      })),
    });
  }

  transcript(): unknown[] {
    return this.#messages;
  }
}

function mapStop(stop: string | null, hasToolCalls: boolean): TurnStop {
  switch (stop) {
    case "refusal":
      return "refusal";
    case "max_tokens":
      return "max_tokens";
    case "pause_turn":
      return "pause";
    default:
      return hasToolCalls ? "tool_use" : "end_turn";
  }
}

function toTokenUsage(u: Anthropic.Beta.BetaUsage): TokenUsage {
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
  };
}
