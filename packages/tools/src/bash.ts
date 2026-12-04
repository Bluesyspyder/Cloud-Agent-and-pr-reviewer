import { z } from "zod";
import { defineTool } from "@cloud-agent/core";
import { truncateMiddle } from "./truncate.ts";

const DEFAULT_TIMEOUT_S = 120;
const MAX_TIMEOUT_S = 600;

export const bash = defineTool({
  name: "bash",
  description:
    "Run a bash command from the repository root and return its exit code, stdout and stderr. " +
    "Use it to run tests, builds, linters, git and similar commands. " +
    `Commands time out after ${DEFAULT_TIMEOUT_S} seconds unless timeout_seconds is set (max ${MAX_TIMEOUT_S}). ` +
    "There is no stdin, so interactive commands will fail; never start servers or watchers. " +
    "Long output is shortened, keeping the beginning and the end.",
  requiresApproval: true,
  schema: z.object({
    command: z.string().min(1).describe("The command to run."),
    timeout_seconds: z.number().int().min(1).max(MAX_TIMEOUT_S).optional(),
  }),
  async run({ command, timeout_seconds }, { workspace, signal }) {
    const timeoutS = timeout_seconds ?? DEFAULT_TIMEOUT_S;
    const res = await workspace.exec(command, { timeoutMs: timeoutS * 1000, signal });

    const parts = [res.timedOut ? `Timed out after ${timeoutS}s and was killed.` : `exit code: ${res.exitCode}`];
    if (res.stdout.trim()) parts.push(`--- stdout ---\n${res.stdout.trimEnd()}`);
    if (res.stderr.trim()) parts.push(`--- stderr ---\n${res.stderr.trimEnd()}`);
    return truncateMiddle(parts.join("\n"));
  },
});
