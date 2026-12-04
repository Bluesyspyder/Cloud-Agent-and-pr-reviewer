import { ApiError, GoogleGenAI, type Content, type GenerateContentConfig, type Part } from "@google/genai";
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

/** Google's recommended Flash model at the time of writing. Override with AGENT_MODEL. */
export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";

/** Waits between attempts when the API says it's busy (503) or rate-limited (429). */
const BACKOFF_SECONDS = [5, 15, 30, 60];
/** A single model turn that takes longer than this is abandoned and retried. */
const TURN_TIMEOUT_MS = 180_000;

const REFUSAL_REASONS = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY"]);

export interface GeminiProviderOptions {
  model?: string;
  apiKey?: string;
  /** Inject a client (tests pass a fake). */
  client?: GoogleGenAI;
  /** Override the sleep used for backoff (tests). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Gemini via Google's @google/genai SDK.
 *
 * Gemini attaches a `thoughtSignature` to parts of its replies (notably to
 * function calls). Those must be sent back exactly as received or later
 * requests fail, so we keep Gemini's own `Content` objects as the history.
 *
 * Cost is reported as $0: this project runs on the free tier. If you move to
 * a paid tier, add the model's prices here.
 */
export class GeminiProvider implements ModelProvider {
  readonly name = "gemini";
  readonly model: string;
  #client: GoogleGenAI | undefined;
  readonly #apiKey: string | undefined;
  readonly #sleep: NonNullable<GeminiProviderOptions["sleep"]>;

  constructor(opts: GeminiProviderOptions = {}) {
    this.model = opts.model ?? DEFAULT_GEMINI_MODEL;
    this.#client = opts.client;
    this.#apiKey = opts.apiKey;
    this.#sleep = opts.sleep ?? sleep;
  }

