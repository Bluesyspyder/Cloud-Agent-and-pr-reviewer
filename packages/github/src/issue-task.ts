import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { App } from "@octokit/app";
import { runAgent, type AgentEvent, type AgentResult, type ModelProvider, type Tool } from "@cloud-agent/core";
import { DockerWorkspace } from "@cloud-agent/sandbox";
import { codingTools } from "@cloud-agent/tools";
import { installationToken, type InstallationOctokit } from "./app.ts";
import type { IssueTrigger } from "./events.ts";
import { cloneRepo, commitAndPush } from "./git.ts";
import { buildIssueTask, type IssueData } from "./prompt.ts";

export interface IssueTaskDeps {
  app: App;
  provider: ModelProvider;
  tools?: Tool[];
  maxSteps?: number;
  /** Where run logs go (JSON per task). */
  runsDir?: string;
  log?: (line: string) => void;
}

export interface IssueTaskOutcome {
  status: "pr_opened" | "no_changes" | "agent_failed" | "error";
  prUrl?: string;
  detail?: string;
}

/**
 * Issue in, PR out:
 *   comment "working on it" -> sandbox (network ON) -> clone -> network OFF
 *   -> agent -> diff -> network ON -> commit + push agent/issue-N -> open PR
 *   -> update the comment with the PR link (or the reason it failed)
 * The sandbox is always destroyed at the end.
 */
export async function runIssueTask(trigger: IssueTrigger, deps: IssueTaskDeps): Promise<IssueTaskOutcome> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const { owner, repo, issueNumber } = trigger;
  const tag = `${owner}/${repo}#${issueNumber}`;
  const octokit = await deps.app.getInstallationOctokit(trigger.installationId);
  const repoRef = { owner, repo };

  const { data: issue } = await octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
    ...repoRef,
    issue_number: issueNumber,
  });
  if (issue.state === "closed") {
    log(`[${tag}] issue is closed, skipping`);
    return { status: "error", detail: "issue is closed" };
  }

  const status = await createStatusComment(octokit, repoRef, issueNumber, deps.provider);
  let sandbox: DockerWorkspace | undefined;
  try {
    // ---- 1. Gather the issue ----------------------------------------------
    const { data: comments } = await octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", {
      ...repoRef,
      issue_number: issueNumber,
      per_page: 100,
    });
    const issueData: IssueData = {
      number: issue.number,
      title: issue.title,
      body: issue.body ?? null,
      author: issue.user?.login ?? "unknown",
      // Skip bot comments, including our own status comments.
      comments: comments
        .filter((c) => c.user?.type !== "Bot" && c.body)
        .map((c) => ({ author: c.user?.login ?? "unknown", body: c.body! })),
    };
    const { data: repoInfo } = await octokit.request("GET /repos/{owner}/{repo}", repoRef);

    // ---- 2. Sandbox + clone (network only for the clone) ------------------
    log(`[${tag}] starting sandbox`);
    sandbox = await DockerWorkspace.create({ network: "bridge" });
    await cloneRepo(sandbox, owner, repo, await installationToken(octokit));
    const baseSha = await sandbox.markBaseline();
    await sandbox.setNetwork(false);
    log(`[${tag}] cloned ${repoInfo.default_branch} @ ${baseSha.slice(0, 7)}, network off, running agent`);

    // ---- 3. Run the agent --------------------------------------------------
    const result = await runAndLog(trigger, issueData, sandbox, deps, log, tag);
    if (result.status !== "completed") {
      const why = `${result.status}${result.error ? `: ${result.error}` : ""}`;
      await status.update(`❌ The agent stopped before finishing (${why}).${quote(result.summary)}`);
      return { status: "agent_failed", detail: why };
    }

    // ---- 4. Anything changed? ---------------------------------------------
    const diff = await sandbox.diff();
    if (!diff.trim()) {
      await status.update(`ℹ️ The agent finished without changing any files.${quote(result.summary)}`);
      return { status: "no_changes" };
    }

    // ---- 5. Commit, push, open (or reuse) the PR ---------------------------
    const branch = `agent/issue-${issueNumber}`;
    await sandbox.setNetwork(true);
    await commitAndPush(sandbox, {
      baseSha,
      branch,
      title: `Fix #${issueNumber}: ${issue.title}`.slice(0, 120),
      body: `${result.summary}\n\nCloses #${issueNumber}`,
      token: await installationToken(octokit),
    });
    log(`[${tag}] pushed ${branch}`);

    const prUrl = await openOrFindPullRequest(octokit, repoRef, {
      branch,
      base: repoInfo.default_branch,
      title: `Fix #${issueNumber}: ${issue.title}`,
      body: prBody(issueNumber, trigger, result, deps.provider),
    });
    await status.update(`✅ Opened ${prUrl}`);
    log(`[${tag}] PR: ${prUrl}`);
    return { status: "pr_opened", prUrl };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`[${tag}] error: ${message}`);
    await status.update(`❌ Something went wrong: ${message.slice(0, 500)}`).catch(() => {});
    return { status: "error", detail: message };
  } finally {
    await sandbox?.destroy();
  }
}

