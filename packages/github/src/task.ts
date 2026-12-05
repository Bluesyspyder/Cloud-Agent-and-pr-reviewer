import type { App } from "@octokit/app";
import { runAgent, type AgentEvent, type AgentResult, type ModelProvider, type Tool } from "@cloud-agent/core";
import { DockerWorkspace } from "@cloud-agent/sandbox";
import { codingTools } from "@cloud-agent/tools";
import { installationToken, type InstallationOctokit } from "./app.ts";
import { cloneRepo, commitAndPush } from "./git.ts";
import { buildIssueTask, type IssueData } from "./prompt.ts";

/**
 * The Phase 4 version of issue-task.ts's flow, generalised so the SAME run
 * works whether it was triggered by a GitHub webhook (an issue) or typed
 * into the web UI (no issue at all). apps/worker drives this; it doesn't log
 * to the console or write a run-log file itself, it calls `onEvent` for
 * every event so the caller can persist it (Postgres) and publish it (Redis)
 * for the browser's live view.
 */
export interface TaskSpec {
  installationId: number;
  owner: string;
  repo: string;
  /** Set for a GitHub issue trigger: posts/updates a status comment there, and the PR closes it. */
  issueNumber?: number;
  /** PR title (and, for an issue, the status-comment / "Fix #N: ..." title). */
  title: string;
  /** The exact text given to the agent as its task (already built by the caller: buildIssueTask or buildManualTask). */
  prompt: string;
  triggeredBy: string;
}

export interface TaskDeps {
  app: App;
  provider: ModelProvider;
  tools?: Tool[];
  maxSteps?: number;
  maxCostUsd?: number;
  signal?: AbortSignal;
  /** Called for every agent event, in order, before this function does anything else with it. */
  onEvent?: (e: AgentEvent) => void | Promise<void>;
  log?: (line: string) => void;
}

export interface TaskOutcome {
  status: "pr_opened" | "no_changes" | "agent_failed" | "error" | "aborted";
  prUrl?: string;
  diff?: string;
  detail?: string;
  result?: AgentResult;
}

type RepoRef = { owner: string; repo: string };

/**
 * Sandbox (network on) -> clone -> network OFF -> agent -> diff -> network ON
 * -> commit + push -> open (or reuse) the PR. The sandbox is always destroyed.
 */
export async function runTask(spec: TaskSpec, deps: TaskDeps): Promise<TaskOutcome> {
  const log = deps.log ?? (() => {});
  const tag = `${spec.owner}/${spec.repo}${spec.issueNumber ? `#${spec.issueNumber}` : ""}`;
  const octokit = await deps.app.getInstallationOctokit(spec.installationId);
  const repoRef: RepoRef = { owner: spec.owner, repo: spec.repo };

  const status = spec.issueNumber ? await createStatusComment(octokit, repoRef, spec.issueNumber, deps.provider) : undefined;
  let sandbox: DockerWorkspace | undefined;
  try {
    const { data: repoInfo } = await octokit.request("GET /repos/{owner}/{repo}", repoRef);

    log(`[${tag}] starting sandbox`);
    sandbox = await DockerWorkspace.create({ network: "bridge" });
    await cloneRepo(sandbox, spec.owner, spec.repo, await installationToken(octokit));
    const baseSha = await sandbox.markBaseline();
    await sandbox.setNetwork(false);
    log(`[${tag}] cloned ${repoInfo.default_branch} @ ${baseSha.slice(0, 7)}, network off, running agent`);

    const result = await runAndEmit(spec, sandbox, deps, log, tag);
    if (result.status === "aborted") {
      await status?.update(`⏹️ Cancelled.`);
      return { status: "aborted", result };
    }
    if (result.status !== "completed") {
      const why = `${result.status}${result.error ? `: ${result.error}` : ""}`;
      await status?.update(`❌ The agent stopped before finishing (${why}).${quote(result.summary)}`);
      return { status: "agent_failed", detail: why, result };
    }

    const diff = await sandbox.diff();
    if (!diff.trim()) {
      await status?.update(`ℹ️ The agent finished without changing any files.${quote(result.summary)}`);
      return { status: "no_changes", diff: "", result };
    }

    const branch = spec.issueNumber ? `agent/issue-${spec.issueNumber}` : `agent/task-${Date.now().toString(36)}`;
    await sandbox.setNetwork(true);
    await commitAndPush(sandbox, {
      baseSha,
      branch,
      title: spec.title.slice(0, 120),
      body: `${result.summary}${spec.issueNumber ? `\n\nCloses #${spec.issueNumber}` : ""}`,
      token: await installationToken(octokit),
    });
    log(`[${tag}] pushed ${branch}`);

    const prUrl = await openOrFindPullRequest(octokit, repoRef, {
      branch,
      base: repoInfo.default_branch,
      title: spec.title,
      body: prBody(spec, result, deps.provider),
    });
    await status?.update(`✅ Opened ${prUrl}`);
    log(`[${tag}] PR: ${prUrl}`);
    return { status: "pr_opened", prUrl, diff, result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`[${tag}] error: ${message}`);
    await status?.update(`❌ Something went wrong: ${message.slice(0, 500)}`).catch(() => {});
    return { status: "error", detail: message };
  } finally {
    await sandbox?.destroy();
  }
}

