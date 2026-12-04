import type { Tool } from "@cloud-agent/core";
import { bash } from "./bash.ts";
import { editFile, listFiles, readFile, search, writeFile } from "./file-tools.ts";

export { LocalWorkspace } from "./local-workspace.ts";
export { truncateMiddle, shellQuote } from "./truncate.ts";
export { bash, editFile, listFiles, readFile, search, writeFile };

/** The Phase 1 coding-agent tool set. Order is fixed so the prompt cache stays valid. */
export const codingTools: Tool[] = [listFiles, readFile, search, editFile, writeFile, bash];

/** Read-only set, for the PR reviewer and sub-agents later. (bash stays: they need to run tests.) */
export const readOnlyTools: Tool[] = [listFiles, readFile, search, bash];
