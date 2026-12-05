// Phase 4: the worker. apps/api only ever inserts a task row and enqueues a
// job; EVERYTHING that takes real time (fetching the issue, the sandbox, the
// agent, git, opening the PR) happens here, in a separate process, so the
// webhook handler can answer GitHub in milliseconds.
//
//   npm run worker
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, type Job } from "bullmq";
import { createProviderFromEnv, loadProjectEnv } from "@cloud-agent/core";
import {
  appendEvent,
  finishTask,
  getTask,
  isCancelRequested,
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
import { createRedis, publishTaskEvent, TASK_QUEUE_NAME } from "@cloud-agent/queue";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
loadProjectEnv(path.join(REPO_ROOT, ".env"));
await migrate();

const config = loadGitHubAppConfig(process.env, REPO_ROOT);
const app = createGitHubApp(config);
const provider = createProviderFromEnv();
const CONCURRENCY = Number(process.env.AGENT_CONCURRENCY ?? 2);
const MAX_STEPS = Number(process.env.AGENT_MAX_STEPS ?? 40);
const MAX_COST_USD = process.env.AGENT_MAX_COST_USD ? Number(process.env.AGENT_MAX_COST_USD) : undefined;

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
  const task = await getTask(taskId);
  if (!task) return log(taskId, "task row is gone, skipping");
  if (task.status !== "queued" && task.status !== "running") return log(taskId, `already ${task.status}, skipping`);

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
      log: (line) => log(taskId, line),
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
    log(taskId, `crashed: ${message}`);
    await finishTask(taskId, { status: "error", error: message });
  } finally {
    clearInterval(cancelPoll);
  }
}

const worker = new Worker(TASK_QUEUE_NAME, processTask, { connection: createRedis(), concurrency: CONCURRENCY });
worker.on("ready", () => log(undefined, `ready · concurrency ${CONCURRENCY} · model ${provider.name}/${provider.model}`));
worker.on("failed", (job, err) => log(job?.data.taskId, `job failed: ${err.message}`));

function log(taskId: number | undefined, line: string): void {
  const prefix = taskId === undefined ? "" : `[task ${taskId}] `;
  console.log(`${new Date().toISOString().slice(11, 19)} ${prefix}${line}`);
}

// Clean shutdown so Ctrl+C doesn't leave a task stuck "running" forever (BullMQ
// puts the in-flight job back on the queue for another worker to pick up).
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await worker.close();
    process.exit(0);
  });
}
