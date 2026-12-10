import { describe, expect, it } from "vitest";
import { validCommentLines } from "../src/diff.ts";

describe("validCommentLines", () => {
  it("returns nothing for an undefined patch (binary file / too large)", () => {
    expect(validCommentLines(undefined)).toEqual(new Set());
  });

  it("accepts added and context lines, not removed lines", () => {
    const patch = [
      "@@ -10,4 +10,5 @@ function foo() {",
      " context before",
      "-removed line",
      "+added line one",
      "+added line two",
      " context after",
    ].join("\n");
    // new-file numbering starts at 10: context(10) added(11) added(12) context(13)
    expect(validCommentLines(patch)).toEqual(new Set([10, 11, 12, 13]));
  });

  it("handles multiple hunks in one patch", () => {
    const patch = [
      "@@ -1,2 +1,2 @@",
      "-old",
      "+new",
      " kept",
      "@@ -20,2 +20,3 @@",
      " before",
      "+inserted",
      " after",
    ].join("\n");
    expect(validCommentLines(patch)).toEqual(new Set([1, 2, 20, 21, 22]));
  });

  it("ignores the +++/--- file headers and a trailing 'no newline' marker", () => {
    const patch = ["--- a/x.ts", "+++ b/x.ts", "@@ -1,1 +1,1 @@", "-old", "+new", "\\ No newline at end of file"].join("\n");
    expect(validCommentLines(patch)).toEqual(new Set([1]));
  });
});