/** Fetch an issue and its (non-bot) comments, ready for `buildIssueTask`. Used by apps/worker for webhook-sourced tasks. */
export async function loadIssueData(app: App, installationId: number, owner: string, repo: string, issueNumber: number): Promise<IssueData> {
  const octokit = await app.getInstallationOctokit(installationId);
  const repoRef: RepoRef = { owner, repo };
  const { data: issue } = await octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}", { ...repoRef, issue_number: issueNumber });
  const { data: comments } = await octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", {
    ...repoRef,
    issue_number: issueNumber,
    per_page: 100,
  });
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body ?? null,
    author: issue.user?.login ?? "unknown",
    comments: comments.filter((c) => c.user?.type !== "Bot" && c.body).map((c) => ({ author: c.user?.login ?? "unknown", body: c.body! })),
  };
}

export { buildIssueTask };

async function runAndEmit(spec: TaskSpec, sandbox: DockerWorkspace, deps: TaskDeps, log: (l: string) => void, tag: string): Promise<AgentResult> {
  let result: AgentResult | undefined;
  for await (const e of runAgent({
    task: spec.prompt,
    workspace: sandbox,
    tools: deps.tools ?? codingTools,
    provider: deps.provider,
    maxSteps: deps.maxSteps ?? 40,
    maxCostUsd: deps.maxCostUsd,
    signal: deps.signal,
  })) {
    await deps.onEvent?.(e);
    if (e.type === "tool_call") log(`[${tag}]   ▶ ${e.name} ${JSON.stringify(e.input).slice(0, 100)}`);
    if (e.type === "retry") log(`[${tag}]   retrying: ${e.reason}`);
    if (e.type === "done") result = e.result;
  }
  if (!result) throw new Error("agent ended without a result");
  log(`[${tag}] agent ${result.status} in ${result.steps} steps`);
  return result;
}

async function createStatusComment(octokit: InstallationOctokit, repoRef: RepoRef, issueNumber: number, provider: ModelProvider) {
  const { data } = await octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
    ...repoRef,
    issue_number: issueNumber,
    body: `🤖 Working on this issue (${provider.name} / ${provider.model}). I'll update this comment when I'm done.`,
  });
  return {
    update: async (body: string) => {
      await octokit.request("PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}", { ...repoRef, comment_id: data.id, body });
    },
  };
}

async function openOrFindPullRequest(
  octokit: InstallationOctokit,
  repoRef: RepoRef,
  pr: { branch: string; base: string; title: string; body: string },
): Promise<string> {
  // A re-run pushes to the same branch, which updates the existing PR.
  const { data: existing } = await octokit.request("GET /repos/{owner}/{repo}/pulls", { ...repoRef, head: `${repoRef.owner}:${pr.branch}`, state: "open" });
  if (existing[0]) return existing[0].html_url;
  const { data } = await octokit.request("POST /repos/{owner}/{repo}/pulls", { ...repoRef, head: pr.branch, base: pr.base, title: pr.title, body: pr.body });
  return data.html_url;
}

function prBody(spec: TaskSpec, result: AgentResult, provider: ModelProvider): string {
  const u = result.usage;
  return [
    result.summary || "(The agent gave no summary.)",
    "",
    spec.issueNumber ? `Closes #${spec.issueNumber}` : "",
    "",
    "---",
    `🤖 Opened by cloud-agent for @${spec.triggeredBy} · \`${provider.name} / ${provider.model}\` · ` +
      `${result.steps} steps · ${u.inputTokens + u.cacheReadTokens} input / ${u.outputTokens} output tokens. ` +
      "Review it like any other PR; the agent never merges.",
  ]
    .filter((line, i, all) => line !== "" || all[i - 1] !== "")
    .join("\n");
}

function quote(summary: string): string {
  return summary ? `\n\n> ${summary.slice(0, 1500).replace(/\n/g, "\n> ")}` : "";
}
