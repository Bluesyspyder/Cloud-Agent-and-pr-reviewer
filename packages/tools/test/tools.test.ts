import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Tool, ToolContext } from "@cloud-agent/core";
import { bash, editFile, listFiles, LocalWorkspace, readFile, search, truncateMiddle, writeFile } from "../src/index.ts";

let dir: string;
let ctx: ToolContext;

/** Run a tool the way the agent loop does: parse input through its schema first. */
const run = (tool: Tool, input: unknown) => tool.run(tool.schema.parse(input), ctx);

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-tools-"));
  ctx = { workspace: new LocalWorkspace(dir) };
  await fs.mkdir(path.join(dir, "src"));
  await fs.writeFile(path.join(dir, "src", "a.ts"), "const x = 1;\nconst y = 2;\nconst x2 = 1;\n");
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

describe("LocalWorkspace", () => {
  it("refuses paths outside the root", async () => {
    await expect(run(readFile, { path: "../secret.txt" })).rejects.toThrow(/outside the repository/);
    await expect(run(writeFile, { path: path.resolve(dir, "..", "x.txt"), content: "" })).rejects.toThrow(/outside/);
  });

  it("lists recursively and skips node_modules", async () => {
    await fs.mkdir(path.join(dir, "node_modules", "pkg"), { recursive: true });
    await fs.writeFile(path.join(dir, "node_modules", "pkg", "i.js"), "");
    const out = await run(listFiles, {});
    expect(out.split("\n")).toEqual(["src/", "src/a.ts"]);
  });
});

describe("read_file", () => {
  it("numbers lines and supports ranges", async () => {
    expect(await run(readFile, { path: "src/a.ts", start_line: 2, end_line: 2 })).toBe("2\tconst y = 2;\n[... showing lines 2-2 of 4 ...]");
  });

  it("reports missing files as a tool error", async () => {
    await expect(run(readFile, { path: "nope.ts" })).rejects.toThrow(/No such file/);
  });
});

describe("edit_file", () => {
  it("replaces text that appears exactly once", async () => {
    await run(editFile, { path: "src/a.ts", old_text: "const y = 2;", new_text: "const y = 3;" });
    expect(await fs.readFile(path.join(dir, "src", "a.ts"), "utf8")).toContain("const y = 3;");
  });

  it("fails when the text is missing or ambiguous", async () => {
    await expect(run(editFile, { path: "src/a.ts", old_text: "nope", new_text: "" })).rejects.toThrow(/not found/);
    await expect(run(editFile, { path: "src/a.ts", old_text: "= 1;", new_text: "= 9;" })).rejects.toThrow(/appears 2 times/);
  });

  it("does not interpret $ patterns in the replacement", async () => {
    await run(editFile, { path: "src/a.ts", old_text: "const y = 2;", new_text: "const y = '$&$1';" });
    expect(await fs.readFile(path.join(dir, "src", "a.ts"), "utf8")).toContain("const y = '$&$1';");
  });

  it("matches files with CRLF line endings", async () => {
    await fs.writeFile(path.join(dir, "crlf.txt"), "one\r\ntwo\r\nthree\r\n");
    await run(editFile, { path: "crlf.txt", old_text: "one\ntwo", new_text: "1\n2" });
    expect(await fs.readFile(path.join(dir, "crlf.txt"), "utf8")).toBe("1\r\n2\r\nthree\r\n");
  });
});

describe("write_file", () => {
  it("creates new files with parent folders but won't overwrite by default", async () => {
    await run(writeFile, { path: "deep/new/file.txt", content: "hi" });
    expect(await fs.readFile(path.join(dir, "deep", "new", "file.txt"), "utf8")).toBe("hi");
    await expect(run(writeFile, { path: "deep/new/file.txt", content: "again" })).rejects.toThrow(/already exists/);
    await run(writeFile, { path: "deep/new/file.txt", content: "again", overwrite: true });
  });
});

describe("bash + search", () => {
  it("runs commands in the workspace and reports the exit code", async () => {
    const out = await run(bash, { command: "echo hello && exit 3" });
    expect(out).toContain("exit code: 3");
    expect(out).toContain("hello");
  });

  it("does not leak API keys into commands", async () => {
    process.env.ANTHROPIC_API_KEY ??= "sk-test-not-real";
    process.env.GEMINI_API_KEY ??= "gemini-test-not-real";
    const out = await run(bash, { command: 'echo "a=[${ANTHROPIC_API_KEY:-}] g=[${GEMINI_API_KEY:-}]"' });
    expect(out).toContain("a=[] g=[]");
  });

  it("kills commands that time out", async () => {
    const out = await run(bash, { command: "sleep 30", timeout_seconds: 1 });
    expect(out).toContain("Timed out after 1s");
  });

  it("searches file contents", async () => {
    expect(await run(search, { pattern: "const y" })).toMatch(/a\.ts:2:const y = 2;/);
    expect(await run(search, { pattern: "zzz_not_there" })).toBe("No matches.");
  });
});

describe("truncateMiddle", () => {
  it("keeps head and tail and says how much was cut", () => {
    const out = truncateMiddle("a".repeat(100) + "b".repeat(100), 50, 10);
    expect(out.startsWith("a".repeat(10))).toBe(true);
    expect(out.endsWith("b".repeat(40))).toBe(true);
    expect(out).toContain("[... 150 characters removed ...]");
  });
});
