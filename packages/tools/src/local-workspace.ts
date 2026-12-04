import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { ToolError, type ExecOptions, type ExecResult, type Workspace } from "@cloud-agent/core";

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", ".turbo", ".venv", "__pycache__"]);
/** Keep at most this much of each output stream in memory. */
const MAX_CAPTURE_CHARS = 1_000_000;
/** Environment variables never passed to agent-run commands. */
const SECRET_ENV = /^(ANTHROPIC_|AGENT_|GEMINI_|GOOGLE_|OPENAI_|GITHUB_TOKEN$|GH_TOKEN$|API_KEY$)/;

/**
 * A Workspace backed by a folder on your own machine.
 *
 * File tools are confined to the folder. Shell commands are NOT confined —
 * `bash` can touch anything your user account can. That's why the CLI asks
 * before each command, and why Phase 2 replaces this with a sandbox.
 */
export class LocalWorkspace implements Workspace {
  readonly root: string;
  readonly description = "local folder on the developer's machine";
  #shell: string | undefined;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  /** Resolve a model-supplied path and refuse anything outside the root. */
  resolve(p: string): string {
    const target = path.resolve(this.root, p);
    const rel = path.relative(this.root, target);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
      throw new ToolError(`Path "${p}" is outside the repository.`);
    }
    // Lexical check only. A symlink inside the repo pointing outside it would
    // pass; resolve with fs.realpath if you need to defend against that.
    return target;
  }

  async readFile(p: string): Promise<string> {
    const abs = this.resolve(p);
    try {
      return await fs.readFile(abs, "utf8");
    } catch (err) {
      throw fsError(err, p);
    }
  }

  async writeFile(p: string, content: string): Promise<void> {
    const abs = this.resolve(p);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
  }

  async exists(p: string): Promise<boolean> {
    return existsSync(this.resolve(p));
  }

  async listFiles(dir: string, opts: { maxEntries?: number } = {}) {
    const max = opts.maxEntries ?? 500;
    const start = this.resolve(dir);
    const entries: string[] = [];
    let truncated = false;

    const walk = async (absDir: string): Promise<void> => {
      let items;
      try {
        items = await fs.readdir(absDir, { withFileTypes: true });
      } catch (err) {
        throw fsError(err, path.relative(this.root, absDir) || ".");
      }
      items.sort((a, b) => a.name.localeCompare(b.name));
      for (const item of items) {
        if (entries.length >= max) {
          truncated = true;
          return;
        }
        const abs = path.join(absDir, item.name);
        const rel = path.relative(this.root, abs).split(path.sep).join("/");
        if (item.isDirectory()) {
          if (IGNORED_DIRS.has(item.name)) continue;
          entries.push(rel + "/");
          await walk(abs);
        } else {
          entries.push(rel);
        }
      }
    };

    await walk(start);
    return { entries, truncated };
  }

  exec(command: string, opts: ExecOptions): Promise<ExecResult> {
    const shell = (this.#shell ??= findBash());
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET_ENV.test(k))),
      ...opts.env,
    };

    return new Promise((resolve) => {
      const child = spawn(shell, ["-c", command], {
        cwd: this.root,
        env,
        // No stdin: anything that waits for input gets EOF instead of hanging.
        stdio: ["ignore", "pipe", "pipe"],
        // On POSIX, own process group so we can kill the whole tree.
        detached: process.platform !== "win32",
        windowsHide: true,
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const cap = (s: string) => (s.length > MAX_CAPTURE_CHARS ? s.slice(-MAX_CAPTURE_CHARS / 2) : s);
      child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout = cap(stdout + d)));
      child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr = cap(stderr + d)));

      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid);
      }, opts.timeoutMs);
      const onAbort = () => killTree(child.pid);
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      const finish = (exitCode: number | null) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        resolve({ stdout, stderr, exitCode: timedOut ? null : exitCode, timedOut });
      };
      child.on("error", (err) => {
        stderr += `\nFailed to start shell: ${err.message}`;
        finish(127);
      });
      child.on("close", (code) => finish(code));
    });
  }
}

function findBash(): string {
  if (process.env.AGENT_SHELL) return process.env.AGENT_SHELL;
  if (process.platform !== "win32") return "/bin/bash";
  // On Windows use Git Bash. Avoid plain "bash" on PATH: that can be WSL's
  // bash.exe, which runs in a different filesystem.
  const candidates = [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    path.join(process.env.LOCALAPPDATA ?? "", "Programs", "Git", "bin", "bash.exe"),
  ];
  const found = candidates.find((c) => existsSync(c));
  if (!found) throw new Error("Git Bash not found. Install Git for Windows or set AGENT_SHELL to bash.exe.");
  return found;
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    // already exited
  }
}

function fsError(err: unknown, p: string): Error {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return new ToolError(`No such file or directory: ${p}`);
  if (code === "EISDIR") return new ToolError(`${p} is a directory. Use list_files.`);
  if (code === "ENOTDIR") return new ToolError(`${p} is not a directory.`);
  return err instanceof Error ? err : new Error(String(err));
}
