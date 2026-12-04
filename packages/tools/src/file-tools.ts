import { z } from "zod";
import { ToolError, defineTool } from "@cloud-agent/core";
import { shellQuote, truncateMiddle } from "./truncate.ts";

const MAX_READ_LINES = 2_000;

export const listFiles = defineTool({
  name: "list_files",
  description:
    "List files and folders under a directory, recursively. Directories end with '/'. " +
    "node_modules, .git and build output folders are skipped. Use this first to see how a repository is laid out.",
  schema: z.object({
    path: z.string().default(".").describe("Directory relative to the repository root. Defaults to the root."),
  }),
  async run({ path }, { workspace }) {
    const { entries, truncated } = await workspace.listFiles(path, { maxEntries: 500 });
    if (entries.length === 0) return "(empty directory)";
    return entries.join("\n") + (truncated ? "\n[... listing truncated at 500 entries; list a subdirectory ...]" : "");
  },
});

export const readFile = defineTool({
  name: "read_file",
  description:
    "Read a text file. Each line is prefixed with its line number and a tab; the prefix is not part of the file. " +
    `Returns at most ${MAX_READ_LINES} lines per call; use start_line and end_line (1-based, inclusive) to page through long files.`,
  schema: z.object({
    path: z.string().describe("File path relative to the repository root."),
    start_line: z.number().int().min(1).optional(),
    end_line: z.number().int().min(1).optional(),
  }),
  async run({ path, start_line, end_line }, { workspace }) {
    const text = await workspace.readFile(path);
    const lines = text.split(/\r?\n/);
    const start = start_line ?? 1;
    const end = Math.min(end_line ?? start + MAX_READ_LINES - 1, start + MAX_READ_LINES - 1, lines.length);
    if (start > lines.length) throw new ToolError(`${path} has only ${lines.length} lines.`);

    const width = String(end).length;
    const body = lines
      .slice(start - 1, end)
      .map((l, i) => `${String(start + i).padStart(width)}\t${l}`)
      .join("\n");
    const more = end < lines.length ? `\n[... showing lines ${start}-${end} of ${lines.length} ...]` : "";
    return truncateMiddle(body, 60_000, 50_000) + more;
  },
});

export const search = defineTool({
  name: "search",
  description:
    "Search file contents with a regular expression (ripgrep syntax). Returns matching lines as path:line:text. " +
    "Case-insensitive unless the pattern contains an uppercase letter. Respects .gitignore.",
  schema: z.object({
    pattern: z.string().min(1).describe("Regular expression to search for."),
    path: z.string().default(".").describe("File or directory to search in, relative to the repository root."),
    glob: z.string().optional().describe("Only search files matching this glob, e.g. '*.ts'."),
  }),
  async run({ pattern, path, glob }, { workspace, signal }) {
    const rg =
      `rg --line-number --no-heading --color=never --smart-case --max-columns=300 ` +
      (glob ? `--glob ${shellQuote(glob)} ` : "") +
      `-e ${shellQuote(pattern)} -- ${shellQuote(path)}`;
    let res = await workspace.exec(rg, { timeoutMs: 30_000, signal });

    if (res.exitCode === 127) {
      // ripgrep not installed: fall back to grep.
      const grep =
        `grep -rnIE --exclude-dir=node_modules --exclude-dir=.git ` +
        (glob ? `--include=${shellQuote(glob)} ` : "") +
        `-e ${shellQuote(pattern)} -- ${shellQuote(path)}`;
      res = await workspace.exec(grep, { timeoutMs: 30_000, signal });
    }
    if (res.exitCode === 1) return "No matches.";
    if (res.exitCode !== 0) throw new ToolError(res.stderr.trim() || `search failed (exit ${res.exitCode})`);
    return truncateMiddle(res.stdout.trim(), 10_000, 8_000);
  },
});

export const editFile = defineTool({
  name: "edit_file",
  description:
    "Replace one exact piece of text in an existing file. old_text must appear in the file exactly once, " +
    "character for character including indentation. Include enough surrounding lines to make it unique. " +
    "Do not include the line-number prefixes from read_file.",
  schema: z.object({
    path: z.string().describe("File path relative to the repository root."),
    old_text: z.string().min(1).describe("The exact text to replace."),
    new_text: z.string().describe("The replacement text. Use an empty string to delete old_text."),
  }),
  async run({ path, old_text, new_text }, { workspace }) {
    const original = await workspace.readFile(path);
    let oldText = old_text;
    let newText = new_text;

    let count = countOccurrences(original, oldText);
    // Files with Windows line endings: the model writes \n, the file has \r\n.
    if (count === 0 && original.includes("\r\n") && !oldText.includes("\r\n")) {
      oldText = oldText.replace(/\n/g, "\r\n");
      newText = newText.replace(/\n/g, "\r\n");
      count = countOccurrences(original, oldText);
    }
    if (count === 0) {
      throw new ToolError(`old_text was not found in ${path}. Re-read the file and copy the text exactly.`);
    }
    if (count > 1) {
      throw new ToolError(`old_text appears ${count} times in ${path}. Include more surrounding lines so it matches once.`);
    }

    // Slice instead of String.replace: replace() treats "$&", "$1" etc. in the
    // replacement specially, which would corrupt code that contains them.
    const at = original.indexOf(oldText);
    const updated = original.slice(0, at) + newText + original.slice(at + oldText.length);
    await workspace.writeFile(path, updated);

    const line = original.slice(0, at).split("\n").length;
    return `Edited ${path} at line ${line}.`;
  },
});

export const writeFile = defineTool({
  name: "write_file",
  description:
    "Create a new file with the given content (parent folders are created). " +
    "Fails if the file exists unless overwrite is true; prefer edit_file for changing existing files.",
  schema: z.object({
    path: z.string().describe("File path relative to the repository root."),
    content: z.string().describe("The full file content."),
    overwrite: z.boolean().default(false),
  }),
  async run({ path, content, overwrite }, { workspace }) {
    if (!overwrite && (await workspace.exists(path))) {
      throw new ToolError(`${path} already exists. Use edit_file, or set overwrite to true to replace it.`);
    }
    await workspace.writeFile(path, content);
    return `Wrote ${path} (${content.split("\n").length} lines).`;
  },
});

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) count++;
  return count;
}
