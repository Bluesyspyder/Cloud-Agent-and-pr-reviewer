# Cloud Coding Agent + PR Reviewer: What You Need

This is based on *Cloud Coding Agent + PR Reviewer — Learning & Build Plan* (Nov 19, 2026). It splits the project into three views:

1. **Theory**: the ideas you must understand and be able to explain.
2. **Coding**: the modules, interfaces and code you'll actually write.
3. **Technical**: the tools, accounts, infrastructure and setup you need.

Each phase at the end lists the items from all three views that it needs, so you only learn what the next phase uses.

---

## 1. Theory: concepts to understand

### A. LLM fundamentals (Phase 0, needed for everything)
| Concept | What you must be able to explain |
|---|---|
| Stateless API calls | The model has no memory, so you resend the whole message history on every call. That's why context and cost grow with every step. |
| Messages & roles | system / user / assistant, plus tool_use and tool_result blocks |
| Tokens & pricing | About ¾ of a word per token. You pay for input and output separately, and input dominates in agent loops. |
| Context window | The hard limit on what the model sees in one call. When it fills up you have to trim or summarise. |
| Tool calling | Tools are described as JSON Schema. The model asks for a call, your code runs it, and the result goes back as a message. |
| Streaming | Token-by-token events (message start, content deltas, tool-input deltas, stop) |
| Structured output | Forcing JSON that matches a schema. The reviewer verdict depends on this. |
| Prompt caching | A stable prefix (system prompt + tools) gets cached, so later calls are cheaper and faster |

### B. Agent design (Phases 0–1, 6)
- **The agent loop**: ask the model → run tools → append results → repeat until no tool calls or MAX_STEPS.
- **Harness**: everything around the model (loop, tools, prompts, context handling). The product is the harness.
- **Tool design principles**: small focused tools, clear descriptions, errors the model can act on, editing by exact string replacement instead of rewriting files.
- **Prompt design for coding agents**: role, rules (explore first, make the smallest change, run the tests), stop condition, final summary format.
- **Context engineering**: trimming tool output, compaction at ~70% full, repo maps, loading AGENTS.md / CONTRIBUTING.md.
- **Sub-agents & orchestration**: a fresh context for a focused job that returns a short report. Can run in parallel.
- **Async / background agents**: triggered by events (CI failure) or schedules (cron), with nobody watching.

### C. Isolation & systems (Phase 2)
- Processes, namespaces and cgroups: how Docker isolates processes and caps CPU, memory and PIDs.
- **Container vs microVM**: a container shares the host kernel; a microVM (Firecracker) has its own kernel, which is safer for untrusted code.
- Resource limits, timeouts, egress control, cold start.
- Guaranteed clean-up (`try/finally`), and why the sandbox *is* the security boundary.

### D. Git & GitHub (Phase 3, 5)
- Git internals: branch, commit, push, diff, merge base, checking out a PR head, diff hunks and line numbers.
- **GitHub App auth model**: App private key → sign a JWT (~10 min) → exchange it for an installation token (~1 h).
- App vs OAuth App vs PAT, and why an App is the right choice for a bot.
- Webhooks: events, payloads, **HMAC-SHA256 signature verification**, idempotency (GitHub can redeliver).
- Pull Request Reviews API: one review = verdict + summary + inline comments tied to diff lines.

### E. Backend architecture (Phase 4)
- Why the webhook handler must return in under ~10 s: it saves, queues and returns, and the work runs elsewhere.
- Job queues: at-least-once delivery, retries with backoff, timeouts, concurrency limits, cancellation.
- Pub/sub vs persistent event log. Why you store events **and** publish them (replay on refresh).
- SSE vs WebSocket (SSE is enough for one-way streams).
- Event-sourced task log: sequence numbers, ordering, replay.

### F. Quality, security, cost (Phase 7)
- **Evals**: SWE-bench style (repo commit + issue + hidden test). Pass rate, steps, tokens, cost, time.
- **Precision vs recall** for the reviewer. Precision is your noise score.
- **Prompt injection**: issue text, PR content and repo files are untrusted data.
- Least privilege, secret handling, egress allow-lists, never auto-merge.
- Observability: traces and spans per LLM call and tool call, linked by task id.
- Token budgets and model tiering (cheap model for sub-agents and summaries, strong model for the main loop and verdict).

**Theory checkpoint (Phase 0 done-when):** explain without notes why the loop resends history every call, and why commands must run in a sandbox.

---

## 2. Coding: what you'll write

### Language & style
- **TypeScript on Node** end to end (strict mode). Python is an equally good choice, but pick one language.
- No agent frameworks (no LangChain). Write the loop by hand.
- Async/await, streams, child processes, error handling, timeouts with `AbortController`.

### Suggested monorepo layout
```
/packages
  /agent-core      runAgent(task, workspace, tools) → AsyncIterable<AgentEvent>
  /tools           list_files, read_file, search, edit_file, write_file, bash, delegate
  /sandbox         Sandbox interface + DockerSandbox + E2BSandbox
  /github          app auth, webhook verify, octokit helpers (branch, commit, PR, review)
  /reviewer        diff extraction, checks runner, review prompt, findings filter
  /db              schema + migrations (tasks, task_events, installations, repos)
  /evals           task definitions, runner, scoring, results table
/apps
  /cli             Phase 1 terminal agent
  /api             webhooks, REST, SSE (Next.js or Fastify)
  /worker          BullMQ consumer that runs agent/review jobs
  /web             React/Next.js UI
```

