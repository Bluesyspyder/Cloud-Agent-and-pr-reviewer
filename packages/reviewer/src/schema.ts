import { z } from "zod";
import { defineTool } from "@cloud-agent/core";

export const FindingSchema = z.object({
  path: z.string().describe("file path exactly as it appears in the diff"),
  line: z.number().int().positive().describe("line number in the NEW version of the file, on a line that is part of the diff"),
  severity: z.enum(["blocking", "suggestion", "nit"]),
  confidence: z.enum(["high", "medium", "low"]).describe("how sure you are this is a real, correct finding -- be honest, low-confidence findings are dropped before posting"),
  comment: z.string().max(2000),
});
export type Finding = z.infer<typeof FindingSchema>;

export const ReviewVerdictSchema = z.object({
  summary: z.string().max(4000).describe("1-3 sentences: what this PR does and your overall assessment"),
  verdict: z.enum(["approve", "comment", "request_changes"]),
  findings: z.array(FindingSchema).max(20).default([]),
});
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

/**
 * The reviewer's "final answer" tool. runAgent's loop has no separate concept
 * of "structured output" -- it only knows about tool calls -- so the verdict
 * IS a tool call, exactly like every other tool here. The orchestration layer
 * (review.ts) watches the event stream for this one call and reads its input.
 */
export const submitReview = defineTool({
  name: "submit_review",
  description: "Submit your final review verdict. Call this exactly once, when (and only when) you are done investigating.",
  schema: ReviewVerdictSchema,
  async run(input) {
    return `Recorded: ${input.verdict}, ${input.findings.length} finding(s). You can stop now.`;
  },
});
