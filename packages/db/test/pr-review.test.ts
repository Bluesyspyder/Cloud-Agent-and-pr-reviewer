// Needs a real Postgres (`npm run db:up`); skipped otherwise, same as db.test.ts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, createPrReview, finishPrReview, getPool, getPrReview, markPrReviewRunning, migrate } from "../src/index.ts";

let available = true;
beforeAll(async () => {
  try {
    await migrate();
  } catch {
    available = false;
  }
});
afterAll(async () => {
  if (available) await getPool().query("DELETE FROM pr_reviews WHERE owner = 'test-owner'");
  await closePool();
});

describe.skipIf(!available)("pr_reviews", () => {
  it("creates, runs and finishes a review", async () => {
    const review = await createPrReview({ installationId: 1, owner: "test-owner", repo: "toy", prNumber: 9, headSha: "abc123" });
    expect(review?.status).toBe("queued");

    await markPrReviewRunning(review!.id);
    expect((await getPrReview(review!.id))?.status).toBe("running");

    await finishPrReview(review!.id, { status: "posted", verdict: "comment", reviewUrl: "https://github.com/x/y/pull/9#review", findingsPosted: 1, findingsDropped: 2 });
    const done = await getPrReview(review!.id);
    expect(done?.status).toBe("posted");
    expect(done?.verdict).toBe("comment");
    expect(done?.findingsPosted).toBe(1);
  });

  it("dedupes the same (owner, repo, pr, head_sha): a second insert returns undefined", async () => {
    const first = await createPrReview({ installationId: 1, owner: "test-owner", repo: "toy", prNumber: 10, headSha: "same-sha" });
    expect(first).toBeDefined();
    const second = await createPrReview({ installationId: 1, owner: "test-owner", repo: "toy", prNumber: 10, headSha: "same-sha" });
    expect(second).toBeUndefined();
  });
});
