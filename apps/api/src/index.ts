// Phase 4: the api process. webhooks, REST and SSE — it never runs the agent
// itself (see apps/worker). A webhook handler only has ~10s to answer GitHub,
// so this one does the minimum: verify, decide, save a row, queue a job,
// return. Everything slow happens in the worker, in parallel, off this thread.
//
//   npm run api
import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import SmeeClient from "smee-client";
import { createProviderFromEnv, loadProjectEnv, type AgentEvent } from "@cloud-agent/core";
import { getTask, listTasks, listEvents, createTask, requestCancel, createPrReview, migrate } from "@cloud-agent/db";
import {
  createGitHubApp,
  decideTrigger,
  decidePrReviewTrigger,
  listInstalledRepos,
  loadGitHubAppConfig,
  buildManualTask,
  verifySignature,
  type InstalledRepo,
} from "@cloud-agent/github";
import { enqueueTask, enqueueReview, subscribeTaskEvents } from "@cloud-agent/queue";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const WEB_PUBLIC = path.join(REPO_ROOT, "apps", "web", "public");
loadProjectEnv(path.join(REPO_ROOT, ".env"));
await migrate();

const PORT = Number(process.env.API_PORT ?? 3000);
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const config = loadGitHubAppConfig(process.env, REPO_ROOT);
const app = createGitHubApp(config);
const provider = createProviderFromEnv();
const TASK_AUTHOR = process.env.TASK_AUTHOR ?? "web-ui";

// ---- auth: a single shared password, not real GitHub OAuth (yet) ----------
// Real "Sign in with GitHub" needs the App's OAuth client id/secret, which
// `npm run github:setup` doesn't capture today (see README). For a
// single-operator tool, a shared password behind a session cookie teaches
// the same cookie/session mechanics with far less setup. Swap this for GitHub
// OAuth once the App has a client secret, without changing anything below it.
let ADMIN_PASSWORD = process.env.API_ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  ADMIN_PASSWORD = randomBytes(9).toString("base64url");
  console.log(`No API_ADMIN_PASSWORD set. Generated one for THIS RUN ONLY: ${ADMIN_PASSWORD}`);
  console.log("Set API_ADMIN_PASSWORD in .env to keep a stable password across restarts.");
}
const sessions = new Set<string>(); // lost on restart: that's fine for a dev tool

function isAuthed(req: http.IncomingMessage): boolean {
  const cookie = parseCookies(req.headers.cookie)["session"];
  return !!cookie && sessions.has(cookie);
}

// ---- repo cache: who is this App installed on right now? ------------------
let repoCache: { at: number; repos: InstalledRepo[] } | undefined;
async function getRepos(): Promise<InstalledRepo[]> {
  if (!repoCache || Date.now() - repoCache.at > 30_000) {
    repoCache = { at: Date.now(), repos: await listInstalledRepos(app) };
  }
  return repoCache.repos;
}

