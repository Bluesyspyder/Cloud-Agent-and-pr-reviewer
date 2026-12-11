import type { App } from "@octokit/app";
import { runAgent, type AgentEvent, type AgentResult, type ModelProvider, type Tool } from "@cloud-agent/core";
import { cloneRepoAtRef, installationToken, postPrReview } from "@cloud-agent/github";
import { DockerWorkspace } from "@cloud-agent/sandbox";
import { readOnlyTools } from "@cloud-agent/tools";
import { validCommentLines } from "./diff.ts";
import { buildReviewTask, REVIEWER_SYSTEM_PROMPT, type PrFileView } from "./prompt.ts";
import { ReviewVerdictSchema, submitReview, type Finding, type ReviewVerdict } from "./schema.ts";

export interface ReviewSpec {
  installationId: number;
  owner: string;
  repo: string;
  prNumber: number;
}

export interface ReviewDeps {
  app: App;
  provider: ModelProvider;
  tools?: Tool[];
  maxSteps?: number;
  maxCostUsd?: number;
  signal?: AbortSignal;
  /** The App's slug (`GITHUB_APP_SLUG`); used only to detect "is this PR's author US" (self-review guard). */
  appSlug?: string;
  onEvent?: (e: AgentEvent) => void | Promise<void>;
  log?: (line: string) => void;
}

export interface ReviewOutcome {
  status: "posted" | "no_verdict" | "error" | "aborted";
  verdict?: ReviewVerdict["verdict"];
  postedEvent?: "APPROVE" | "COMMENT" | "REQUEST_CHANGES";
  reviewUrl?: string;
  findingsPosted?: number;
  findingsDropped?: number;
  detail?: string;
  result?: AgentResult;
}

const MAX_FINDINGS_POSTED = 10; // precision over recall: a cap, not a target

/**
 * Checkout (network only for the clone, same pattern as the coding agent) ->
 * read-only agent investigates and calls submit_review -> filter findings
 * (drop low-confidence ones and anything not on an actual diff line) -> post
 * one Pull Request Review. Never pushes anything; the sandbox is read-only
 * in spirit even though `bash` can technically write inside the container,
 * because nothing it does there is ever committed or sent anywhere.
 */
