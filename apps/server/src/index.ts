// Phase 3: the webhook server. Issue in, PR out.
//
//   npm run server
//
// GitHub -> (smee.io in development) -> POST /webhooks/github
//   1. verify the HMAC signature on the raw body; reject anything else
//   2. decide whether this event should start a task (label `agent` / `/agent`)
//   3. reply 202 right away, and run the task in the background
//
// GitHub gives a webhook ~10 seconds to answer, and an agent run takes
// minutes, so the request handler NEVER runs the agent itself. For now tasks
// run one at a time in this process; Phase 4 moves them to a real job queue
// (Redis + BullMQ) and a separate worker process.
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import SmeeClient from "smee-client";
import { createProviderFromEnv, loadProjectEnv } from "@cloud-agent/core";
import {
  createGitHubApp,
  decideTrigger,
  loadGitHubAppConfig,
  runIssueTask,
  verifySignature,
  type IssueTrigger,
} from "@cloud-agent/github";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
loadProjectEnv(path.join(REPO_ROOT, ".env"));

const PORT = Number(process.env.PORT ?? 3000);
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const config = loadGitHubAppConfig(process.env, REPO_ROOT);
const app = createGitHubApp(config);
const provider = createProviderFromEnv();

// ---- tiny in-process queue (replaced by BullMQ in Phase 4) ------------------
let queue: Promise<unknown> = Promise.resolve();
let pending = 0;
const running = new Set<string>();

function enqueue(trigger: IssueTrigger) {
  const key = `${trigger.owner}/${trigger.repo}#${trigger.issueNumber}`;
  if (running.has(key)) return log(`[${key}] already queued or running, ignoring duplicate trigger`);
  running.add(key);
  pending++;
  log(`[${key}] queued (${pending} in queue), triggered by @${trigger.triggeredBy}`);
  queue = queue.then(async () => {
    try {
      const outcome = await runIssueTask(trigger, { app, provider, runsDir: path.join(REPO_ROOT, "runs"), log });
      log(`[${key}] done: ${outcome.status}${outcome.prUrl ? ` ${outcome.prUrl}` : ""}${outcome.detail ? ` (${outcome.detail})` : ""}`);
    } catch (err) {
      log(`[${key}] crashed: ${err instanceof Error ? err.stack : String(err)}`);
    } finally {
      running.delete(key);
      pending--;
    }
  });
}

// ---- HTTP ------------------------------------------------------------------
/** GitHub may deliver the same event twice; remember recent delivery ids. */
const seenDeliveries = new Set<string>();

const server = http.createServer(async (req, res) => {
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  if (req.method === "GET" && req.url === "/health") return send(200, { ok: true, pending });
  if (req.method !== "POST" || req.url?.split("?")[0] !== "/webhooks/github") return send(404, { error: "not found" });

  let raw: Buffer;
  try {
    raw = await readBody(req);
  } catch {
    return send(413, { error: "body too large" });
  }

  // 1. Authenticity first. Nothing in the body is trusted until this passes.
  if (!verifySignature(config.webhookSecret, raw, header(req, "x-hub-signature-256"))) {
    log(`rejected webhook with a bad signature from ${req.socket.remoteAddress}`);
    return send(401, { error: "bad signature" });
  }

  const event = header(req, "x-github-event") ?? "";
  const delivery = header(req, "x-github-delivery") ?? "";
  if (delivery && seenDeliveries.has(delivery)) return send(200, { duplicate: true });
  if (delivery) remember(delivery);

  const payload = JSON.parse(raw.toString("utf8"));
  if (event === "ping") {
    log(`ping from GitHub App ${payload.hook?.app_id ?? ""}: "${payload.zen ?? ""}"`);
    return send(200, { pong: true });
  }
  if (event === "installation" || event === "installation_repositories") {
    const repos = (payload.repositories ?? payload.repositories_added ?? []).map((r: { full_name: string }) => r.full_name);
    log(`installation ${payload.action}: ${repos.join(", ") || "(no repos listed)"}`);
    return send(200, { ok: true });
  }

  // 2. Is this a trigger?
  const decision = decideTrigger(event, payload);
  if ("ignore" in decision) {
    log(`ignored ${event}.${payload.action ?? ""}: ${decision.ignore}`);
    return send(200, { ignored: decision.ignore });
  }

  // 3. Answer now, work later.
  enqueue(decision.trigger);
  return send(202, { queued: true });
});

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

function header(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function remember(delivery: string) {
  seenDeliveries.add(delivery);
  if (seenDeliveries.size > 1000) seenDeliveries.delete(seenDeliveries.values().next().value!);
}

function log(line: string) {
  console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
}

// ---- start -----------------------------------------------------------------
server.listen(PORT, async () => {
  log(`listening on http://localhost:${PORT}/webhooks/github · model ${provider.name}/${provider.model}`);
  const smeeUrl = process.env.SMEE_URL;
  if (smeeUrl && !process.argv.includes("--no-smee")) {
    // smee.io relays webhooks from the internet to this laptop in development.
    const smee = new SmeeClient({
      source: smeeUrl,
      target: `http://localhost:${PORT}/webhooks/github`,
      logger: { info: () => {}, error: (...a: unknown[]) => console.error("smee:", ...a) },
    });
    await smee.start();
    log(`forwarding webhooks from ${smeeUrl}`);
  }
  log(`label an issue "agent" (or comment "/agent") in a repo where the App is installed`);
});
