// A terminal coding agent (Phases 1-2).
//
//   npm run agent -- --workspace <repo> "<task>"
//   npm run toy           (resets the toy repo and asks the agent to fix it)
//   npm run toy:sandbox   (same, but every command runs in a Docker sandbox)
//
// Options:
//   --workspace, -w <dir>     repo to work in (default: current directory)
//   --sandbox <local|docker>  where tools run (default: AGENT_SANDBOX or local).
//                             docker: the repo is COPIED into a container, the
//                             agent works there, and you get a .patch file back.
//                             Your files are never touched.
//   --yes                     local only: don't ask before shell commands (throwaway folders!)
//   --max-steps <n>         default 50, or AGENT_MAX_STEPS
//   --max-cost <usd>        default AGENT_MAX_COST_USD
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  createProviderFromEnv,
  loadProjectEnv,
  runAgent,
  type AgentEvent,
  type AgentResult,
  type ModelProvider,
  type RunAgentOptions,
} from "@cloud-agent/core";
import { DockerWorkspace } from "@cloud-agent/sandbox";
import { codingTools, LocalWorkspace } from "@cloud-agent/tools";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
loadProjectEnv(path.join(REPO_ROOT, ".env"));

// ---- tiny ANSI helpers -----------------------------------------------------
const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
};

// ---- args -----------------------------------------------------------------
interface Args {
  workspace: string;
  sandbox: "local" | "docker";
  yes: boolean;
  maxSteps?: number;
  maxCost?: number;
  task: string;
}

function parseArgs(argv: string[]): Args {
  const sandbox = process.env.AGENT_SANDBOX === "docker" ? "docker" : "local";
  const args: Args = { workspace: process.cwd(), sandbox, yes: false, task: "" };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--workspace" || a === "-w") args.workspace = argv[++i] ?? args.workspace;
    else if (a === "--yes" || a === "-y") args.yes = true;
    else if (a === "--sandbox") {
      const v = argv[++i];
      if (v !== "local" && v !== "docker") throw new Error(`--sandbox must be "local" or "docker", got "${v}"`);
      args.sandbox = v;
    }
    else if (a === "--max-steps") args.maxSteps = Number(argv[++i]);
    else if (a === "--max-cost") args.maxCost = Number(argv[++i]);
    else rest.push(a);
  }
  args.task = rest.join(" ").trim();
  return args;
}

function numberFromEnv(name: string): number | undefined {
  const v = process.env[name];
  return v ? Number(v) : undefined;
}

// ---- printing -------------------------------------------------------------
let provider: ModelProvider; // set in main()
type Mode = "none" | "thinking" | "text";
let mode: Mode = "none";

function switchMode(next: Mode) {
  if (mode === next) return;
  if (mode !== "none") process.stdout.write("\n");
  if (next === "thinking") process.stdout.write(c.dim("thinking: "));
  mode = next;
}

function summarizeInput(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  switch (name) {
    case "bash":
      return String(i.command);
    case "read_file":
      return `${i.path}${i.start_line ? `:${i.start_line}-${i.end_line ?? ""}` : ""}`;
    case "search":
      return `/${i.pattern}/ in ${i.path ?? "."}${i.glob ? ` (${i.glob})` : ""}`;
    case "edit_file":
    case "write_file":
    case "list_files":
      return String(i.path ?? ".");
    default:
      return JSON.stringify(input).slice(0, 120);
  }
}

function preview(output: string, lines = 6): string {
  const all = output.split("\n");
  const head = all.slice(0, lines).map((l) => (l.length > 160 ? l.slice(0, 160) + "…" : l));
  return head.join("\n") + (all.length > lines ? `\n… (${all.length - lines} more lines)` : "");
}

function printEvent(e: AgentEvent) {
  switch (e.type) {
    case "turn_start":
      switchMode("none");
      console.log(c.dim(`\n── step ${e.step} ──`));
      break;
    case "thinking_delta":
      switchMode("thinking");
      process.stdout.write(c.dim(e.text));
      break;
    case "text_delta":
      switchMode("text");
      process.stdout.write(e.text);
      break;
    case "tool_call":
      switchMode("none");
      console.log(`${c.cyan("▶ " + e.name)} ${summarizeInput(e.name, e.input)}`);
      break;
    case "tool_result":
      console.log((e.isError ? c.red : c.dim)(preview(e.output).replace(/^/gm, "  ")));
      break;
    case "usage": {
      const u = e.usage;
      switchMode("none");
      console.log(
        c.dim(
          `  [${u.inputTokens} in, ${u.cacheReadTokens} cached, ${u.cacheWriteTokens} cache-write, ${u.outputTokens} out` +
            ` · $${e.costUsd.toFixed(4)} · total $${e.totalCostUsd.toFixed(4)}${e.model !== provider.model ? ` · served by ${e.model}` : ""}]`,
        ),
      );
      break;
    }
    case "retry":
      switchMode("none");
      console.log(c.yellow(`  retrying turn: ${e.reason}`));
      break;
    case "done":
      break;
  }
}

// ---- run log --------------------------------------------------------------
const RUNS_DIR = path.join(REPO_ROOT, "runs");

async function writeRunLog(
  file: string,
  args: Args,
  provider: ModelProvider,
  startedAt: Date,
  events: AgentEvent[],
  result: AgentResult,
  patchFile?: string,
) {
  await fs.mkdir(RUNS_DIR, { recursive: true });
  const log = {
    task: args.task,
    workspace: path.resolve(args.workspace),
    sandbox: args.sandbox,
    patchFile,
    provider: provider.name,
    model: provider.model,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    status: result.status,
    error: result.error,
    steps: result.steps,
    usage: result.usage,
    costUsd: result.costUsd,
    summary: result.summary,
    // Deltas are noise in a log; keep the structural events.
    events: events.filter((e) => e.type !== "text_delta" && e.type !== "thinking_delta" && e.type !== "done"),
    messages: result.messages,
  };
  await fs.writeFile(file, JSON.stringify(log, null, 2));
}

