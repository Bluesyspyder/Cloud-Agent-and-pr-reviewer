import type { TokenUsage } from "./types.ts";

// ---------------------------------------------------------------------------
// The agent loop talks to models only through this interface, so the same
// loop runs on Claude, Gemini, or (later) a local model.
//
// Each provider keeps the conversation in its OWN native format. That matters:
// providers attach opaque data to replies (Claude's thinking blocks, Gemini's
// thought signatures) that must be sent back byte-for-byte, so converting the
// history into a lowest-common-denominator format would break them.
// ---------------------------------------------------------------------------

/** A tool as the model sees it: name, description, JSON Schema for its input. */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface ToolResultInput {
  id: string;
  name: string;
  output: string;
  isError: boolean;
}

export type StreamDelta = { type: "text"; text: string } | { type: "thinking"; text: string };

export type TurnStop =
  | "end_turn" // the model is done
  | "tool_use" // the model wants tools run
  | "max_tokens" // the reply was cut off
  | "refusal" // the model / safety system declined
  | "pause"; // the provider paused the turn; call next() again

export interface ModelTurn {
  /** Model that actually produced this reply (can differ after a fallback). */
  model: string;
  text: string;
  toolCalls: ToolCall[];
  stop: TurnStop;
  usage: TokenUsage;
  costUsd: number;
  refusalReason?: string;
}

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ConversationOptions {
  system: string;
  tools: ToolSpec[];
  effort: Effort;
}

export interface ModelProvider {
  /** "anthropic", "gemini", ... */
  readonly name: string;
  readonly model: string;
  startConversation(opts: ConversationOptions, firstUserMessage: string): Conversation;
}

export interface Conversation {
  /**
   * Send the history so far, stream the reply's deltas, return the turn.
   * On success the reply has been appended to the history. On failure
   * (thrown error) the history is unchanged, so the call can simply be retried.
   */
  next(signal?: AbortSignal): AsyncGenerator<StreamDelta, ModelTurn, undefined>;
  /** Append the results of the last turn's tool calls, all in one message. */
  addToolResults(results: ToolResultInput[]): void;
  /** Provider-native history, for run logs. */
  transcript(): unknown[];
}

/**
 * Thrown by providers. `retryable` = a dropped connection, a busy server, an
 * unparseable reply: worth asking again. Not retryable = bad key, bad request.
 */
export class ProviderError extends Error {
  override name = "ProviderError";
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean, options?: { cause?: unknown }) {
    super(message, options);
    this.retryable = retryable;
  }
}
