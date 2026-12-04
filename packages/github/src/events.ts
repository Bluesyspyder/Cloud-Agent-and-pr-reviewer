/**
 * Decide whether a webhook should start an agent task.
 *
 * Triggers:
 *  - an issue gets the `agent` label
 *  - a comment on an issue starts with `/agent` (anything after it is passed on
 *    as extra instructions)
 *
 * Who may trigger: labelling needs triage access already. Comments can come
 * from ANYONE on a public repo, so `/agent` is only accepted from the owner,
 * org members and collaborators; otherwise strangers could spend your model
 * quota or point the agent at your repo with hostile instructions.
 */

export const TRIGGER_LABEL = "agent";
export const TRIGGER_COMMAND = "/agent";
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export interface IssueTrigger {
  installationId: number;
  owner: string;
  repo: string;
  issueNumber: number;
  /** Who triggered it (for the PR description). */
  triggeredBy: string;
  /** Text after `/agent`, if any. */
  extraInstructions?: string;
}

export type TriggerDecision = { trigger: IssueTrigger } | { ignore: string };

// Only the fields we read; webhook payloads have many more.
interface Payload {
  action?: string;
  installation?: { id: number };
  repository?: { name: string; owner: { login: string } };
  issue?: { number: number; pull_request?: unknown; state?: string };
  label?: { name: string };
  comment?: { body: string; author_association: string; user: { login: string; type: string } };
  sender?: { login: string; type: string };
}

export function decideTrigger(event: string, payload: Payload): TriggerDecision {
  const base = baseFields(payload);
  if (!base) return { ignore: "missing installation, repository or issue" };
  if (payload.issue?.pull_request) return { ignore: "pull request, not an issue (the reviewer handles PRs)" };
  if (payload.sender?.type === "Bot") return { ignore: "sent by a bot" };

  if (event === "issues" && payload.action === "labeled") {
    if (payload.label?.name !== TRIGGER_LABEL) return { ignore: `label "${payload.label?.name}" is not "${TRIGGER_LABEL}"` };
    return { trigger: { ...base, triggeredBy: payload.sender?.login ?? "unknown" } };
  }

  if (event === "issue_comment" && payload.action === "created" && payload.comment) {
    const body = payload.comment.body.trim();
    if (!/^\/agent\b/.test(body)) return { ignore: "comment doesn't start with /agent" };
    if (!TRUSTED_ASSOCIATIONS.has(payload.comment.author_association)) {
      return { ignore: `@${payload.comment.user.login} (${payload.comment.author_association}) may not trigger the agent` };
    }
    const extra = body.slice(TRIGGER_COMMAND.length).trim();
    return {
      trigger: { ...base, triggeredBy: payload.comment.user.login, ...(extra ? { extraInstructions: extra } : {}) },
    };
  }

  return { ignore: `event ${event}.${payload.action ?? ""} is not a trigger` };
}

function baseFields(p: Payload): Omit<IssueTrigger, "triggeredBy"> | undefined {
  if (!p.installation || !p.repository || !p.issue) return undefined;
  return {
    installationId: p.installation.id,
    owner: p.repository.owner.login,
    repo: p.repository.name,
    issueNumber: p.issue.number,
  };
}
