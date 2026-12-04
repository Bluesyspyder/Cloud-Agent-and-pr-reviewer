# Cloud Coding Agent + PR Reviewer

A hand-built coding agent that will grow into a cloud agent (issue in → PR out) and a PR reviewer. See [PROJECT_PLAN.md](PROJECT_PLAN.md) for the full plan. This repo currently covers **Phase 0** (core concepts), **Phase 1** (a CLI coding agent), **Phase 2** (running the agent's tools in a Docker sandbox) and **Phase 3** (a GitHub App: label an issue, get a pull request).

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
apps/server/            webhook server (npm run server) + GitHub App setup (npm run github:setup)
apps/cli/               terminal UI: prints events, asks approval, writes run logs
fixtures/toy-shop/      tiny repo with 4 planted bugs (answer key: fixtures/BUGS.md)
scripts/reset-toy.mjs   fresh copy of the toy repo in .scratch/
```

### How the pieces fit

- **`runAgent(options)`** ([loop.ts](packages/agent-core/src/loop.ts)) is an async generator, and it doesn't know which model it's talking to. It yields events (`turn_start`, `thinking_delta`, `text_delta`, `tool_call`, `tool_result`, `usage`, `retry`), and the last one is always `done` with the result. The CLI prints them. In Phase 4 the worker will store them in Postgres and stream them to the browser instead.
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

## Next: Phase 4 (backend, queue, web UI)

1. Split into `api` (webhooks, REST, SSE) and `worker` (runs tasks) processes, with Postgres (`tasks`, `task_events`) and Redis + BullMQ.
2. The worker stores every agent event and publishes it. The browser watches a task live over Server-Sent Events.
3. Web UI: sign in with GitHub, a repo list, "New task", a task list, and a live log and diff per task. Add cancel, per-user concurrency limits and cost caps.