// ---- HTTP -------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const segments = url.pathname.split("/").filter(Boolean);

  try {
    // ---- GitHub webhook (public; its own signature IS the authentication) ---
    if (req.method === "POST" && url.pathname === "/webhooks/github") return await handleWebhook(req, send);

    // ---- auth ---------------------------------------------------------------
    if (req.method === "POST" && url.pathname === "/api/login") {
      const body = (await readJson(req)) as { password?: string };
      if (body.password !== ADMIN_PASSWORD) return send(401, { error: "wrong password" });
      const token = randomBytes(24).toString("hex");
      sessions.add(token);
      res.setHeader("set-cookie", `session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 7}`);
      return send(200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/logout") {
      const cookie = parseCookies(req.headers.cookie)["session"];
      if (cookie) sessions.delete(cookie);
      res.setHeader("set-cookie", "session=; HttpOnly; Path=/; Max-Age=0");
      return send(200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/api/session") return send(200, { loggedIn: isAuthed(req) });

    // ---- everything below here needs a session ------------------------------
    if (url.pathname.startsWith("/api/") && !isAuthed(req)) return send(401, { error: "sign in first" });

    if (req.method === "GET" && url.pathname === "/api/repos") return send(200, await getRepos());

    if (req.method === "GET" && url.pathname === "/api/tasks") return send(200, await listTasks(100));

    if (req.method === "POST" && url.pathname === "/api/tasks") {
      const body = (await readJson(req)) as { repoFullName?: string; title?: string; instructions?: string };
      if (!body.repoFullName || !body.instructions?.trim()) return send(400, { error: "repoFullName and instructions are required" });
      const repo = (await getRepos()).find((r) => r.fullName === body.repoFullName);
      if (!repo) return send(400, { error: `the App isn't installed on ${body.repoFullName}` });
      const title = body.title?.trim() || body.instructions.trim().split("\n")[0]!.slice(0, 80);
      const task = await createTask({
        installationId: repo.installationId,
        owner: repo.owner,
        repo: repo.repo,
        title,
        prompt: buildManualTask(body.instructions),
        triggeredBy: TASK_AUTHOR,
        source: "ui",
      });
      await enqueueTask(task.id);
      return send(201, task);
    }

    // /api/tasks/:id, /api/tasks/:id/events, /api/tasks/:id/stream, /api/tasks/:id/cancel
    if (segments[0] === "api" && segments[1] === "tasks" && segments[2]) {
      const id = Number(segments[2]);
      if (!Number.isInteger(id)) return send(404, { error: "not found" });
      const sub = segments[3];

      if (req.method === "GET" && !sub) {
        const task = await getTask(id);
        return task ? send(200, task) : send(404, { error: "no such task" });
      }
      if (req.method === "GET" && sub === "events") {
        const after = Number(url.searchParams.get("after") ?? 0) || 0;
        return send(200, await listEvents(id, after));
      }
      if (req.method === "POST" && sub === "cancel") {
        await requestCancel(id);
        return send(200, { ok: true });
      }
      if (req.method === "GET" && sub === "stream") return await handleStream(id, req, res);
    }

    if (req.method === "GET" && url.pathname === "/health") return send(200, { ok: true });

    // ---- static web UI --------------------------------------------------------
    if (req.method === "GET") return await serveStatic(url.pathname, res);
    send(404, { error: "not found" });
  } catch (err) {
    console.error(err);
    send(500, { error: err instanceof Error ? err.message : String(err) });
  }
});

async function handleWebhook(req: http.IncomingMessage, send: (code: number, body: unknown) => void): Promise<void> {
  let raw: Buffer;
  try {
    raw = await readBody(req);
  } catch {
    return send(413, { error: "body too large" });
  }
  if (!verifySignature(config.webhookSecret, raw, header(req, "x-hub-signature-256"))) {
    log(undefined, `rejected webhook with a bad signature from ${req.socket.remoteAddress}`);
    return send(401, { error: "bad signature" });
  }
  const event = header(req, "x-github-event") ?? "";
  const delivery = header(req, "x-github-delivery") ?? "";
  if (delivery && seenDeliveries.has(delivery)) return send(200, { duplicate: true });
  if (delivery) remember(delivery);

  const payload = JSON.parse(raw.toString("utf8"));
  if (event === "ping") return send(200, { pong: true });
  if (event === "installation" || event === "installation_repositories") {
    repoCache = undefined; // force a re-fetch on the next /api/repos
    return send(200, { ok: true });
  }

  // Phase 5: every pull_request gets reviewed automatically (no opt-in label
  // needed, same as a human reviewer would). Separate from the issue/`/agent`
  // trigger below, and its own queue (apps/worker runs both).
  if (event === "pull_request") {
    const decision = decidePrReviewTrigger(event, payload);
    if ("ignore" in decision) {
      log(undefined, `ignored pull_request.${payload.action ?? ""}: ${decision.ignore}`);
      return send(200, { ignored: decision.ignore });
    }
    const t = decision.trigger;
    // ON CONFLICT DO NOTHING: this exact (pr, head_sha) may already be queued
    // or reviewed (GitHub can redeliver, or fire close-together actions).
    const review = await createPrReview({ installationId: t.installationId, owner: t.owner, repo: t.repo, prNumber: t.prNumber, headSha: t.headSha });
    if (!review) {
      log(undefined, `${t.owner}/${t.repo}#${t.prNumber}: ${t.headSha.slice(0, 7)} already queued/reviewed, skipping`);
      return send(200, { duplicate: true });
    }
    await enqueueReview(review.id);
    log(`review ${review.id}`, `queued review of ${t.owner}/${t.repo}#${t.prNumber} @ ${t.headSha.slice(0, 7)}`);
    return send(202, { queued: true, reviewId: review.id });
  }

  const decision = decideTrigger(event, payload);
  if ("ignore" in decision) {
    log(undefined, `ignored ${event}.${payload.action ?? ""}: ${decision.ignore}`);
    return send(200, { ignored: decision.ignore });
  }
  const t = decision.trigger;
  // Save-and-queue ONLY. The real issue title/body is fetched by the worker,
  // not here, so this handler never makes a GitHub API call of its own.
  const task = await createTask({
    installationId: t.installationId,
    owner: t.owner,
    repo: t.repo,
    issueNumber: t.issueNumber,
    title: `${t.owner}/${t.repo}#${t.issueNumber}`,
    prompt: "(fetching the issue…)",
    extraInstructions: t.extraInstructions,
    triggeredBy: t.triggeredBy,
    source: "webhook",
  });
  await enqueueTask(task.id);
  log(`task ${task.id}`, `queued, triggered by @${t.triggeredBy}`);
  send(202, { queued: true, taskId: task.id });
}

/** Durable backlog (Postgres) first, then live events (Redis pub/sub), same connection the whole time. */
async function handleStream(id: number, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const task = await getTask(id);
  if (!task) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "no such task" }));
    return;
  }
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const startAfter = Number(url.searchParams.get("after") ?? 0) || 0;

  const write = (seq: number, event: unknown) => res.write(`id: ${seq}\ndata: ${JSON.stringify(event)}\n\n`);

  // Subscribe FIRST so nothing published while we read the backlog is lost.
  let replaying = true;
  const buffered: { seq: number; event: AgentEvent }[] = [];
  const unsubscribe = subscribeTaskEvents(id, (msg) => (replaying ? buffered.push(msg) : deliver(msg.seq, msg.event)));

  let lastSeq = startAfter;
  const deliver = (seq: number, event: AgentEvent) => {
    if (seq <= lastSeq) return;
    write(seq, event);
    lastSeq = seq;
    if (event.type === "done") res.end();
  };
  for (const e of await listEvents(id, startAfter)) deliver(e.seq, e.event);
  replaying = false;
  for (const msg of buffered) deliver(msg.seq, msg.event);

  req.on("close", unsubscribe);
}

