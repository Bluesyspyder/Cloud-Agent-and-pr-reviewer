import type { z } from "zod";
import type { Effort, ModelProvider } from "./provider.ts";

// ---------------------------------------------------------------------------
// Workspace: where the agent's tools act.
//
// Phase 1: a folder on your disk (LocalWorkspace in @cloud-agent/tools).
// Phase 2: a Docker container or hosted sandbox implementing the SAME interface,
// so neither the tools nor the agent loop change when you swap it in.
// ---------------------------------------------------------------------------

export interface ExecResult {
  stdout: string;
  stderr: string;
  /** null when the process was killed (timeout / abort). */
  exitCode: number | null;
  timedOut: boolean;
}

export interface ExecOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Extra environment variables for this one command (e.g. a git token). */
  env?: Record<string, string>;
}

export interface Workspace {
  /** Absolute path of the repo root inside the workspace. */
  readonly root: string;
  /** One line shown to the model, e.g. "local folder" or "docker sandbox". */
  readonly description: string;
  readFile(path: string): Promise<string>;
  /** Creates parent directories as needed. */
  writeFile(path: string, content: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** Recursive listing, repo-relative POSIX paths; directories end in "/". */
  listFiles(dir: string, opts?: { maxEntries?: number }): Promise<{ entries: string[]; truncated: boolean }>;
  /** Run a shell command with the repo root as the working directory. */
  exec(command: string, opts: ExecOptions): Promise<ExecResult>;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export interface ToolContext {
  workspace: Workspace;
  signal?: AbortSignal;
}

/**
 * A tool is a plain function plus a schema. The Zod schema is the single source
 * of truth: it is converted to JSON Schema for the API *and* used to validate
 * whatever input the model sends back before `run` is called.
 */
export interface Tool<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  /** The CLI asks y/n before running these (until the sandbox lands in Phase 2). */
  requiresApproval?: boolean;
  run(input: z.infer<S>, ctx: ToolContext): Promise<string>;
}

/**
 * Define a tool with its input type inferred from the schema:
 *   defineTool({ schema: z.object({ path: z.string() }), run({ path }) { ... } })
 * gives `path: string` inside run. (A plain `const t: Tool = {...}` would not.)
 */
export function defineTool<S extends z.ZodType>(tool: Tool<S>): Tool {
  return tool as unknown as Tool;
}

/** Throw this from a tool for an expected failure the model should see and recover from. */
export class ToolError extends Error {
  override name = "ToolError";
}

// ---------------------------------------------------------------------------
// Agent events and results
// ---------------------------------------------------------------------------

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export type AgentStatus =
  | "completed" // model finished on its own
  | "max_steps" // hit the step limit
  | "cost_cap" // hit the spend limit
  | "refused" // model declined (stop_reason "refusal")
  | "aborted" // cancelled by the caller
  | "error"; // unrecoverable error

export interface AgentResult {
  status: AgentStatus;
  /** The model's last text reply (its final summary when status is "completed"). */
  summary: string;
  steps: number;
  usage: TokenUsage;
  costUsd: number;
  provider: string;
  model: string;
  /** Full conversation in the provider's own format, for logs and (later) evals. */
  messages: unknown[];
  error?: string;
}

/**
 * Everything the agent does is reported as an event. The CLI prints them; in
 * Phase 4 the worker stores them in `task_events` and streams them to the UI.
 */
export type AgentEvent =
  | { type: "turn_start"; step: number }
  | { type: "thinking_delta"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; output: string; isError: boolean }
  | { type: "usage"; step: number; model: string; usage: TokenUsage; costUsd: number; totalCostUsd: number }
  | { type: "retry"; reason: string }
  | { type: "done"; result: AgentResult };

export interface ApprovalRequest {
  tool: Tool;
  input: unknown;
}

export interface RunAgentOptions {
  task: string;
  workspace: Workspace;
  tools: Tool[];
  /** Which model to talk to. Defaults to createProviderFromEnv() (AGENT_PROVIDER, AGENT_MODEL). */
  provider?: ModelProvider;
  /** low | medium | high | xhigh | max. Defaults to "high". (Claude only, for now.) */
  effort?: Effort;
  /** Max model calls. Defaults to 50. */
  maxSteps?: number;
  /** Stop once the estimated spend reaches this many USD. */
  maxCostUsd?: number;
  /** Called before any tool with `requiresApproval`; return false to decline. */
  approveToolCall?: (req: ApprovalRequest) => Promise<boolean>;
  signal?: AbortSignal;
  /** Override the system prompt. */
  systemPrompt?: string;
}
