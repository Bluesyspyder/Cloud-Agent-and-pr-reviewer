// Needs a real Redis (`npm run redis:up`, or point REDIS_URL at one); skipped otherwise.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePublisher, closeQueue, createRedis, enqueueTask, publishTaskEvent, subscribeTaskEvents } from "../src/index.ts";

let available = true;
let probe: ReturnType<typeof createRedis>;
beforeAll(async () => {
  probe = createRedis();
  try {
    await probe.ping();
  } catch {
    available = false;
  }
});
afterAll(async () => {
  await probe?.quit().catch(() => {});
  await closeQueue();
  await closePublisher();
});

describe.skipIf(!available)("queue", () => {
  it("enqueues a job without throwing", async () => {
    await expect(enqueueTask(999_999)).resolves.toBeUndefined();
  });

  it("delivers a published event to a live subscriber", async () => {
    const received: unknown[] = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for message")), 5000);
      const unsubscribe = subscribeTaskEvents(424_242, (msg) => {
        received.push(msg);
        clearTimeout(timer);
        unsubscribe();
        resolve();
      });
      // Give ioredis a moment to finish the SUBSCRIBE before we publish.
      setTimeout(() => {
        publishTaskEvent(424_242, 1, { type: "turn_start", step: 1 }).catch(reject);
      }, 200);
    });
    expect(received).toEqual([{ seq: 1, event: { type: "turn_start", step: 1 } }]);
  });
});
