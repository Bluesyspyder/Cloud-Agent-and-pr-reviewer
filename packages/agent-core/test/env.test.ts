import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadProjectEnv } from "../src/env.ts";

function envFile(contents: string): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "env-")), ".env");
  fs.writeFileSync(file, contents);
  return file;
}

describe("loadProjectEnv", () => {
  it("overrides inherited variables and drops inherited auth it doesn't set", () => {
    const env: NodeJS.ProcessEnv = {
      ANTHROPIC_API_KEY: "inherited-key",
      ANTHROPIC_BASE_URL: "https://some-proxy.example",
      ANTHROPIC_AUTH_TOKEN: "inherited-token",
      PATH: "/bin",
    };
    loadProjectEnv(envFile("ANTHROPIC_API_KEY=sk-ant-mine\nAGENT_EFFORT=medium\n"), env);
    expect(env).toEqual({ ANTHROPIC_API_KEY: "sk-ant-mine", AGENT_EFFORT: "medium", PATH: "/bin" });
  });

  it("leaves inherited auth alone when .env has no auth variables", () => {
    const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "inherited-key" };
    loadProjectEnv(envFile("AGENT_MAX_STEPS=10\n"), env);
    expect(env).toEqual({ ANTHROPIC_API_KEY: "inherited-key", AGENT_MAX_STEPS: "10" });
  });

  it("treats an empty value as unset", () => {
    const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "inherited-key" };
    loadProjectEnv(envFile("ANTHROPIC_API_KEY=\n"), env);
    expect(env.ANTHROPIC_API_KEY).toBe("");
  });

  it("does nothing when the file is missing", () => {
    const env: NodeJS.ProcessEnv = { A: "1" };
    expect(loadProjectEnv(path.join(os.tmpdir(), "definitely-missing.env"), env)).toEqual([]);
    expect(env).toEqual({ A: "1" });
  });
});
