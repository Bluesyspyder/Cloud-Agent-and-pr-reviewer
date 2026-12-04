import type { Workspace } from "@cloud-agent/core";

/**
 * git over HTTPS with an installation token, inside the sandbox.
 *
 * The token is passed as the env var GIT_TOKEN for that one command and sent
 * as an HTTP header. It is never written into the clone URL or .git/config,
 * so nothing the agent later runs can find it. (The commands below run before
 * and after the agent, never during.)
 */
const GIT_AUTH =
  `git -c "http.https://github.com/.extraheader=AUTHORIZATION: basic ` +
  `$(printf 'x-access-token:%s' "$GIT_TOKEN" | base64 -w0)"`;

export async function cloneRepo(ws: Workspace, owner: string, repo: string, token: string): Promise<void> {
  const res = await ws.exec(`${GIT_AUTH} clone --quiet --depth 50 --no-tags https://github.com/${owner}/${repo}.git .`, {
    timeoutMs: 180_000,
    env: { GIT_TOKEN: token },
  });
  if (res.exitCode !== 0) throw new Error(`git clone failed: ${res.stderr.trim()}`);
}

/**
 * Squash everything since `baseSha` into one commit on `branch` and push it.
 * Force-push is fine: the branch belongs to the agent (agent/issue-N), and a
 * re-run should replace the previous attempt.
 */
export async function commitAndPush(
  ws: Workspace,
  opts: { baseSha: string; branch: string; title: string; body: string; token: string },
): Promise<void> {
  const script = [
    "set -e",
    `git checkout -q -B ${shq(opts.branch)}`,
    `git reset -q --soft ${shq(opts.baseSha)}`, // undo any commits the agent made; keep its changes
    "git add -A",
    'git commit -q -m "$COMMIT_TITLE" -m "$COMMIT_BODY"',
    `${GIT_AUTH} push --quiet --force origin HEAD:refs/heads/${shq(opts.branch)}`,
  ].join("\n");
  const res = await ws.exec(script, {
    timeoutMs: 180_000,
    env: { GIT_TOKEN: opts.token, COMMIT_TITLE: opts.title, COMMIT_BODY: opts.body },
  });
  if (res.exitCode !== 0) throw new Error(`git commit/push failed: ${res.stderr.trim()}`);
}

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
