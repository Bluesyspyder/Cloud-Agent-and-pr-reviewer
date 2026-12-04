import { spawn } from "node:child_process";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { ToolError, type ExecOptions, type ExecResult, type Workspace } from "@cloud-agent/core";

export const DEFAULT_SANDBOX_IMAGE = "cloud-agent-sandbox:latest";
const ROOT = "/workspace";
const IGNORED_DIRS = ["node_modules", ".git", "dist", "build", ".next", "coverage", ".turbo", ".venv", "__pycache__"];
const MAX_CAPTURE_CHARS = 1_000_000;

export interface DockerSandboxOptions {
  image?: string;
  /** CPU cores. Default 2. */
  cpus?: number;
  /** Memory cap in MB (swap included). Default 4096. */
  memoryMb?: number;
  /** Max processes, so a fork bomb can't take the host down. Default 512. */
  pidsLimit?: number;
  /** "none" = no network at all (default). "bridge" = normal Docker networking. */
  network?: "none" | "bridge";
}

interface DockerResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

/**
 * A Workspace inside a throwaway Docker container.
 *
 * The agent loop and tools don't change: they call the same readFile / exec /
 * ... methods as with LocalWorkspace, but everything happens in the container.
 *
 * Isolation (see create()):
 *  - runs as the unprivileged `node` user, all Linux capabilities dropped
 *    except CHOWN (used once, as root, to hand the copied repo to `node`)
 *  - no-new-privileges: setuid binaries can't escalate
 *  - CPU, memory and process-count limits; an init process reaps zombies
 *  - no network by default
 *  - none of your environment variables (API keys) are passed in
 *
 * Containers share the host's kernel; for untrusted code at scale you'd use
 * microVMs (Firecracker, e.g. via a hosted sandbox like E2B). Same interface.
 *
 * Implemented with the `docker` CLI, so every operation is a command you could
 * type yourself: `docker run`, `docker cp`, `docker exec`, `docker rm`.
 */
export class DockerWorkspace implements Workspace {
  readonly root = ROOT;
  readonly description: string;
  readonly containerId: string;
  #destroyed = false;
  /** Commit the agent started from; diff() compares against it. */
  #baseSha: string | undefined;

  private constructor(containerId: string, network: string) {
    this.containerId = containerId;
    this.description = network === "none" ? "isolated Docker container, no network access" : "isolated Docker container";
  }

  static async create(opts: DockerSandboxOptions = {}): Promise<DockerWorkspace> {
    const network = opts.network ?? "none";
    const memory = `${opts.memoryMb ?? 4096}m`;
    const name = `cloud-agent-${randomBytes(4).toString("hex")}`;
    const res = await docker([
      "run",
      "--detach",
      // A tiny init as PID 1 reaps finished processes. Without it, killed
      // commands linger as zombies and eat into --pids-limit.
      "--init",
      "--name", name,
      "--label", "cloud-agent=sandbox",
      "--cpus", String(opts.cpus ?? 2),
      "--memory", memory,
      "--memory-swap", memory, // same as --memory = no extra swap
      "--pids-limit", String(opts.pidsLimit ?? 512),
      "--network", network,
      "--cap-drop", "ALL",
      "--cap-add", "CHOWN",
      "--security-opt", "no-new-privileges",
      opts.image ?? DEFAULT_SANDBOX_IMAGE,
    ]);
    if (res.exitCode !== 0) {
      const hint = /No such image|Unable to find image|pull access denied/i.test(res.stderr)
        ? " Build the image first: npm run sandbox:build"
        : /daemon|pipe|connect/i.test(res.stderr)
          ? " Is Docker Desktop running?"
          : "";
      throw new Error(`Could not start sandbox: ${res.stderr.trim()}${hint}`);
    }
    return new DockerWorkspace(res.stdout.trim(), network);
  }

