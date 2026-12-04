// Real Docker tests. Skipped automatically when Docker isn't running or the
// image hasn't been built (npm run sandbox:build).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Tool, ToolContext } from "@cloud-agent/core";
import { bash, editFile, listFiles, readFile, search, writeFile } from "@cloud-agent/tools";
import { DEFAULT_SANDBOX_IMAGE, DockerWorkspace } from "../src/index.ts";

function dockerReady(): boolean {
  try {
    execFileSync("docker", ["image", "inspect", DEFAULT_SANDBOX_IMAGE], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!dockerReady())("DockerWorkspace", { timeout: 60_000 }, () => {
  let hostDir: string;
  let ws: DockerWorkspace;
  let ctx: ToolContext;
  const run = (tool: Tool, input: unknown) => tool.run(tool.schema.parse(input), ctx);

  beforeAll(async () => {
    hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-host-"));
    fs.mkdirSync(path.join(hostDir, "src"));
    fs.writeFileSync(path.join(hostDir, "src", "a.ts"), "export const x = 1;\n");
    ws = await DockerWorkspace.create();
    await ws.copyIn(hostDir);
    ctx = { workspace: ws };
  }, 120_000);

  afterAll(async () => {
    await ws?.destroy();
    fs.rmSync(hostDir, { recursive: true, force: true });
  });

  it("works with the normal tools, and the host folder is never touched", async () => {
    expect(await run(listFiles, {})).toBe("src/\nsrc/a.ts");
    expect(await run(readFile, { path: "src/a.ts" })).toBe("1\texport const x = 1;\n2\t");
    await run(editFile, { path: "src/a.ts", old_text: "x = 1", new_text: "x = 2" });
    await run(writeFile, { path: "new/dir/b.ts", content: "export const y = 'it''s';\n" });
    expect(await run(search, { pattern: "x = 2" })).toContain("src/a.ts:1:export const x = 2;");

    // The host copy is unchanged; only the container's copy was edited.
    expect(fs.readFileSync(path.join(hostDir, "src", "a.ts"), "utf8")).toBe("export const x = 1;\n");
    expect(fs.existsSync(path.join(hostDir, "new"))).toBe(false);
  });

  it("reports what changed as a git diff", async () => {
    const diff = await ws.diff();
    expect(diff).toContain("-export const x = 1;");
    expect(diff).toContain("+export const x = 2;");
    expect(diff).toContain("new/dir/b.ts");
  });

  it("runs as a non-root user with no network and no host secrets", async () => {
    process.env.ANTHROPIC_API_KEY ??= "sk-should-not-leak";
    const out = await run(bash, {
      command:
        'id -un; echo "key=[${ANTHROPIC_API_KEY:-}${GEMINI_API_KEY:-}]"; ' +
        "node -e \"fetch('https://example.com').then(()=>console.log('NET OK'),()=>console.log('NET BLOCKED'))\"",
    });
    expect(out).toContain("node\n");
    expect(out).toContain("key=[]");
    expect(out).toContain("NET BLOCKED");
  });

  it("applies CPU, memory and process limits", async () => {
    const out = await run(bash, { command: "cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/cpu.max /sys/fs/cgroup/pids.max" });
    expect(out).toContain(String(4096 * 1024 * 1024)); // 4 GB
    expect(out).toContain("200000 100000"); // 2 CPUs
    expect(out).toContain("512");
  });

  it("kills commands that run past their timeout, inside the container", async () => {
    const out = await run(bash, { command: "sleep 30 & sleep 31", timeout_seconds: 2 });
    expect(out).toContain("Timed out after 2s");
    // Background and foreground processes are both gone (not even zombies).
    const ps = await run(bash, { command: "ps -eo args | grep -E '^sleep 3[01]' || echo none" });
    expect(ps).toContain("none");
  });

  it("refuses paths outside /workspace", async () => {
    await expect(run(readFile, { path: "../etc/passwd" })).rejects.toThrow(/outside the repository/);
    await expect(run(readFile, { path: "/etc/passwd" })).rejects.toThrow(/outside the repository/);
  });

  it("is gone after destroy()", async () => {
    const tmp = await DockerWorkspace.create();
    await tmp.destroy();
    const out = execFileSync("docker", ["ps", "-a", "-q", "--filter", `id=${tmp.containerId}`]).toString().trim();
    expect(out).toBe("");
  });
});

describe.skipIf(!dockerReady())("DockerWorkspace networking and git", { timeout: 120_000 }, () => {
  it("can be unplugged from the network while the agent works and plugged back in to push", async () => {
    const ws = await DockerWorkspace.create({ network: "bridge" });
    try {
      const probe = "git ls-remote https://github.com/octocat/Hello-World HEAD >/dev/null 2>&1 && echo ONLINE || echo OFFLINE";
      expect((await ws.exec(probe, { timeoutMs: 30_000 })).stdout).toContain("ONLINE");
      await ws.setNetwork(false);
      expect((await ws.exec(probe, { timeoutMs: 30_000 })).stdout).toContain("OFFLINE");
      await ws.setNetwork(true);
      expect((await ws.exec(probe, { timeoutMs: 30_000 })).stdout).toContain("ONLINE");
    } finally {
      await ws.destroy();
    }
  });

  it("passes per-command env vars (for tokens) without putting them in the command", async () => {
    const ws = await DockerWorkspace.create();
    try {
      const res = await ws.exec('echo "token=$GIT_TOKEN"', { timeoutMs: 10_000, env: { GIT_TOKEN: "t0ken" } });
      expect(res.stdout.trim()).toBe("token=t0ken");
      // ...and it is not left behind for later commands.
      expect((await ws.exec('echo "token=${GIT_TOKEN:-}"', { timeoutMs: 10_000 })).stdout.trim()).toBe("token=");
    } finally {
      await ws.destroy();
    }
  });

  it("diffs against the baseline, so changes the agent committed itself still count", async () => {
    const host = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-git-"));
    fs.writeFileSync(path.join(host, "a.txt"), "one\n");
    const ws = await DockerWorkspace.create();
    try {
      await ws.copyIn(host);
      await ws.exec("echo two >> a.txt && git commit -qam 'agent commit' && echo new > b.txt", { timeoutMs: 10_000 });
      const diff = await ws.diff();
      expect(diff).toContain("+two");
      expect(diff).toContain("b.txt");
    } finally {
      await ws.destroy();
      fs.rmSync(host, { recursive: true, force: true });
    }
  });
});
