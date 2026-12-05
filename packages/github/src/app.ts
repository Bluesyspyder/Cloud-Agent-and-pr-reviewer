import { readFileSync } from "node:fs";
import path from "node:path";
import { App } from "@octokit/app";

/**
 * GitHub App authentication, in two steps (Octokit does both for us):
 *
 *  1. App JWT: a short-lived (10 min) token signed with the App's PRIVATE KEY.
 *     It proves "I am App #123" but can only call app-level endpoints.
 *  2. Installation token: trade the JWT for a token scoped to ONE installation
 *     (the repos a user installed the App on), valid ~1 hour, with only the
 *     permissions the App asked for. All repo work uses this token.
 *
 * Compared with a personal access token: nothing is tied to your own account,
 * access is per-repo and per-permission, and tokens expire on their own.
 */

export interface GitHubAppConfig {
  appId: string;
  privateKey: string;
  webhookSecret: string;
  slug?: string;
}

export type InstallationOctokit = Awaited<ReturnType<App["getInstallationOctokit"]>>;

/**
 * Read the App's settings from the environment (written by `npm run github:setup`):
 *   GITHUB_APP_ID, GITHUB_WEBHOOK_SECRET, GITHUB_APP_SLUG
 *   GITHUB_APP_PRIVATE_KEY_PATH (relative to baseDir)  or  GITHUB_APP_PRIVATE_KEY
 */
export function loadGitHubAppConfig(env: NodeJS.ProcessEnv, baseDir: string): GitHubAppConfig {
  const missing = ["GITHUB_APP_ID", "GITHUB_WEBHOOK_SECRET"].filter((k) => !env[k]);
  if (!env.GITHUB_APP_PRIVATE_KEY_PATH && !env.GITHUB_APP_PRIVATE_KEY) missing.push("GITHUB_APP_PRIVATE_KEY_PATH");
  if (missing.length) {
    throw new Error(`Missing ${missing.join(", ")} in .env. Run \`npm run github:setup\` to create the GitHub App.`);
  }
  const privateKey = env.GITHUB_APP_PRIVATE_KEY
    ? env.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, "\n")
    : readFileSync(path.resolve(baseDir, env.GITHUB_APP_PRIVATE_KEY_PATH!), "utf8");
  const config: GitHubAppConfig = { appId: env.GITHUB_APP_ID!, privateKey, webhookSecret: env.GITHUB_WEBHOOK_SECRET! };
  if (env.GITHUB_APP_SLUG) config.slug = env.GITHUB_APP_SLUG;
  return config;
}

export function createGitHubApp(config: GitHubAppConfig): App {
  return new App({ appId: config.appId, privateKey: config.privateKey, webhooks: { secret: config.webhookSecret } });
}

/** A fresh installation access token (Octokit caches and renews these). */
export async function installationToken(octokit: InstallationOctokit): Promise<string> {
  const auth = (await octokit.auth({ type: "installation" })) as { token: string };
  return auth.token;
}

export interface InstalledRepo {
  installationId: number;
  owner: string;
  repo: string;
  fullName: string;
  defaultBranch: string;
}

/** Every repository the App can currently act on, across all installations (Phase 4's "New task" repo picker). */
export async function listInstalledRepos(app: App): Promise<InstalledRepo[]> {
  const repos: InstalledRepo[] = [];
  for await (const { octokit, installation } of app.eachInstallation.iterator()) {
    const { data } = await octokit.request("GET /installation/repositories");
    for (const r of data.repositories) {
      repos.push({
        installationId: installation.id,
        owner: r.owner.login,
        repo: r.name,
        fullName: r.full_name,
        defaultBranch: r.default_branch,
      });
    }
  }
  return repos;
}