  startConversation(opts: ConversationOptions, firstUserMessage: string): Conversation {
    if (!this.#client) {
      if (!this.#apiKey) throw new Error("GEMINI_API_KEY is not set.");
      // v1beta: the `-latest` aliases, tools and thinking options live here.
      this.#client = new GoogleGenAI({ apiKey: this.#apiKey, apiVersion: "v1beta" });
    }
    return new GeminiConversation(this.#client, this.model, opts, firstUserMessage, this.#sleep);
  }
}

class GeminiConversation implements Conversation {
  readonly #contents: Content[];
  readonly #config: GenerateContentConfig;
  #callCounter = 0;

  constructor(
    private readonly client: GoogleGenAI,
    private readonly model: string,
    opts: ConversationOptions,
    firstUserMessage: string,
    private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
  ) {
    this.#contents = [{ role: "user", parts: [{ text: firstUserMessage }] }];
    this.#config = {
      systemInstruction: opts.system,
      tools: [
        {
          functionDeclarations: opts.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parametersJsonSchema: t.inputSchema,
          })),
        },
      ],
      // Show thought summaries. (`effort` isn't mapped: which thinking levels
      // are accepted differs between Gemini models, and a wrong one is a 400.)
      thinkingConfig: { includeThoughts: true },
    };
  }

  async *next(signal?: AbortSignal): AsyncGenerator<StreamDelta, ModelTurn, undefined> {
    const parts: Part[] = [];
    let finishReason: string | undefined;
    let blockReason: string | undefined;
    let usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let servedBy = this.model;

    for (let attempt = 0; ; attempt++) {
      let yielded = false;
      // Free-tier models sometimes accept a request and then never answer.
      const timeout = AbortSignal.timeout(TURN_TIMEOUT_MS);
      try {
        const stream = await this.client.models.generateContentStream({
          model: this.model,
          contents: this.#contents,
          config: { ...this.#config, abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout },
        });
        for await (const chunk of stream) {
          if (chunk.modelVersion) servedBy = chunk.modelVersion;
          if (chunk.promptFeedback?.blockReason) blockReason = chunk.promptFeedback.blockReason;
          if (chunk.usageMetadata) usage = toTokenUsage(chunk.usageMetadata); // cumulative; last one wins
          const candidate = chunk.candidates?.[0];
          if (candidate?.finishReason) finishReason = candidate.finishReason;
          for (const part of candidate?.content?.parts ?? []) {
            parts.push(part); // keep every part as-is: it may carry a thoughtSignature
            if (part.text) {
              yielded = true;
              yield { type: part.thought ? "thinking" : "text", text: part.text };
            }
          }
        }
        break;
      } catch (err) {
        if (signal?.aborted) throw new ProviderError("aborted", false, { cause: err });
        const timedOut = timeout.aborted;
        const status = err instanceof ApiError ? err.status : timedOut ? 504 : undefined;
        const busy = status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
        // Before anything was streamed we can quietly wait and try again.
        if (busy && !yielded && attempt < BACKOFF_SECONDS.length) {
          const waitS = retryDelaySeconds(err) ?? BACKOFF_SECONDS[attempt]!;
          await this.sleep(waitS * 1000, signal);
          parts.length = 0;
          continue;
        }
        const message = err instanceof Error ? err.message : String(err);
        // Out of retries on a busy/limited model: report it, don't loop forever.
        if (busy) throw new ProviderError(`Gemini ${status} after ${attempt + 1} attempts: ${shortError(message)}`, false, { cause: err });
        // 4xx = bad key / bad request: not retryable. No status = network: retryable.
        throw new ProviderError(shortError(message), status === undefined, { cause: err });
      }
    }

    if (finishReason === "MALFORMED_FUNCTION_CALL") {
      // The model emitted a broken tool call. Nothing was appended, so the
      // loop can simply ask again.
      throw new ProviderError("Gemini produced a malformed function call.", true);
    }

    if (parts.length > 0) this.#contents.push({ role: "model", parts });

    const toolCalls: ToolCall[] = [];
    for (const part of parts) {
      const fc = part.functionCall;
      if (!fc?.name) continue;
      // Gemini usually sends an id; make one up if it doesn't.
      toolCalls.push({ id: fc.id ?? `call_${++this.#callCounter}`, name: fc.name, input: fc.args ?? {} });
    }

    const text = parts
      .filter((p) => p.text && !p.thought)
      .map((p) => p.text)
      .join("")
      .trim();

    let stop: TurnStop;
    if (blockReason || (finishReason && REFUSAL_REASONS.has(finishReason))) stop = "refusal";
    else if (toolCalls.length > 0) stop = "tool_use"; // Gemini reports STOP even when it calls tools
    else if (finishReason === "MAX_TOKENS") stop = "max_tokens";
    else stop = "end_turn";

    const turn: ModelTurn = { model: servedBy, text, toolCalls, stop, usage, costUsd: 0 };
    if (stop === "refusal") turn.refusalReason = `Gemini blocked the response (${blockReason ?? finishReason}).`;
    return turn;
  }

  addToolResults(results: ToolResultInput[]): void {
    const idsSentByModel = new Set(
      (this.#contents.at(-1)?.parts ?? []).flatMap((p) => (p.functionCall?.id ? [p.functionCall.id] : [])),
    );
    this.#contents.push({
      role: "user",
      parts: results.map((r) => ({
        functionResponse: {
          // Echo the id only if Gemini sent one (ours are made up).
          ...(idsSentByModel.has(r.id) ? { id: r.id } : {}),
          name: r.name,
          response: r.isError ? { error: r.output } : { output: r.output },
        },
      })),
    });
  }

  transcript(): unknown[] {
    return this.#contents;
  }
}

function toTokenUsage(u: {
  promptTokenCount?: number;
  cachedContentTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
}): TokenUsage {
  const cached = u.cachedContentTokenCount ?? 0;
  return {
    inputTokens: (u.promptTokenCount ?? 0) - cached,
    // Thinking tokens are billed as output.
    outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
  };
}

/** Google's 429s often say how long to wait: "retryDelay": "17s". */
function retryDelaySeconds(err: unknown): number | undefined {
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(err instanceof Error ? err.message : "");
  return m ? Math.min(Math.ceil(Number(m[1])), 120) : undefined;
}

/** Pull the human-readable message out of Google's nested JSON errors. */
function shortError(message: string): string {
  // The SDK wraps Google's JSON error inside another JSON string, so unescape
  // once and take the innermost "message" that is plain text.
  const flat = message.replace(/\\"/g, '"').replace(/\\n/g, " ");
  const inner = [...flat.matchAll(/"message"\s*:\s*"([^"{]+)"/g)].at(-1)?.[1];
  return (inner ?? message).trim().slice(0, 300);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });
}
