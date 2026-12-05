import { Queue } from "bullmq";
import { createRedis } from "./redis.ts";

export const TASK_QUEUE_NAME = "agent-tasks";

let queue: Queue | undefined;

function getTaskQueue(): Queue {
  queue ??= new Queue(TASK_QUEUE_NAME, { connection: createRedis() });
  return queue;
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

export async function closeQueue(): Promise<void> {
  await queue?.close();
  queue = undefined;
}