// ---- main -----------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  let rl: Interface | undefined;
  const prompt = async (q: string) => (rl ??= createInterface({ input: process.stdin, output: process.stdout })).question(q);

  if (!args.task) args.task = (await prompt("Task: ")).trim();
  if (!args.task) {
    console.error("No task given.");
    process.exit(1);
  }
  if (!existsSync(args.workspace)) {
    console.error(`Workspace not found: ${args.workspace}`);
    process.exit(1);
  }

  provider = createProviderFromEnv();
  const startedAt = new Date();
  const stamp = startedAt.toISOString().replace(/[:.]/g, "-");

  let sandbox: DockerWorkspace | undefined;
  let workspace: LocalWorkspace | DockerWorkspace;
  if (args.sandbox === "docker") {
    console.log(c.dim("Starting Docker sandbox and copying the repo in…"));
    sandbox = await DockerWorkspace.create();
    workspace = sandbox;
  } else {
    workspace = new LocalWorkspace(args.workspace);
  }

  const controller = new AbortController();
  let interrupts = 0;
  process.on("SIGINT", () => {
    if (++interrupts > 1) {
      // Quitting hard: still don't leave a container running.
      if (sandbox) execFileSync("docker", ["rm", "--force", sandbox.containerId], { stdio: "ignore" });
      process.exit(130);
    }
    console.log(c.yellow("\nStopping after the current step… (Ctrl+C again to quit now)"));
    controller.abort();
  });

  // Everything after the sandbox exists runs in try/finally so the container
  // is destroyed even if the run crashes.
  try {
    if (sandbox) await sandbox.copyIn(args.workspace);
    await runAndReport(args, workspace, sandbox, controller, prompt, startedAt, stamp);
  } finally {
    rl?.close();
    await sandbox?.destroy();
  }
}

async function runAndReport(
  args: Args,
  workspace: LocalWorkspace | DockerWorkspace,
  sandbox: DockerWorkspace | undefined,
  controller: AbortController,
  prompt: (q: string) => Promise<string>,
  startedAt: Date,
  stamp: string,
) {
  // In the sandbox the container is the safety boundary, so no y/N prompts.
  const askFirst = !sandbox && !args.yes;

  const options: RunAgentOptions = {
    task: args.task,
    workspace,
    tools: codingTools,
    provider,
    effort: (process.env.AGENT_EFFORT as RunAgentOptions["effort"]) || "high",
    maxSteps: args.maxSteps ?? numberFromEnv("AGENT_MAX_STEPS") ?? 50,
    maxCostUsd: args.maxCost ?? numberFromEnv("AGENT_MAX_COST_USD"),
    signal: controller.signal,
    approveToolCall: !askFirst
      ? undefined
      : async ({ tool, input }) => {
          switchMode("none");
          const answer = await prompt(c.yellow(`  allow ${tool.name}: ${summarizeInput(tool.name, input)} ? [y/N] `));
          return answer.trim().toLowerCase() === "y";
        },
  };

  const where = sandbox ? `sandbox ${sandbox.containerId.slice(0, 12)} (copy of ${path.resolve(args.workspace)})` : workspace.root;
  console.log(c.bold(`Agent: ${provider.name} / ${provider.model} in ${where}`));
  console.log(c.dim(`Task: ${args.task}`));
  if (!sandbox && args.yes) console.log(c.yellow("--yes: shell commands will run on your machine without asking."));

  const events: AgentEvent[] = [];
  let result: AgentResult | undefined;
  for await (const event of runAgent(options)) {
    events.push(event);
    printEvent(event);
    if (event.type === "done") result = event.result;
  }
  if (!result) throw new Error("agent ended without a result");

  switchMode("none");
  const colour = result.status === "completed" ? c.green : c.red;
  console.log("\n" + colour(c.bold(`● ${result.status}`)) + (result.error ? ` — ${result.error}` : ""));
  const u = result.usage;
  console.log(
    c.dim(
      `${result.steps} steps · ${u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens} input tokens ` +
        `(${u.cacheReadTokens} from cache) · ${u.outputTokens} output · ~$${result.costUsd.toFixed(4)}`,
    ),
  );

  // Sandbox: the changes only exist in the container. Save them as a patch.
  let patchFile: string | undefined;
  if (sandbox) {
    const diff = await sandbox.diff();
    if (diff.trim()) {
      await fs.mkdir(RUNS_DIR, { recursive: true });
      patchFile = path.join(RUNS_DIR, `${stamp}.patch`);
      await fs.writeFile(patchFile, diff);
      const files = [...diff.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]);
      console.log(`changed in sandbox: ${files.join(", ")}`);
      console.log(c.dim(`patch: ${path.relative(process.cwd(), patchFile)}  (apply with: git -C <repo> apply <patch>)`));
    } else {
      console.log(c.dim("no file changes in the sandbox"));
    }
  }

  const logFile = path.join(RUNS_DIR, `${stamp}.json`);
  await writeRunLog(logFile, args, provider, startedAt, events, result, patchFile);
  console.log(c.dim(`log: ${path.relative(process.cwd(), logFile)}`));
  // Set the code and let Node exit by itself: calling process.exit() while
  // HTTP sockets are still closing can crash libuv on Windows.
  process.exitCode = result.status === "completed" ? 0 : 1;
}

main().catch((err) => {
  console.error(c.red(err instanceof Error ? (err.stack ?? err.message) : String(err)));
  process.exitCode = 1;
});
