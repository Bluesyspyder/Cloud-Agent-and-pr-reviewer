import { getPool } from "./client.ts";

export type PrReviewStatus = "queued" | "running" | "posted" | "no_verdict" | "error" | "aborted";
export type ReviewVerdict = "approve" | "comment" | "request_changes";

export interface PrReview {
  id: number;
  installationId: number;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  status: PrReviewStatus;
  verdict: ReviewVerdict | null;
  reviewUrl: string | null;
  findingsPosted: number | null;
  findingsDropped: number | null;
  error: string | null;
  createdAt: Date;
  finishedAt: Date | null;
}

export interface NewPrReview {
  installationId: number;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
}

/**
 * Insert a review row, or return undefined if this exact (pr, head_sha) was
 * already queued/reviewed -- the dedupe GitHub's redelivery and overlapping
 * webhook actions need (see schema.sql).
 */
export async function createPrReview(input: NewPrReview): Promise<PrReview | undefined> {
  const { rows } = await getPool().query(
    `INSERT INTO pr_reviews (installation_id, owner, repo, pr_number, head_sha)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (owner, repo, pr_number, head_sha) DO NOTHING
     RETURNING *`,
    [input.installationId, input.owner, input.repo, input.prNumber, input.headSha],
  );
  return rows[0] ? toPrReview(rows[0]) : undefined;
}

export async function getPrReview(id: number): Promise<PrReview | undefined> {
  const { rows } = await getPool().query("SELECT * FROM pr_reviews WHERE id = $1", [id]);
  return rows[0] ? toPrReview(rows[0]) : undefined;
}

export async function markPrReviewRunning(id: number): Promise<void> {
  await getPool().query("UPDATE pr_reviews SET status = 'running' WHERE id = $1", [id]);
}

export async function finishPrReview(
  id: number,
  fields: { status: PrReviewStatus; verdict?: ReviewVerdict; reviewUrl?: string; findingsPosted?: number; findingsDropped?: number; error?: string },
): Promise<void> {
  await getPool().query(
    `UPDATE pr_reviews SET status = $2, verdict = $3, review_url = $4, findings_posted = $5, findings_dropped = $6, error = $7, finished_at = now()
     WHERE id = $1`,
    [id, fields.status, fields.verdict ?? null, fields.reviewUrl ?? null, fields.findingsPosted ?? null, fields.findingsDropped ?? null, fields.error ?? null],
  );
}

function toPrReview(row: Record<string, unknown>): PrReview {
  return {
    id: Number(row.id),
    installationId: Number(row.installation_id),
    owner: row.owner as string,
    repo: row.repo as string,
    prNumber: Number(row.pr_number),
    headSha: row.head_sha as string,
    status: row.status as PrReviewStatus,
    verdict: row.verdict as ReviewVerdict | null,
    reviewUrl: row.review_url as string | null,
    findingsPosted: row.findings_posted === null ? null : Number(row.findings_posted),
    findingsDropped: row.findings_dropped === null ? null : Number(row.findings_dropped),
    error: row.error as string | null,
    createdAt: row.created_at as Date,
    finishedAt: row.finished_at as Date | null,
  };
}
