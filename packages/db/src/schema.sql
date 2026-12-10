-- Phase 4: one row per agent run, plus its full event log (event-sourced:
-- every AgentEvent the loop ever yielded, in order, so a browser that
-- refreshes mid-task can replay from seq 0 instead of missing history).
--
-- `CREATE TABLE IF NOT EXISTS` so running this twice (or against a fresh
-- Postgres on every `npm run db:migrate`) is safe.

CREATE TABLE IF NOT EXISTS tasks (
  id               BIGSERIAL PRIMARY KEY,
  installation_id  BIGINT NOT NULL,
  owner            TEXT NOT NULL,
  repo             TEXT NOT NULL,
  -- set for a GitHub issue/label/`/agent` trigger; null for a task started from the web UI
  issue_number     INTEGER,
  title            TEXT NOT NULL,
  -- the exact text given to the agent; for a webhook task this starts as a
  -- placeholder and the worker fills it in once it has fetched the issue
  -- (the webhook handler itself only saves the trigger and queues the job)
  prompt           TEXT NOT NULL,
  -- the `/agent <text>` part of a trigger comment, if any (webhook tasks only)
  extra_instructions TEXT,
  triggered_by     TEXT NOT NULL,
  source           TEXT NOT NULL CHECK (source IN ('webhook', 'ui')),
  status           TEXT NOT NULL DEFAULT 'queued'
                     CHECK (status IN ('queued', 'running', 'pr_opened', 'no_changes', 'agent_failed', 'error', 'aborted')),
  pr_url           TEXT,
  diff             TEXT,
  error            TEXT,
  steps            INTEGER,
  cost_usd         DOUBLE PRECISION,
  cancel_requested BOOLEAN NOT NULL DEFAULT FALSE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at       TIMESTAMPTZ,
  finished_at      TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS tasks_created_at_idx ON tasks (created_at DESC);

CREATE TABLE IF NOT EXISTS task_events (
  task_id    BIGINT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  seq        INTEGER NOT NULL,
  event      JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, seq)
);

-- Phase 5: one row per (pr, head_sha) review attempt. The UNIQUE constraint
-- IS the dedupe: GitHub can redeliver `synchronize` for the same resulting
-- commit, or fire `opened` and `synchronize` close together, and inserting
-- the same (owner, repo, pr_number, head_sha) twice is a conflict apps/api
-- turns into "already queued, skip" rather than two reviews of one commit.
CREATE TABLE IF NOT EXISTS pr_reviews (
  id               BIGSERIAL PRIMARY KEY,
  installation_id  BIGINT NOT NULL,
  owner            TEXT NOT NULL,
  repo             TEXT NOT NULL,
  pr_number        INTEGER NOT NULL,
  head_sha         TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'queued'
                     CHECK (status IN ('queued', 'running', 'posted', 'no_verdict', 'error', 'aborted')),
  verdict          TEXT CHECK (verdict IN ('approve', 'comment', 'request_changes')),
  review_url       TEXT,
  findings_posted  INTEGER,
  findings_dropped INTEGER,
  error            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at      TIMESTAMPTZ,
  UNIQUE (owner, repo, pr_number, head_sha)
);

CREATE INDEX IF NOT EXISTS pr_reviews_pr_idx ON pr_reviews (owner, repo, pr_number, created_at DESC);
