import type { AgentEvent } from "@cloud-agent/core";
import { createRedis } from "./redis.ts";

/**
 * Live fan-out for one task's events, on top of Redis pub/sub.
 *
 * Postgres (`task_events`) is the durable, replayable log: a browser that
 * connects late or reconnects reads the backlog from there. This bus is only
 * for pushing NEW events to whichever browser tabs are watching right now;
 * if nobody is subscribed when an event is published, it's simply dropped
 * (the row in Postgres isn't).
 */
function channel(taskId: number): string {
  return `task-events:${taskId}`;
}

let publisher: ReturnType<typeof createRedis> | undefined;

export async function publishTaskEvent(taskId: number, seq: number, event: AgentEvent): Promise<void> {
  publisher ??= createRedis();
  await publisher.publish(channel(taskId), JSON.stringify({ seq, event }));
}

/** Subscribe to one task's live events. Call the returned function to unsubscribe. */
export function subscribeTaskEvents(taskId: number, onMessage: (msg: { seq: number; event: AgentEvent }) => void): () => void {
  const sub = createRedis();
  const ch = channel(taskId);
  let closed = false;
  sub.subscribe(ch).catch(() => {});
  sub.on("message", (receivedChannel, payload) => {
    if (receivedChannel !== ch) return;
    try {
      onMessage(JSON.parse(payload));
    } catch {
      // malformed payload; ignore rather than crash the stream
    }
  });
  return () => {
    if (closed) return;
    closed = true;
    sub.unsubscribe(ch).catch(() => {});
    sub.quit().catch(() => {});
  };
}

export async function closePublisher(): Promise<void> {
  await publisher?.quit();
  publisher = undefined;
}
