// Phase 4 (+ Phase 5): the worker. apps/api only ever inserts a row and
// enqueues a job; EVERYTHING that takes real time (fetching the issue, the
// sandbox, the agent, git, opening the PR, or -- Phase 5 -- reviewing one)
// happens here, in a separate process, so the webhook handler can answer
// GitHub in milliseconds.
//
//   npm run worker
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, type Job } from "bullmq";
import { createProviderFromEnv, loadProjectEnv } from "@cloud-agent/core";
import {
  appendEvent,
  finishPrReview,
  finishTask,
  getPrReview,
  getTask,
  isCancelRequested,
  markPrReviewRunning,
  markRunning,
  migrate,
  updateTaskPrompt,
  type Task,
} from "@cloud-agent/db";
import {
  buildIssueTask,
  createGitHubApp,
  loadGitHubAppConfig,
  loadIssueData,
  runTask,
  type TaskSpec,
} from "@cloud-agent/github";
import { createRedis, publishTaskEvent, REVIEW_QUEUE_NAME, TASK_QUEUE_NAME } from "@cloud-agent/queue";
import { runReview } from "@cloud-agent/reviewer";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
loadProjectEnv(path.join(REPO_ROOT, ".env"));
await migrate();

const config = loadGitHubAppConfig(process.env, REPO_ROOT);
const app = createGitHubApp(config);
const provider = createProviderFromEnv();
const CONCURRENCY = Number(process.env.AGENT_CONCURRENCY ?? 2);
const MAX_STEPS = Number(process.env.AGENT_MAX_STEPS ?? 40);
const MAX_COST_USD = process.env.AGENT_MAX_COST_USD ? Number(process.env.AGENT_MAX_COST_USD) : undefined;
const REVIEW_MAX_STEPS = Number(process.env.REVIEW_MAX_STEPS ?? 30);

// ---- Phase 4: coding tasks --------------------------------------------------

/** Resolve a task row into what runTask needs, fetching the GitHub issue (webhook tasks) if it hasn't been yet. */
async function resolveSpec(task: Task): Promise<TaskSpec> {
  if (task.issueNumber == null) {
    // A "New task" from the web UI: title/prompt are already final.
    return { installationId: task.installationId, owner: task.owner, repo: task.repo, title: task.title, prompt: task.prompt, triggeredBy: task.triggeredBy };
  }
  const issue = await loadIssueData(app, task.installationId, task.owner, task.repo, task.issueNumber);
  const title = `Fix #${task.issueNumber}: ${issue.title}`.slice(0, 120);
  const prompt = buildIssueTask(issue, task.extraInstructions ?? undefined, task.triggeredBy);
  await updateTaskPrompt(task.id, { title, prompt });
  return { installationId: task.installationId, owner: task.owner, repo: task.repo, issueNumber: task.issueNumber, title, prompt, triggeredBy: task.triggeredBy };
}

async function processTask(job: Job<{ taskId: number }>): Promise<void> {
  const { taskId } = job.data;
  const tag = `task ${taskId}`;
  const task = await getTask(taskId);
  if (!task) return log(tag, "task row is gone, skipping");
  if (task.status !== "queued" && task.status !== "running") return log(tag, `already ${task.status}, skipping`);

  await markRunning(taskId);
  const controller = new AbortController();
  const cancelPoll = setInterval(async () => {
    if (await isCancelRequested(taskId)) controller.abort();
  }, 1500);

  try {
    const spec = await resolveSpec(task);
    const outcome = await runTask(spec, {
      app,
      provider,
      maxSteps: MAX_STEPS,
      maxCostUsd: MAX_COST_USD,
      signal: controller.signal,
      log: (line) => log(tag, line),
      onEvent: async (e) => {
        const seq = await appendEvent(taskId, e);
        await publishTaskEvent(taskId, seq, e);
      },
    });
    await finishTask(taskId, {
      status: outcome.status,
      prUrl: outcome.prUrl,
      diff: outcome.diff,
      error: outcome.detail,
      steps: outcome.result?.steps,
      costUsd: outcome.result?.costUsd,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(tag, `crashed: ${message}`);
    await finishTask(taskId, { status: "error", error: message });
  } finally {
    clearInterval(cancelPoll);
  }
}

// ---- Phase 5: PR reviews ----------------------------------------------------

async function processReview(job: Job<{ reviewId: number }>): Promise<void> {
  const { reviewId } = job.data;
  const tag = `review ${reviewId}`;
  const review = await getPrReview(reviewId);
  if (!review) return log(tag, "review row is gone, skipping");
  if (review.status !== "queued" && review.status !== "running") return log(tag, `already ${review.status}, skipping`);

  await markPrReviewRunning(reviewId);
  try {
    const outcome = await runReview(
      { installationId: review.installationId, owner: review.owner, repo: review.repo, prNumber: review.prNumber },
      { app, provider, maxSteps: REVIEW_MAX_STEPS, maxCostUsd: MAX_COST_USD, appSlug: config.slug, log: (line) => log(tag, line) },
    );
    await finishPrReview(reviewId, {
      status: outcome.status,
      verdict: outcome.verdict,
      reviewUrl: outcome.reviewUrl,
      findingsPosted: outcome.findingsPosted,
      findingsDropped: outcome.findingsDropped,
      error: outcome.detail,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(tag, `crashed: ${message}`);
    await finishPrReview(reviewId, { status: "error", error: message });
  }
}

// ---- workers ----------------------------------------------------------------

const taskWorker = new Worker(TASK_QUEUE_NAME, processTask, { connection: createRedis(), concurrency: CONCURRENCY });
const reviewWorker = new Worker(REVIEW_QUEUE_NAME, processReview, { connection: createRedis(), concurrency: CONCURRENCY });

taskWorker.on("ready", () => log(undefined, `tasks ready · concurrency ${CONCURRENCY} · model ${provider.name}/${provider.model}`));
reviewWorker.on("ready", () => log(undefined, `reviews ready · concurrency ${CONCURRENCY} · model ${provider.name}/${provider.model}`));
taskWorker.on("failed", (job, err) => log(job ? `task ${job.data.taskId}` : undefined, `job failed: ${err.message}`));
reviewWorker.on("failed", (job, err) => log(job ? `review ${job.data.reviewId}` : undefined, `job failed: ${err.message}`));

function log(tag: string | undefined, line: string): void {
  const prefix = tag === undefined ? "" : `[${tag}] `;
  console.log(`${new Date().toISOString().slice(11, 19)} ${prefix}${line}`);
}

// Clean shutdown so Ctrl+C doesn't leave a row stuck "running" forever (BullMQ
// puts the in-flight job back on the queue for another worker to pick up).
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await Promise.all([taskWorker.close(), reviewWorker.close()]);
    process.exit(0);
  });
}
