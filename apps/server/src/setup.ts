// Create the GitHub App with ONE click, using GitHub's "App manifest" flow.
//
//   npm run github:setup
//
// 1. Makes a smee.io channel (a public URL that relays webhooks to your laptop)
// 2. Serves a page on http://localhost:3001 with a button. Clicking it sends a
//    manifest (name, permissions, events, webhook URL) to GitHub, which shows
//    you the App it's about to create. You confirm on github.com.
// 3. GitHub redirects back here with a one-time code; we trade it for the App's
//    id, private key and webhook secret, and save them:
//      .secrets/github-app.pem   (git-ignored)
//      .env                      (GITHUB_APP_ID, GITHUB_APP_SLUG, GITHUB_WEBHOOK_SECRET, ...)
// 4. Tells you where to install the App on your test repo.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import SmeeClient from "smee-client";
import { loadProjectEnv } from "@cloud-agent/core";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const ENV_FILE = path.join(REPO_ROOT, ".env");
const KEY_FILE = path.join(REPO_ROOT, ".secrets", "github-app.pem");
const PORT = Number(process.env.SETUP_PORT ?? 3001);
loadProjectEnv(ENV_FILE);

if (process.env.GITHUB_APP_ID && !process.argv.includes("--force")) {
  console.log(`A GitHub App is already configured (GITHUB_APP_ID=${process.env.GITHUB_APP_ID}).`);
  console.log(`Install it: https://github.com/apps/${process.env.GITHUB_APP_SLUG}/installations/new`);
  console.log("Run with --force to create a new one.");
  process.exit(0);
}

let smeeUrl = process.env.SMEE_URL;
if (!smeeUrl) {
  smeeUrl = await SmeeClient.createChannel();
  upsertEnv({ SMEE_URL: smeeUrl });
  console.log(`Created webhook relay: ${smeeUrl}`);
}

const state = randomBytes(16).toString("hex"); // ties GitHub's redirect to this run
const appName = `cloud-agent-${randomBytes(3).toString("hex")}`;
const manifest = {
  name: appName,
  url: "https://github.com",
  description: "Learning project: a coding agent that turns labelled issues into pull requests.",
  public: false, // only your account can install it
  hook_attributes: { url: smeeUrl, active: true },
  redirect_url: `http://localhost:${PORT}/callback`,
  // Least privilege: exactly what Phase 3 (and the Phase 5 reviewer) need.
  default_permissions: {
    contents: "write", // clone + push the agent's branch
    issues: "write", // read issues, post status comments
    pull_requests: "write", // open PRs (and review them in Phase 5)
    metadata: "read", // required by GitHub for every App
  },
  default_events: ["issues", "issue_comment", "pull_request"],
};

const page = (body: string) =>
  `<!doctype html><meta charset="utf-8"><title>cloud-agent setup</title>
   <body style="font:16px system-ui;max-width:640px;margin:48px auto;line-height:1.5">${body}</body>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  res.setHeader("content-type", "text/html; charset=utf-8");

  if (url.pathname === "/") {
    res.end(
      page(`<h2>Create your GitHub App</h2>
        <p>This creates a private GitHub App called <b>${appName}</b> on your account with these permissions:
        contents, issues and pull requests (read &amp; write), metadata (read). Webhooks go to ${smeeUrl}.</p>
        <p>GitHub will show you everything before anything is created.</p>
        <form action="https://github.com/settings/apps/new?state=${state}" method="post">
          <input type="hidden" name="manifest" value='${JSON.stringify(manifest).replace(/'/g, "&#39;")}'>
          <button style="font-size:18px;padding:10px 18px">Create GitHub App on github.com</button>
        </form>`),
    );
    return;
  }

  if (url.pathname === "/callback") {
    const code = url.searchParams.get("code");
    if (!code || url.searchParams.get("state") !== state) {
      res.statusCode = 400;
      res.end(page("<h2>Invalid callback</h2><p>Missing code or wrong state. Start again from the setup page.</p>"));
      return;
    }
    try {
      // One-time code -> the App's credentials. The code expires after 1 hour.
      const r = await fetch(`https://api.github.com/app-manifests/${code}/conversions`, {
        method: "POST",
        headers: { accept: "application/vnd.github+json", "user-agent": "cloud-agent-setup" },
      });
      if (!r.ok) throw new Error(`GitHub answered ${r.status}: ${await r.text()}`);
      const appInfo = (await r.json()) as { id: number; slug: string; pem: string; webhook_secret: string; html_url: string };

      mkdirSync(path.dirname(KEY_FILE), { recursive: true });
      writeFileSync(KEY_FILE, appInfo.pem, { mode: 0o600 });
      upsertEnv({
        GITHUB_APP_ID: String(appInfo.id),
        GITHUB_APP_SLUG: appInfo.slug,
        GITHUB_WEBHOOK_SECRET: appInfo.webhook_secret,
        GITHUB_APP_PRIVATE_KEY_PATH: path.relative(REPO_ROOT, KEY_FILE).split(path.sep).join("/"),
      });

      const installUrl = `https://github.com/apps/${appInfo.slug}/installations/new`;
      res.end(
        page(`<h2>✅ ${appInfo.slug} created</h2>
          <p>Saved the App id and webhook secret to <code>.env</code> and the private key to <code>.secrets/github-app.pem</code>.</p>
          <p><b>Next:</b> <a href="${installUrl}">install it on your test repo</a>. Choose "Only select repositories" and pick just that one.</p>
          <p>Then run <code>npm run server</code> and label an issue <code>agent</code>.</p>`),
      );
      console.log(`\nCreated ${appInfo.html_url}`);
      console.log(`Saved credentials to .env and ${path.relative(REPO_ROOT, KEY_FILE)}`);
      console.log(`Next: install it on your test repo -> ${installUrl}`);
      setTimeout(() => process.exit(0), 500);
    } catch (err) {
      res.statusCode = 500;
      res.end(page(`<h2>Setup failed</h2><pre>${String(err instanceof Error ? err.message : err).replace(/</g, "&lt;")}</pre>`));
    }
    return;
  }

  res.statusCode = 404;
  res.end(page("Not found"));
});

server.listen(PORT, () => {
  console.log(`\nOpen http://localhost:${PORT} in your browser and click the button.`);
});

/** Set or replace KEY=value lines in .env, keeping everything else as it is. */
function upsertEnv(values: Record<string, string>) {
  let text = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
  for (const [k, v] of Object.entries(values)) {
    const line = `${k}=${v}`;
    const re = new RegExp(`^${k}=.*$`, "m");
    text = re.test(text) ? text.replace(re, line) : `${text.replace(/\n?$/, "\n")}${line}\n`;
  }
  writeFileSync(ENV_FILE, text);
}