async function runAndLog(
  trigger: IssueTrigger,
  issue: IssueData,
  sandbox: DockerWorkspace,
  deps: IssueTaskDeps,
  log: (l: string) => void,
  tag: string,
): Promise<AgentResult> {
  const startedAt = new Date();
  const events: AgentEvent[] = [];
  let result: AgentResult | undefined;
  for await (const e of runAgent({
    task: buildIssueTask(issue, trigger.extraInstructions, trigger.triggeredBy),
    workspace: sandbox,
    tools: deps.tools ?? codingTools,
    provider: deps.provider,
    maxSteps: deps.maxSteps ?? 40,
  })) {
    if (e.type !== "text_delta" && e.type !== "thinking_delta") events.push(e);
    if (e.type === "tool_call") log(`[${tag}]   ▶ ${e.name} ${JSON.stringify(e.input).slice(0, 100)}`);
    if (e.type === "retry") log(`[${tag}]   retrying: ${e.reason}`);
    if (e.type === "done") result = e.result;
  }
  if (!result) throw new Error("agent ended without a result");
  log(`[${tag}] agent ${result.status} in ${result.steps} steps`);

  if (deps.runsDir) {
    await mkdir(deps.runsDir, { recursive: true });
    const file = path.join(deps.runsDir, `${startedAt.toISOString().replace(/[:.]/g, "-")}-${trigger.repo}-${trigger.issueNumber}.json`);
    await writeFile(file, JSON.stringify({ trigger, startedAt, result: { ...result, messages: undefined }, events, messages: result.messages }, null, 2));
  }
  return result;
}

type RepoRef = { owner: string; repo: string };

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
  const { data: existing } = await octokit.request("GET /repos/{owner}/{repo}/pulls", {
    ...repoRef,
    head: `${repoRef.owner}:${pr.branch}`,
    state: "open",
  });
  if (existing[0]) return existing[0].html_url;
  const { data } = await octokit.request("POST /repos/{owner}/{repo}/pulls", {
    ...repoRef,
    head: pr.branch,
    base: pr.base,
    title: pr.title,
    body: pr.body,
  });
  return data.html_url;
}

function prBody(issueNumber: number, trigger: IssueTrigger, result: AgentResult, provider: ModelProvider): string {
  const u = result.usage;
  return [
    result.summary || "(The agent gave no summary.)",
    "",
    `Closes #${issueNumber}`,
    "",
    "---",
    `🤖 Opened by cloud-agent for @${trigger.triggeredBy} · \`${provider.name} / ${provider.model}\` · ` +
      `${result.steps} steps · ${u.inputTokens + u.cacheReadTokens} input / ${u.outputTokens} output tokens. ` +
      "Review it like any other PR; the agent never merges.",
  ].join("\n");
}

function quote(summary: string): string {
  return summary ? `\n\n> ${summary.slice(0, 1500).replace(/\n/g, "\n> ")}` : "";
}
