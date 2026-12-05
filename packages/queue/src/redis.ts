import { Redis } from "ioredis";

export function redisUrl(): string {
  return process.env.REDIS_URL ?? "redis://localhost:6379";
}

/**
 * A fresh connection. BullMQ's `Worker`/`QueueEvents` each need their own
 * (and require `maxRetriesPerRequest: null`); pub/sub needs its own too,
 * because a subscribing connection can't run other commands.
 */
export function createRedis(): Redis {
  return new Redis(redisUrl(), { maxRetriesPerRequest: null });
}