  /**
   * Copy a folder from your machine into /workspace and make sure it's a git
   * repo with a baseline commit, so `diff()` can show what the agent changed.
   * (Phase 3 replaces this with `git clone` inside the container.)
   */
  async copyIn(hostDir: string): Promise<void> {
    const cp = await docker(["cp", `${path.resolve(hostDir)}${path.sep}.`, `${this.containerId}:${ROOT}`]);
    if (cp.exitCode !== 0) throw new Error(`docker cp failed: ${cp.stderr.trim()}`);
    const chown = await docker(["exec", "--user", "root", this.containerId, "chown", "-R", "node:node", ROOT]);
    if (chown.exitCode !== 0) throw new Error(`chown failed: ${chown.stderr.trim()}`);

    const git = await this.exec(
      "git rev-parse --is-inside-work-tree >/dev/null 2>&1 || " +
        "(git init -q && git add -A && git commit -q --allow-empty -m 'baseline before agent run')",
      { timeoutMs: 60_000 },
    );
    if (git.exitCode !== 0) throw new Error(`git baseline failed: ${git.stderr.trim()}`);
    await this.markBaseline();
  }

  /**
   * Remember the current commit as "before the agent". Call after the repo is
   * in place (copyIn does it for you; call it yourself after a git clone).
   */
  async markBaseline(): Promise<string> {
    const res = await this.exec("git rev-parse HEAD", { timeoutMs: 30_000 });
    if (res.exitCode !== 0) throw new Error(`git rev-parse failed: ${res.stderr.trim()}`);
    this.#baseSha = res.stdout.trim();
    return this.#baseSha;
  }

  get baseSha(): string | undefined {
    return this.#baseSha;
  }

  /**
   * Everything the agent changed since the baseline, as a patch (new files
   * included). Compared against the baseline commit, not HEAD, so changes the
   * agent committed itself are still included.
   */
  async diff(): Promise<string> {
    const base = this.#baseSha ?? "HEAD";
    const res = await this.exec(`git add -A && git diff --cached --binary ${base}`, { timeoutMs: 60_000 });
    if (res.exitCode !== 0) throw new Error(`git diff failed: ${res.stderr.trim()}`);
    return res.stdout;
  }

  /**
   * Plug the container into / unplug it from Docker's default network.
   * Only works for sandboxes created with network "bridge". Used to give the
   * container network access just for `git clone` and `git push`, and none
   * while the agent is working.
   */
  async setNetwork(enabled: boolean): Promise<void> {
    const res = await docker(["network", enabled ? "connect" : "disconnect", "bridge", this.containerId]);
    if (res.exitCode !== 0) throw new Error(`docker network ${enabled ? "connect" : "disconnect"} failed: ${res.stderr.trim()}`);
  }

