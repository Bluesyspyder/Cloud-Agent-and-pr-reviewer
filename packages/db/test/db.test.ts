// Needs a real Postgres (`npm run db:up`, or point DATABASE_URL at one);
// skipped otherwise, same pattern as packages/sandbox/test/docker.test.ts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  appendEvent,
  closePool,
  createTask,
  finishTask,
  getPool,
  getTask,
  isCancelRequested,
  listEvents,
  listTasks,
  markRunning,
  migrate,
  requestCancel,
} from "../src/index.ts";

let available = true;
beforeAll(async () => {
  try {
    await migrate();
  } catch {
    available = false;
  }
});
afterAll(async () => {
  if (available) await getPool().query("DELETE FROM tasks WHERE owner = 'test-owner'");
  await closePool();
});

describe.skipIf(!available)("db", () => {
  it("creates a task, runs it, and appends ordered events", async () => {
    const task = await createTask({
      installationId: 1,
      owner: "test-owner",
      repo: "toy",
      title: "Fix #1: cart",
      prompt: "fix the cart",
      triggeredBy: "vardaan",
      source: "webhook",
      issueNumber: 1,
    });
    expect(task.status).toBe("queued");
    expect(task.cancelRequested).toBe(false);

    await markRunning(task.id);
    expect((await getTask(task.id))?.status).toBe("running");

    const seq1 = await appendEvent(task.id, { type: "turn_start", step: 1 });
    const seq2 = await appendEvent(task.id, { type: "tool_call", id: "t1", name: "read_file", input: { path: "a" } });
    expect([seq1, seq2]).toEqual([1, 2]);

    const events = await listEvents(task.id);
    expect(events.map((e) => e.event.type)).toEqual(["turn_start", "tool_call"]);
    expect(await listEvents(task.id, seq1)).toHaveLength(1);

    await finishTask(task.id, { status: "pr_opened", prUrl: "https://github.com/x/y/pull/1", steps: 3, costUsd: 0 });
    const done = await getTask(task.id);
    expect(done?.status).toBe("pr_opened");
    expect(done?.prUrl).toBe("https://github.com/x/y/pull/1");

    const all = await listTasks();
    expect(all.some((t) => t.id === task.id)).toBe(true);
  });

  it("tracks cancellation requests", async () => {
    const task = await createTask({
      installationId: 1,
      owner: "test-owner",
      repo: "toy",
      title: "Manual task",
      prompt: "do something",
      triggeredBy: "vardaan",
      source: "ui",
    });
    expect(await isCancelRequested(task.id)).toBe(false);
    await requestCancel(task.id);
    expect(await isCancelRequested(task.id)).toBe(true);
  });
});
