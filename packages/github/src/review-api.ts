import type { InstallationOctokit } from "./app.ts";

export interface ReviewComment {
  path: string;
  /** Line number in the NEW version of the file (the diff's RIGHT side). */
  line: number;
  body: string;
}

export interface ReviewPayload {
  commitId: string;
  event: "APPROVE" | "COMMENT" | "REQUEST_CHANGES";
  body: string;
  comments: ReviewComment[];
}

/**
 * Pull Request Reviews API: one review = a verdict (APPROVE / COMMENT /
 * REQUEST_CHANGES) + a summary + inline comments tied to diff lines, all in
 * a single call -- unlike plain issue comments, this is what shows up as an
 * actual review on the PR, with a verdict badge.
 */
export async function postPrReview(
  octokit: InstallationOctokit,
  repoRef: { owner: string; repo: string },
  prNumber: number,
  payload: ReviewPayload,
): Promise<string> {
  const { data } = await octokit.request("POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews", {
    ...repoRef,
    pull_number: prNumber,
    commit_id: payload.commitId,
    event: payload.event,
    body: payload.body,
    comments: payload.comments.map((c) => ({ path: c.path, line: c.line, side: "RIGHT" as const, body: c.body })),
  });
  return data.html_url;
}