### Core interfaces to design early
```ts
// agent-core
type AgentEvent =
  | { type: "thought"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; output: string; truncated: boolean }
  | { type: "usage"; inputTokens: number; outputTokens: number; costUsd: number }
  | { type: "error"; message: string }
  | { type: "done"; summary: string };

interface Tool {
  name: string;
  description: string;
  inputSchema: JSONSchema;
  run(input: unknown, ctx: { sandbox: Sandbox; signal: AbortSignal }): Promise<string>;
}

// sandbox
interface Sandbox {
  create(opts: { image: string; cpu: number; memMb: number; network: "none" | "allowlist" }): Promise<void>;
  exec(cmd: string, timeoutMs: number): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  destroy(): Promise<void>;
}

// reviewer output (validate with zod)
type Review = {
  verdict: "approve" | "request_changes";
  summary: string; // ≤ 2 sentences
  findings: { file: string; line: number; severity: "high" | "medium" | "low";
              confidence: number; message: string; suggested_fix?: string }[];
};
```

### Coding skills by area
| Area | What you'll write | Key libraries |
|---|---|---|
| Agent loop | Loop with MAX_STEPS, tool dispatch, usage/cost accounting, JSON run logs | `@anthropic-ai/sdk` or `openai` |
| Tools | Path-safe file ops, exact-once `edit_file`, ripgrep wrapper, `bash` with 120 s timeout + output truncation (last ~10k chars) | `execa`, `zod` |
| Sandbox | Docker impl (create/exec/destroy, limits), hosted impl behind same interface, env switch | `dockerode`, `e2b` |
| GitHub | JWT signing, installation token cache, HMAC verify (constant-time compare), clone with token, branch/commit/push, open PR, comments, reviews | `@octokit/app`, `@octokit/webhooks`, `@octokit/rest` |
| Backend | Webhook route → insert task → enqueue → 200. Worker consumer. Event writer + Redis publish. SSE endpoint with replay. | `fastify`/Next.js, `bullmq`, `ioredis`, `pg`/`drizzle`/`prisma` |
| UI | GitHub sign-in, repo list, New Task form, task list, live log (EventSource), diff viewer, Cancel button | React/Next.js, `react-diff-view` or similar |
| Reviewer | PR checkout, diff parsing (map findings to diff lines), checks runner, structured output, confidence/diff-line filter, dedupe on `synchronize`, fix loop capped at 2 rounds | `parse-diff` |
| Context eng. | Output trimming (head + tail + "N lines removed"), compaction, repo map generator, `delegate` tool | — |
| Evals | Task fixtures, runner across sandboxes, scoring, results table/chart | — |
| Observability | Spans around LLM and tool calls, cost metrics, dashboard | `@opentelemetry/*` or `langfuse` |

### Testing your own code
- Unit tests for tools (edit_file edge cases, truncation, path traversal), HMAC verify, diff-line mapping, findings filter.
- A **toy repo with 3–4 planted bugs + failing tests**. This is your first integration test and your first eval.
- Record and replay LLM responses (fixtures) so you can test the loop without spending tokens.
- Test framework: `vitest`.

---

## 3. Technical: tools, accounts and infrastructure

### Local machine setup (Windows)
- [ ] **Node.js LTS** + `pnpm` (workspaces for the monorepo)
- [ ] **Git** (with a properly configured `user.name`/`user.email`)
- [ ] **WSL2 + Docker Desktop**. You need Linux containers for the sandbox.
- [ ] **ripgrep** (`rg`) in the sandbox base image (and locally for the CLI phase)
- [ ] **VS Code** + ESLint/Prettier, TypeScript strict
- [ ] **Postgres + Redis** locally via `docker compose`
- [ ] **smee.io** client or **ngrok** to forward webhooks to your laptop

