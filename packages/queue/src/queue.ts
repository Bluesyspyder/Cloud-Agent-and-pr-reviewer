import { Queue } from "bullmq";
import { createRedis } from "./redis.ts";

export const TASK_QUEUE_NAME = "agent-tasks";
export const REVIEW_QUEUE_NAME = "pr-reviews";

let taskQueue: Queue | undefined;
let reviewQueue: Queue | undefined;

function getTaskQueue(): Queue {
  taskQueue ??= new Queue(TASK_QUEUE_NAME, { connection: createRedis() });
  return taskQueue;
}

function getReviewQueue(): Queue {
  reviewQueue ??= new Queue(REVIEW_QUEUE_NAME, { connection: createRedis() });
  return reviewQueue;
}

/**
 * Queue a task row for the worker to run. A `jobId` derived from the task id
 * makes this idempotent: re-enqueuing the same task (e.g. a duplicate webhook
 * delivery that slipped past the dedupe in apps/api) is a no-op instead of a
 * second job. (BullMQ reserves purely-numeric custom ids for itself, hence
 * the prefix.)
 */
export async function enqueueTask(taskId: number): Promise<void> {
  await getTaskQueue().add(
    "run-task",
    { taskId },
    { jobId: `task-${taskId}`, removeOnComplete: 500, removeOnFail: 500 },
  );
}

/** Same idempotency trick as enqueueTask, for Phase 5's pr_reviews rows. */
export async function enqueueReview(reviewId: number): Promise<void> {
  await getReviewQueue().add(
    "run-review",
    { reviewId },
    { jobId: `review-${reviewId}`, removeOnComplete: 500, removeOnFail: 500 },
  );
}

export async function closeQueue(): Promise<void> {
  await taskQueue?.close();
  await reviewQueue?.close();
  taskQueue = undefined;
  reviewQueue = undefined;
}
