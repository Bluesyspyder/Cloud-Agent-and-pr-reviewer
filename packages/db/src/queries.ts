import type { AgentEvent } from "@cloud-agent/core";
import { getPool } from "./client.ts";

export type TaskSource = "webhook" | "ui";
export type TaskStatus = "queued" | "running" | "pr_opened" | "no_changes" | "agent_failed" | "error" | "aborted";

export interface Task {
  id: number;
  installationId: number;
  owner: string;
  repo: string;
  issueNumber: number | null;
  title: string;
  prompt: string;
  extraInstructions: string | null;
  triggeredBy: string;
  source: TaskSource;
  status: TaskStatus;
  prUrl: string | null;
  diff: string | null;
  error: string | null;
  steps: number | null;
  costUsd: number | null;
  cancelRequested: boolean;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

export interface NewTask {
  installationId: number;
  owner: string;
  repo: string;
  issueNumber?: number;
  title: string;
  prompt: string;
  extraInstructions?: string;
  triggeredBy: string;
  source: TaskSource;
}

export async function createTask(input: NewTask): Promise<Task> {
  const { rows } = await getPool().query(
    `INSERT INTO tasks (installation_id, owner, repo, issue_number, title, prompt, extra_instructions, triggered_by, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [
      input.installationId,
      input.owner,
      input.repo,
      input.issueNumber ?? null,
      input.title,
      input.prompt,
      input.extraInstructions ?? null,
      input.triggeredBy,
      input.source,
    ],
  );
  return toTask(rows[0]);
}

/** The worker calls this once it has fetched the real issue, replacing the placeholder saved at webhook time. */
export async function updateTaskPrompt(id: number, fields: { title: string; prompt: string }): Promise<void> {
  await getPool().query("UPDATE tasks SET title = $2, prompt = $3 WHERE id = $1", [id, fields.title, fields.prompt]);
}

export async function getTask(id: number): Promise<Task | undefined> {
  const { rows } = await getPool().query("SELECT * FROM tasks WHERE id = $1", [id]);
  return rows[0] ? toTask(rows[0]) : undefined;
}

export async function listTasks(limit = 50): Promise<Task[]> {
  const { rows } = await getPool().query("SELECT * FROM tasks ORDER BY created_at DESC LIMIT $1", [limit]);
  return rows.map(toTask);
}

export async function markRunning(id: number): Promise<void> {
  await getPool().query("UPDATE tasks SET status = 'running', started_at = now() WHERE id = $1", [id]);
}

export async function finishTask(
  id: number,
  fields: { status: TaskStatus; prUrl?: string; diff?: string; error?: string; steps?: number; costUsd?: number },
): Promise<void> {
  await getPool().query(
    `UPDATE tasks SET status = $2, pr_url = $3, diff = $4, error = $5, steps = $6, cost_usd = $7, finished_at = now()
     WHERE id = $1`,
    [id, fields.status, fields.prUrl ?? null, fields.diff ?? null, fields.error ?? null, fields.steps ?? null, fields.costUsd ?? null],
  );
}

/** Set by the API when the user clicks Cancel; the worker polls this. */
export async function requestCancel(id: number): Promise<void> {
  await getPool().query("UPDATE tasks SET cancel_requested = TRUE WHERE id = $1", [id]);
}

export async function isCancelRequested(id: number): Promise<boolean> {
  const { rows } = await getPool().query("SELECT cancel_requested FROM tasks WHERE id = $1", [id]);
  return rows[0]?.cancel_requested === true;
}

/**
 * Append one event, assigning it the next sequence number for this task.
 * Safe without extra locking because each task has exactly one BullMQ job,
 * so only one worker ever appends to a given task's events.
 */
export async function appendEvent(taskId: number, event: AgentEvent): Promise<number> {
  const { rows } = await getPool().query(
    `INSERT INTO task_events (task_id, seq, event)
     SELECT $1, COALESCE(MAX(seq), 0) + 1, $2::jsonb FROM task_events WHERE task_id = $1
     RETURNING seq`,
    [taskId, JSON.stringify(event)],
  );
  return rows[0].seq;
}

export interface StoredEvent {
  seq: number;
  event: AgentEvent;
  createdAt: Date;
}

export async function listEvents(taskId: number, afterSeq = 0): Promise<StoredEvent[]> {
  const { rows } = await getPool().query(
    "SELECT seq, event, created_at FROM task_events WHERE task_id = $1 AND seq > $2 ORDER BY seq",
    [taskId, afterSeq],
  );
  return rows.map((r) => ({ seq: r.seq, event: r.event, createdAt: r.created_at }));
}

function toTask(row: Record<string, unknown>): Task {
  return {
    id: Number(row.id),
    installationId: Number(row.installation_id),
    owner: row.owner as string,
    repo: row.repo as string,
    issueNumber: row.issue_number === null ? null : Number(row.issue_number),
    title: row.title as string,
    prompt: row.prompt as string,
    extraInstructions: row.extra_instructions as string | null,
    triggeredBy: row.triggered_by as string,
    source: row.source as TaskSource,
    status: row.status as TaskStatus,
    prUrl: row.pr_url as string | null,
    diff: row.diff as string | null,
    error: row.error as string | null,
    steps: row.steps === null ? null : Number(row.steps),
    costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
    cancelRequested: row.cancel_requested as boolean,
    createdAt: row.created_at as Date,
    startedAt: row.started_at as Date | null,
    finishedAt: row.finished_at as Date | null,
  };
}