  async destroy(): Promise<void> {
    if (this.#destroyed) return;
    this.#destroyed = true;
    await docker(["rm", "--force", this.containerId]);
  }

  // ---- Workspace ----------------------------------------------------------

  /** Resolve a model-supplied path inside /workspace; refuse anything outside. */
  resolve(p: string): string {
    const target = path.posix.resolve(ROOT, p.replace(/\\/g, "/"));
    if (target !== ROOT && !target.startsWith(ROOT + "/")) {
      throw new ToolError(`Path "${p}" is outside the repository.`);
    }
    return target;
  }

  async readFile(p: string): Promise<string> {
    const res = await docker(["exec", this.containerId, "cat", "--", this.resolve(p)]);
    if (res.exitCode !== 0) throw fileError(res.stderr, p);
    return res.stdout;
  }

  async writeFile(p: string, content: string): Promise<void> {
    const abs = this.resolve(p);
    const res = await docker(
      ["exec", "--interactive", this.containerId, "sh", "-c", 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"', "sh", abs],
      { input: content },
    );
    if (res.exitCode !== 0) throw fileError(res.stderr, p);
  }

  async exists(p: string): Promise<boolean> {
    const res = await docker(["exec", this.containerId, "test", "-e", this.resolve(p)]);
    return res.exitCode === 0;
  }

  async listFiles(dir: string, opts: { maxEntries?: number } = {}) {
    const max = opts.maxEntries ?? 500;
    const rel = path.posix.relative(ROOT, this.resolve(dir)) || ".";
    const prune = IGNORED_DIRS.map((d) => `-name ${shq(d)}`).join(" -o ");
    const script =
      `cd ${ROOT} && find ${shq(rel)} -mindepth 1 \\( ${prune} \\) -prune -o ` +
      `\\( -type d -printf '%p/\\n' -o -printf '%p\\n' \\) | sed 's|^\\./||' | LC_ALL=C sort | head -n ${max + 1}`;
    const res = await docker(["exec", this.containerId, "bash", "-c", `set -o pipefail; ${script}`]);
    // head closing the pipe early makes `find` fail with SIGPIPE; ignore that.
    if (res.exitCode !== 0 && !res.stdout) throw fileError(res.stderr, dir);
    const entries = res.stdout.split("\n").filter(Boolean);
    const truncated = entries.length > max;
    return { entries: entries.slice(0, max), truncated };
  }

  async exec(command: string, opts: ExecOptions): Promise<ExecResult> {
    const seconds = Math.max(1, Math.ceil(opts.timeoutMs / 1000));
    const started = Date.now();
    // `timeout` runs INSIDE the container, so the command is really killed.
    // (Killing the local `docker exec` process would leave it running.)
    // Extra env vars are passed as `-e NAME` (no value): docker then reads the
    // value from its own environment, so secrets never appear in the command line.
    const envFlags = Object.keys(opts.env ?? {}).flatMap((k) => ["--env", k]);
    const res = await docker(
      ["exec", "--workdir", ROOT, ...envFlags, this.containerId, "timeout", "--signal=KILL", `${seconds}s`, "bash", "-c", command],
      { timeoutMs: opts.timeoutMs + 15_000, signal: opts.signal, env: opts.env },
    );
    const timedOut = res.exitCode === null || (res.exitCode === 137 && Date.now() - started >= seconds * 1000 - 250);
    return { stdout: res.stdout, stderr: res.stderr, exitCode: timedOut ? null : res.exitCode, timedOut };
  }
}

/** Run the docker CLI. Never throws for a non-zero exit; check exitCode. */
function docker(
  args: string[],
  opts: { input?: string; timeoutMs?: number; signal?: AbortSignal; env?: Record<string, string> } = {},
): Promise<DockerResult> {
  return new Promise((resolve) => {
    const child = spawn("docker", args, {
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const cap = (s: string) => (s.length > MAX_CAPTURE_CHARS ? s.slice(-MAX_CAPTURE_CHARS / 2) : s);
    child.stdout!.setEncoding("utf8").on("data", (d: string) => (stdout = cap(stdout + d)));
    child.stderr!.setEncoding("utf8").on("data", (d: string) => (stderr = cap(stderr + d)));
    if (opts.input !== undefined) child.stdin!.end(opts.input, "utf8");

    const kill = () => child.kill("SIGKILL");
    const timer = opts.timeoutMs ? setTimeout(kill, opts.timeoutMs) : undefined;
    opts.signal?.addEventListener("abort", kill, { once: true });
    let settled = false;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", kill);
      resolve({ stdout, stderr, exitCode });
    };
    child.on("error", (err) => {
      stderr += `\nFailed to run docker: ${err.message}`;
      finish(127);
    });
    child.on("close", (code) => finish(code));
  });
}

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function fileError(stderr: string, p: string): Error {
  if (/No such file or directory/i.test(stderr)) return new ToolError(`No such file or directory: ${p}`);
  if (/Is a directory/i.test(stderr)) return new ToolError(`${p} is a directory. Use list_files.`);
  if (/Not a directory/i.test(stderr)) return new ToolError(`${p} is not a directory.`);
  return new Error(stderr.trim() || `docker failed for ${p}`);
}