// ---- static files -----------------------------------------------------------
const CONTENT_TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
async function serveStatic(pathname: string, res: http.ServerResponse): Promise<void> {
  const rel = pathname === "/" ? "index.html" : pathname.slice(1);
  const full = path.join(WEB_PUBLIC, rel);
  if (!full.startsWith(WEB_PUBLIC)) {
    res.writeHead(403);
    res.end();
    return;
  }
  try {
    await stat(full);
  } catch {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  res.writeHead(200, { "content-type": CONTENT_TYPES[path.extname(full)] ?? "application/octet-stream" });
  createReadStream(full).pipe(res);
}

// ---- small helpers ------------------------------------------------------------
const seenDeliveries = new Set<string>();
function remember(delivery: string): void {
  seenDeliveries.add(delivery);
  if (seenDeliveries.size > 1000) seenDeliveries.delete(seenDeliveries.values().next().value!);
}
function header(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}
function parseCookies(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of raw?.split(";") ?? []) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const raw = await readBody(req);
  return raw.length ? JSON.parse(raw.toString("utf8")) : {};
}
function log(tag: string | undefined, line: string): void {
  const prefix = tag === undefined ? "" : `[${tag}] `;
  console.log(`${new Date().toISOString().slice(11, 19)} ${prefix}${line}`);
}

// ---- start --------------------------------------------------------------------
server.listen(PORT, async () => {
  log(undefined, `listening on http://localhost:${PORT} · model ${provider.name}/${provider.model}`);
  const smeeUrl = process.env.SMEE_URL;
  if (smeeUrl && !process.argv.includes("--no-smee")) {
    const smee = new SmeeClient({
      source: smeeUrl,
      target: `http://localhost:${PORT}/webhooks/github`,
      logger: { info: () => {}, error: (...a: unknown[]) => console.error("smee:", ...a) },
    });
    await smee.start();
    log(undefined, `forwarding webhooks from ${smeeUrl}`);
  }
});