### Accounts & keys
| Need | Purpose | Phase |
|---|---|---|
| LLM API key (Anthropic or OpenAI) + spending limit set | Agent + reviewer | 0 |
| GitHub account + **a personal test repo** | Install target for the App | 3 |
| **GitHub App** (Contents R/W, Issues R/W, Pull requests R/W, Metadata R; events: Issues, Issue comment, Pull request, later Check run / Workflow run) | Bot identity | 3 |
| GitHub OAuth (for "Sign in with GitHub" in the UI) | Web auth | 4 |
| Hosted sandbox account (E2B / Modal / Daytona) | Production sandboxes | 2 |
| Hosting (Railway / Fly.io / VPS) + managed Postgres + Redis | Deploy | 4 |
| Langfuse (cloud or self-hosted) | Tracing | 7 |
| Secrets manager (provider's secrets, Doppler, or cloud KMS) | Private key + API keys | 7 |

### Infrastructure components
```
GitHub ──webhook──▶ API (verify HMAC → save task → enqueue → 200)
                       │                         ▲ SSE (replay + live)
                       ▼                         │
                 Redis (BullMQ queue + pub/sub) ─┘
                       │
                       ▼
                  Worker ──▶ Sandbox (clone, tools, tests) ──▶ GitHub (push, PR, review)
                       │
                       ▼
                  Postgres (installations, repos, tasks, task_events)
```

### Sandbox specification
- Base image: Ubuntu + git + Node + Python + build-essential + ripgrep
- Limits: 2 CPU, 4 GB RAM, `--pids-limit`, 120 s per command, 30 min per task
- Network: `none` in early tests. Later an **egress allow-list** (npm/PyPI registries + github.com only).
- Always destroyed in `finally`. Never mount host dirs. Never put your secrets inside it (only the short-lived installation token, used for cloning and pushing).

### Database schema (minimum)
- `installations(id, github_installation_id, account_login, created_at)`
- `repos(id, installation_id, full_name, default_branch)`
- `tasks(id, repo_id, source[issue|ui|review|ci], status, prompt, branch, pr_url, cost_usd, tokens, round, created_at, started_at, finished_at)`
- `task_events(task_id, seq, type, payload jsonb, created_at)` with primary key `(task_id, seq)`

### Budget (rough)
- LLM: a few dollars per day while developing. Set a hard monthly cap on your provider account.
- Hosted sandboxes: there's usually a free tier or credits. Use local Docker for most development.
- Hosting: about $5–20/month for small api + worker + managed Postgres/Redis.

---

## 4. Phase-by-phase checklist

| Phase | Weeks | Theory | Coding | Technical | Done when |
|---|---|---|---|---|---|
| **0 Core concepts** | 1 | 1A all, 1B loop, 1C/1D overview | API call printing usage. `get_time` tool. 30-line loop with `bash`. | Node, LLM key | You can explain history resending and why a sandbox is needed |
| **1 Local CLI agent** | 2–3 | Tool design, prompt design, exact-replace edits | `agent-core` + 6 tools, y/n confirm, step printing, JSON run logs | ripgrep, toy buggy repo | Fixes a failing `cart.test.ts` and stops by itself |
| **2 Sandbox** | 4–5 | Containers vs microVMs, limits, egress | `Sandbox` interface, Docker impl, E2B impl, try/finally | WSL2 + Docker, base image, E2B account | Phase 1 test passes fully inside a sandbox |
| **3 GitHub App** | 6–7 | App auth (JWT → token), webhooks, HMAC | Webhook server, verify, label + `/agent` triggers, clone/branch/push/PR, issue comments | GitHub App, test repo, smee/ngrok | Labelling an issue produces a linked PR |
| **4 Backend + UI** | 8–10 | Queues, retries, SSE, event replay | api/worker split, schema, event emit + pub/sub, SSE, UI pages, cancel, limits, cost cap | Postgres, Redis, BullMQ, hosting, GitHub OAuth | Start a task in the browser, watch it live, get a PR + diff |
| **5 PR reviewer** | 11–12 | PR events, Reviews API, structured output | Checkout + diff, checks runner, read-only tools, JSON verdict, filter, post review, dedupe, fix loop (≤2) | Pull request webhook events | Planted bug → 1 accurate comment. Clean PR → short approve. |
| **6 Context / sub-agents / async** | 13+ | Compaction, repo maps, caching, orchestration | Trimming, compaction, repo map, AGENTS.md loading, `delegate`, CI-failure trigger, cron, triage | check_run/workflow_run events, Slack/email | Finishes a task that needs more than one context window. CI failure → fix PR. |
| **7 Evals / obs / security / cost** | 10–14 (parallel) | Evals, precision/recall, injection, least privilege | Eval runner + 20–30 tasks, reviewer eval (20 bugged + 10 clean PRs), tracing, dashboard, budgets | Langfuse/OTel, secrets manager, egress rules | "v3 solves X/25 at $Y each; reviewer precision Z%" |

**Minimum demo-able version:** Phases 0–5. Phases 6–7 are what make it stand out.

---

## 5. Reading list (by phase)
- **0–1:** your LLM provider's docs on messages, tool use, streaming and prompt caching. The Pi coding agent source (under 1k lines). Skim the OpenAI Codex CLI repo.
- **2:** Docker docs (run limits, networking). Firecracker overview. E2B docs + its open-source repo.
- **3:** GitHub docs: About GitHub Apps, authenticating as an App/installation, validating webhook deliveries.
- **4:** BullMQ docs (retries, concurrency, cancellation). MDN on Server-Sent Events.
- **5:** GitHub Pull Request Reviews API. CodeRabbit / Greptile engineering blogs.
- **6:** LangChain posts on context engineering and long-running agents.
- **7:** SWE-bench paper + repo. Langfuse / OpenTelemetry docs. OWASP notes on prompt injection.

## 6. Portfolio deliverables
- Open-source repo with a README: architecture diagram, 2-minute demo video, eval numbers.
- One blog post per hard problem (e.g. reviewer noise reduction, safe sandboxing).
- A month of real use on your own side projects, with links to the PRs it opened and reviewed.