export async function runReview(spec: ReviewSpec, deps: ReviewDeps): Promise<ReviewOutcome> {
  const log = deps.log ?? (() => {});
  const tag = `${spec.owner}/${spec.repo}#${spec.prNumber}`;
  const octokit = await deps.app.getInstallationOctokit(spec.installationId);
  const repoRef = { owner: spec.owner, repo: spec.repo };

  const { data: pr } = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", { ...repoRef, pull_number: spec.prNumber });
  const { data: files } = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}/files", {
    ...repoRef,
    pull_number: spec.prNumber,
    per_page: 100,
  });

  const lineIndex = new Map(files.map((f) => [f.filename, validCommentLines(f.patch)]));
  const fileViews: PrFileView[] = files.map((f) => ({ path: f.filename, status: f.status, additions: f.additions, deletions: f.deletions, patch: f.patch }));

  let sandbox: DockerWorkspace | undefined;
  try {
    log(`[${tag}] starting sandbox`);
    sandbox = await DockerWorkspace.create({ network: "bridge" });
    // Pin the exact commit the diff/line-index above were computed from,
    // rather than the moving refs/pull/N/head: a push between the API calls
    // above and this clone would otherwise check out newer code than the
    // diff the model is being shown and the comments are validated against.
    const checkedOut = await cloneRepoAtRef(sandbox, spec.owner, spec.repo, pr.head.sha, await installationToken(octokit));
    await sandbox.setNetwork(false);
    log(`[${tag}] checked out ${checkedOut.slice(0, 7)}, network off, reviewing`);

    const { verdict, result } = await runAndCapture(
      {
        number: pr.number,
        title: pr.title,
        body: pr.body,
        author: pr.user?.login ?? "unknown",
        baseBranch: pr.base.ref,
        headBranch: pr.head.ref,
        headSha: pr.head.sha,
      },
      fileViews,
      sandbox,
      deps,
      log,
      tag,
    );

    if (result.status === "aborted") return { status: "aborted", result };
    if (!verdict) return { status: "no_verdict", detail: `the model finished (${result.status}) without calling submit_review`, result };

    // ---- filter: precision over recall ----------------------------------
    const kept: Finding[] = [];
    let dropped = 0;
    for (const f of verdict.findings) {
      const onADiffLine = lineIndex.get(f.path)?.has(f.line) ?? false;
      if (f.confidence === "low" || !onADiffLine || kept.length >= MAX_FINDINGS_POSTED) {
        dropped++;
        continue;
      }
      kept.push(f);
    }

    // ---- self-review guard: GitHub refuses APPROVE/REQUEST_CHANGES from the PR's own author ----
    const botLogin = deps.appSlug ? `${deps.appSlug}[bot]` : undefined;
    const selfAuthored = !!botLogin && pr.user?.login === botLogin;
    const wantsRequestChanges = verdict.verdict === "request_changes";
    let event: ReviewOutcome["postedEvent"] =
      verdict.verdict === "approve" ? "APPROVE" : wantsRequestChanges && kept.length > 0 ? "REQUEST_CHANGES" : "COMMENT";

    let note = "";
    if (selfAuthored && event !== "COMMENT") {
      note += "\n\n_(Posted as a comment: GitHub doesn't allow a bot to approve or request changes on its own pull request.)_";
      event = "COMMENT";
    } else if (wantsRequestChanges && event === "COMMENT") {
      note += "\n\n_(Posted as a comment, not a change request: every finding backing that verdict was filtered out before posting.)_";
    }
    if (dropped > 0) {
      const cappedAt = kept.length >= MAX_FINDINGS_POSTED ? ` (capped at ${MAX_FINDINGS_POSTED})` : "";
      note += `\n\n_(${dropped} finding(s) omitted${cappedAt}: low confidence, not on a line this diff touches, or over the cap.)_`;
    }

    const reviewUrl = await postPrReview(octokit, repoRef, spec.prNumber, {
      commitId: pr.head.sha,
      event,
      body: (verdict.summary || "(no summary given)") + note,
      comments: kept.map((f) => ({ path: f.path, line: f.line, body: `**${f.severity}:** ${f.comment}` })),
    });
    log(`[${tag}] posted ${event} (${kept.length} comment(s), ${dropped} dropped): ${reviewUrl}`);
    return { status: "posted", verdict: verdict.verdict, postedEvent: event, reviewUrl, findingsPosted: kept.length, findingsDropped: dropped, result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`[${tag}] error: ${message}`);
    return { status: "error", detail: message };
  } finally {
    await sandbox?.destroy();
  }
}

async function runAndCapture(
  pr: Parameters<typeof buildReviewTask>[0],
  files: PrFileView[],
  sandbox: DockerWorkspace,
  deps: ReviewDeps,
  log: (l: string) => void,
  tag: string,
): Promise<{ verdict: ReviewVerdict | undefined; result: AgentResult }> {
  let verdict: ReviewVerdict | undefined;
  let result: AgentResult | undefined;
  for await (const e of runAgent({
    task: buildReviewTask(pr, files),
    workspace: sandbox,
    tools: [...(deps.tools ?? readOnlyTools), submitReview],
    provider: deps.provider,
    maxSteps: deps.maxSteps ?? 30,
    maxCostUsd: deps.maxCostUsd,
    signal: deps.signal,
    systemPrompt: REVIEWER_SYSTEM_PROMPT,
  })) {
    await deps.onEvent?.(e);
    if (e.type === "tool_call") {
      log(`[${tag}]   ▶ ${e.name} ${JSON.stringify(e.input).slice(0, 100)}`);
      if (e.name === "submit_review") {
        const parsed = ReviewVerdictSchema.safeParse(e.input);
        if (parsed.success) verdict = parsed.data;
      }
    }
    if (e.type === "retry") log(`[${tag}]   retrying: ${e.reason}`);
    if (e.type === "done") result = e.result;
  }
  if (!result) throw new Error("reviewer ended without a result");
  log(`[${tag}] reviewer ${result.status} in ${result.steps} steps`);
  return { verdict, result };
}
