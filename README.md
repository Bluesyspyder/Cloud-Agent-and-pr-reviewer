# Cloud Coding Agent + PR Reviewer

A hand-built coding agent that will grow into a cloud agent (issue in → PR out) and a PR reviewer. See [PROJECT_PLAN.md](PROJECT_PLAN.md) for the full plan. This repo currently covers **Phase 0** (core concepts), **Phase 1** (a CLI coding agent), **Phase 2** (running the agent's tools in a Docker sandbox), **Phase 3** (a GitHub App: label an issue, get a pull request) and **Phase 4** (a Postgres + Redis/BullMQ backend split into `api` and `worker`, with a web UI: start a task, watch it live, get a PR + diff).

## Setup

Requirements: Node 22.18+ (you have 24), Git for Windows (the local agent runs shell commands in Git Bash), optionally ripgrep (`rg`), and Docker Desktop for the sandbox.

```bash
npm install
```

```bash
cp .env.example .env
```

Then choose a model provider in `.env`:

- **Gemini (free tier):** get a key at https://aistudio.google.com/apikey, then set `AGENT_PROVIDER=gemini` and `GEMINI_API_KEY=...`. Free-tier models are sometimes busy (503) or rate-limited (429); the provider waits and retries. If a model keeps failing, switch with `AGENT_MODEL`, for example `gemini-3-flash-preview`.
- **Claude (paid):** get a key at https://console.anthropic.com, then set `AGENT_PROVIDER=anthropic` and `ANTHROPIC_API_KEY=...`, and set a monthly spend limit in the Console.

`.env` takes priority over variables inherited from whatever launched the program, such as an IDE or the Claude desktop app. See [env.ts](packages/agent-core/src/env.ts).

## Phase 0: the four core ideas (week 1)

Run each one, read the file, and change things to see what happens. These four scripts call the Claude API directly, so they need an Anthropic key. With only a Gemini key, read through them and run the agent instead.

| Script | Idea | What to notice |
|---|---|---|
| `npm run phase0:first-call` | An API call | The model forgets everything between calls unless you resend the history. Token usage is reported on every reply. |
| `npm run phase0:tool-calling` | Tool calling | The model never runs tools. It asks *you* to, with a `tool_use` block, and you reply with a `tool_result`. |
| `npm run phase0:mini-loop` | The agent loop | ~30 lines: call the model, run its tool calls, repeat until it stops calling tools. Asks before every command. |
| `npm run phase0:streaming` | Streaming | The event sequence (`content_block_delta`, `thinking_delta`, `text_delta`...) that the live UI in Phase 4 will use. |

**Done when:** you can explain, without notes, why the loop resends the whole history on every call, and why the agent's commands must run in a sandbox.

## Phase 1: the CLI agent (weeks 2–3)

Run it on the toy repo first. This copies `fixtures/toy-shop` to `.scratch/toy-shop` and asks the agent to make `test/cart.test.ts` pass:

```bash
npm run toy
```

See what the agent changed, and compare with the answer key in [fixtures/BUGS.md](fixtures/BUGS.md):

```bash
git -C .scratch/toy-shop diff
```

Run it on any repo:

```bash
npm run agent -- --workspace ../some-repo "Fix the bug described in issue #12: ..."
```

The CLI asks `y/N` before each shell command, because `bash` runs on your real machine. File tools can't leave the workspace folder, but shell commands can. Ctrl+C stops after the current step. Every run is saved to `runs/<timestamp>.json` with the full conversation, token usage and cost. You'll reuse these logs for evals.

**Done when:** given "make the failing test in cart.test.ts pass", it finds the bugs, fixes them, runs the tests, and stops by itself. Then try a real open-source repo with a "good first issue".

## Layout

```
phase0/                 four standalone learning scripts
packages/agent-core/    runAgent(): the loop, events, prompt, pricing
packages/tools/         list_files, read_file, search, edit_file, write_file, bash + LocalWorkspace
packages/sandbox/       DockerWorkspace + the sandbox image (docker/Dockerfile)
packages/github/        webhook signatures, triggers, issue prompt, App auth, issue -> PR task
packages/db/            Postgres schema (tasks, task_events), queries, migration
packages/queue/         BullMQ queue + Redis pub/sub event bus
apps/server/            Phase 3: one process, webhook -> runs the agent in-process
apps/api/                Phase 4: webhooks, REST, SSE (npm run api) -- never runs the agent itself
apps/worker/            Phase 4: BullMQ consumer that actually runs tasks (npm run worker)
apps/web/public/        Phase 4's web UI: plain HTML/CSS/JS served by apps/api
apps/cli/               terminal UI: prints events, asks approval, writes run logs
fixtures/toy-shop/      tiny repo with 4 planted bugs (answer key: fixtures/BUGS.md)
scripts/reset-toy.mjs   fresh copy of the toy repo in .scratch/
```

### How the pieces fit

- **`runAgent(options)`** ([loop.ts](packages/agent-core/src/loop.ts)) is an async generator, and it doesn't know which model it's talking to. It yields events (`turn_start`, `thinking_delta`, `text_delta`, `tool_call`, `tool_result`, `usage`, `retry`), and the last one is always `done` with the result. The CLI prints them; Phase 4's worker stores them in Postgres and streams them to the browser instead -- same events, two different consumers.
- **Tools** ([file-tools.ts](packages/tools/src/file-tools.ts), [bash.ts](packages/tools/src/bash.ts)) are a Zod schema plus a `run` function. The schema is converted to JSON Schema for the API, and the same schema validates the model's input before `run` is called.
- **`Workspace`** ([types.ts](packages/agent-core/src/types.ts)) is the only way tools reach files and processes. Today that's `LocalWorkspace`, a folder on disk. In Phase 2 you'll write `DockerWorkspace` with the same methods, and nothing else changes.

### Model providers

The loop talks to models only through a small interface ([provider.ts](packages/agent-core/src/provider.ts)): start a conversation, then call `next()` (stream one reply) and `addToolResults()`. Each provider keeps the history in its **own** format, because both providers attach data to their replies that has to be sent back exactly: Claude's thinking blocks and Gemini's thought signatures.

| | Gemini ([gemini.ts](packages/agent-core/src/providers/gemini.ts)) | Claude ([anthropic.ts](packages/agent-core/src/providers/anthropic.ts)) |
|---|---|---|
| SDK | `@google/genai` (v1beta API) | `@anthropic-ai/sdk` (beta namespace) |
| Default model | `gemini-3.8-flash` (`AGENT_MODEL` to change) | `claude-opus-5-5` |
| Thinking | thought summaries shown | adaptive thinking, summaries shown, `AGENT_EFFORT` |
| Busy / rate-limited | waits 5s / 15s / 30s / 60s, or the server's `retryDelay`; a turn times out after 3 minutes | the SDK retries twice |
| Cost tracking | reported as $0 (free tier) | estimated from token usage |
| Extras | | prompt caching, refusal fallback (`fallbacks: "default"`) |

Limits for both: `AGENT_MAX_STEPS` (default 50) and `AGENT_MAX_COST_USD`.

## Checks

```bash
npm run typecheck
```

```bash
npm test
```

The tests use a fake model, so they need no API key and cost nothing. [loop.test.ts](packages/agent-core/test/loop.test.ts) shows how to script model replies, which is useful when you change the loop.

## Phase 2: the sandbox (weeks 4–5)

The agent loop still runs in your Node process, but every tool now acts inside a throwaway Docker container. That one change is what makes it safe to run for other people later.

Build the image once:

```bash
npm run sandbox:build
```

Then run the toy task in the sandbox:

```bash
npm run toy:sandbox
```

Or run it on any repo:

```bash
npm run agent -- --sandbox docker --workspace ../some-repo "Fix ..."
```

What happens:

1. `DockerWorkspace.create()` starts a container from `cloud-agent-sandbox:latest`.
2. Your repo is **copied** in (`docker cp`). A baseline git commit is made if it isn't a repo.
3. The agent runs with the same tools as before. There are no y/N prompts, because the container is the safety boundary.
4. The changes come back as `runs/<timestamp>.patch`. Your folder is never touched, so you review the patch and apply it yourself (`git apply`).
5. The container is removed in a `finally`, even on errors or Ctrl+C.

Isolation ([docker.ts](packages/sandbox/src/docker.ts)), each item checked by [docker.test.ts](packages/sandbox/test/docker.test.ts):

| Limit | Setting |
|---|---|
| User | unprivileged `node`, all Linux capabilities dropped (except CHOWN, used once to hand over the repo), `no-new-privileges` |
| Resources | 2 CPUs, 4 GB RAM (no extra swap), 512 processes, and `--init` to clean up killed processes |
| Network | none (`--network none`): nothing can be downloaded or sent out |
| Secrets | none of your environment variables are passed in |
| Time | 120 s per command (killed *inside* the container with `timeout`), plus the step and cost caps |

Known limits: with no network, `npm install` fails inside the sandbox. An allow-list for package registries and GitHub is a Phase 7 item. Containers also share the host kernel. For truly untrusted code at scale you'd use microVMs (Firecracker, e.g. via a hosted sandbox like E2B), which can implement the same `Workspace` interface.

## Phase 3: GitHub App, issue in → PR out (weeks 6–7)

```
label "agent" on an issue ──webhook──▶ smee.io ──▶ npm run server ──▶ verify HMAC ──▶ 202
                                                                         │
        comment "Working on it" ◀── sandbox: clone (network on) → network OFF → agent
                                                                         │
        comment "✅ Opened PR"  ◀── network on → commit + push agent/issue-N → open PR "Closes #N"
```

### One-time setup

1. **Make a test repo** on GitHub, for example `toy-shop`, and push the toy repo to it:
   ```bash
   cp -r fixtures/toy-shop ../toy-shop
   ```
   Then, inside `../toy-shop`: `git init -b main`, `git add .`, `git commit -m "toy shop"`, then add your GitHub repo as `origin` and push.
2. **Create the GitHub App:**
   ```bash
   npm run github:setup
   ```
   Open http://localhost:3001 and click the button. GitHub shows you the App (permissions: contents, issues and pull requests read/write, metadata read) before creating it. The id and webhook secret go to `.env`, and the private key goes to `.secrets/github-app.pem`. Both are git-ignored.
3. **Install the App** using the link the setup page shows. Choose "Only select repositories" and pick the test repo.

### Run it

```bash
npm run server
```

On GitHub, open an issue (for example "Cart tests fail: same item added twice shows two lines, and discounts are wrong") and add the label `agent`, or comment `/agent` with optional extra instructions. The server log shows each step, a status comment on the issue is updated as it goes, and a PR appears on branch `agent/issue-N`.

### Security decisions ([packages/github](packages/github/src))

- **Webhook signatures** ([signature.ts](packages/github/src/signature.ts)): HMAC-SHA256 over the *raw* body, compared in constant time. Anything unsigned gets a 401 before it's even parsed.
- **Who can trigger** ([events.ts](packages/github/src/events.ts)): the label (which needs triage access), or `/agent` from the owner, org members or collaborators only. Bots and pull requests are ignored, and duplicate deliveries are dropped.
- **Untrusted issue text** ([prompt.ts](packages/github/src/prompt.ts)): wrapped in tags and labelled as data, with tag break-outs neutralised.
- **Network only for git** ([issue-task.ts](packages/github/src/issue-task.ts)): the sandbox clones, then is **disconnected** while the agent works, and reconnected only to push.
- **Tokens never reach the agent** ([git.ts](packages/github/src/git.ts)): installation tokens last about 1 hour and are passed to `git` as an env var and HTTP header. They're never in the URL, `.git/config`, or anything the agent can read.
- **Never merges:** the agent pushes only to its own `agent/issue-N` branch and opens a PR. A person reviews it.

Tasks currently run one at a time inside the server process. That's fine for one repo. Phase 4 moves them to a Redis + BullMQ queue and a separate worker.

## Phase 4: backend, queue, web UI (weeks 8–10)

Phase 3's server does everything in one process: verify the webhook, run the
agent, comment. That's fine for one repo, but it can't show you a task while
it runs, survive a restart mid-task, or run more than one task at a time.
Phase 4 splits it in two:

```
browser ──login──▶ apps/api ──REST──▶ Postgres (tasks, task_events)
   ▲                   │                      ▲
   │ SSE                enqueue (BullMQ)       │ append every event
   └── apps/api ◀── Redis pub/sub ◀── apps/worker ──▶ sandbox ──▶ GitHub
                                      (the ONLY process that runs the agent)
```

- **`apps/api`** ([index.ts](apps/api/src/index.ts)) answers GitHub and the browser. Its webhook handler does the *minimum*: verify the signature, decide whether to trigger, save one row, queue one job, return. It never fetches the issue body or touches a sandbox -- that's the lesson from [PROJECT_PLAN.md](PROJECT_PLAN.md)'s backend-architecture notes: a webhook handler that does real work risks missing GitHub's ~10s timeout.
- **`apps/worker`** ([index.ts](apps/worker/src/index.ts)) is a BullMQ `Worker` that does everything slow: fetches the issue (for a webhook task), runs the sandboxed agent, pushes the branch, opens the PR. It calls `onEvent` for every `AgentEvent` the loop yields, which [appendEvent](packages/db/src/queries.ts) stores (with an incrementing `seq`, so the log replays in order) and `publishTaskEvent` fans out over Redis for anyone watching live.
- **Event-sourced + pub/sub, not one or the other:** Postgres is the durable log (a browser tab that opens after the task finished still sees the whole thing); Redis pub/sub is only for *new* events reaching tabs that are open *right now*. `GET /api/tasks/:id/stream` reads the backlog first, then forwards live events on the same connection -- a refresh never loses history.
- **Cancel:** the browser's Cancel button sets `cancel_requested` on the row; the worker polls it every 1.5s and aborts an `AbortSignal` that `runAgent` already understood in Phase 1 (it was built for Ctrl+C).
- **Concurrency and cost:** `AGENT_CONCURRENCY` limits how many tasks one worker process runs at once (BullMQ's `Worker` option); `AGENT_MAX_COST_USD` still caps a single run, as before. True *per-user* limits don't mean much yet -- see the auth note below.

### One-time setup

```bash
npm run db:up      # Postgres in Docker, localhost:55432
npm run redis:up   # Redis in Docker, localhost:6379
npm run db:migrate # creates the tasks / task_events tables
```

`DATABASE_URL` and `REDIS_URL` both default to those local containers; point
either at a hosted service (Supabase, Railway, Upstash, ...) to persist tasks
beyond your laptop. Set `API_ADMIN_PASSWORD` in `.env`, or let the api process
generate one each run and print it to its console.

### Run it

```bash
npm run worker   # one terminal
npm run api      # another terminal
```

Open **http://localhost:3000**, sign in, and either label an issue `agent` on
a repo the GitHub App is installed on (same as Phase 3), or click **+ New
task** to type an instruction straight into the browser. Watch the live log,
then the diff and PR link once it's done.

Phase 3's `npm run server` and Phase 4's `npm run api` + `npm run worker` are
**alternatives**, not a pair -- both default to port 3000 and both read the
same `SMEE_URL`, so running both at once double-processes every webhook.

### A scope decision: no real "Sign in with GitHub" yet

The plan calls for GitHub OAuth sign-in. That needs the App's **client id and
secret**, which GitHub only shows once, at creation -- and `github:setup`'s
manifest flow didn't save them (see [setup.ts](apps/server/src/setup.ts)).
For a tool with exactly one operator, a password behind a session cookie
teaches the same mechanism (cookies, sessions, an auth gate in front of REST
*and* SSE) for far less setup. To switch to real GitHub OAuth later: add
`client_id`/`client_secret` to what `setup.ts` saves (GitHub's manifest
conversion response already includes them), then swap `/api/login`'s password
check for the standard `/login/oauth/authorize` redirect -- nothing else in
`apps/api` needs to change, since everything downstream only checks "is there
a valid session cookie".

## Next: Phase 5 (PR reviewer)

1. React to `pull_request` webhook events (opened, synchronize) the same way Phase 3 reacts to issues.
2. Checkout the PR's diff, run checks (lint/tests) read-only, and ask the model for a structured verdict (summary + inline comments tied to diff lines).
3. Post it with the Pull Request Reviews API; dedupe so re-pushing doesn't repeat old comments; filter low-confidence findings (precision over recall).
