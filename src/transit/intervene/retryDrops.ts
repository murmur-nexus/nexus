import type { InterventionPlan } from "./plan.js";

// What a retry drops, and whether it continues the card's conversation: the
// `drops:` and `conversation:` lines of `retry --dry-run`, and the `dropped:`
// and `conversation:` lines a retry prints once it has acted. Pure over a plan.

export interface DropCounts {
  /** Commits in the workspace the reset drops; null when not counted (a reset planned without a preview: `resetAfterStop` or `unshelve`). */
  commits: number | null;
  /** Changed paths (a git workspace) or files (any other) the reset discards. */
  paths: number;
  deliverables: number;
  notes: number;
  /** A planned or unchanged workspace is a git one (`git-clone` or `git-worktree`). */
  git: boolean;
  /** The visit's entry the reset goes to; null when it goes to the base (or there is no reset). */
  since: { card: number; stage: string } | null;
}

function isGitKind(kind: string): boolean {
  return kind === "git-clone" || kind === "git-worktree";
}

/** `git` and `since` of `plan`: from its planned workspaces, else its unchanged one. */
function workspaceFacts(plan: InterventionPlan): Pick<DropCounts, "git" | "since"> {
  const unchanged = plan.unchangedWorkspace ?? null;
  const git = plan.workspaces.some((w) => isGitKind(w.kind)) || unchanged?.git === true;
  const address = plan.workspaces.find((w) => w.resetTo !== null)?.resetTo?.address ?? unchanged?.entered ?? null;
  return { git, since: address === null ? null : { card: plan.card.number, stage: address } };
}

/** What `plan` would drop, from its previews. Pure. */
export function plannedDrops(plan: InterventionPlan): DropCounts {
  let commits: number | null = 0;
  let paths = 0;
  for (const w of plan.workspaces) {
    if (w.reset === null) {
      if (w.resetAfterStop || w.unshelve === true) commits = null;
      continue;
    }
    if (commits !== null) commits += w.reset.commits.length;
    paths += w.reset.discarded.length;
  }
  return { commits, paths, deliverables: plan.deliverables.length, notes: plan.notes.length, ...workspaceFacts(plan) };
}

/** What an executed retry dropped: the resets' own counts, and the plan's deliverables and notes. Pure. */
export function executedDrops(plan: InterventionPlan, workspaces: readonly { discarded: readonly string[]; droppedCommits: number }[]): DropCounts {
  return {
    commits: workspaces.reduce((sum, w) => sum + w.droppedCommits, 0),
    paths: workspaces.reduce((sum, w) => sum + w.discarded.length, 0),
    deliverables: plan.deliverables.length,
    notes: plan.notes.length,
    ...workspaceFacts(plan),
  };
}

function count(k: number, one: string, many: string): string {
  return `${k} ${k === 1 ? one : many}`;
}

/**
 * `1 commit in the clone, 2 changed paths, 1 deliverable, 3 notes`: the parts
 * that are not zero, or `nothing`; then, for a git workspace whose reset drops
 * no commit, `; the clone holds no commit since card <n> entered <stage>` (or
 * `since its base`). Pure.
 */
export function formatDrops(c: DropCounts): string {
  const parts: string[] = [];
  if (c.git) {
    if (c.commits === null) {
      const since = c.since === null ? "its base" : `card ${c.since.card} entered ${c.since.stage}`;
      parts.push(`the commits made since ${since} (counted once its run has stopped)`);
    } else if (c.commits > 0) {
      parts.push(count(c.commits, "commit in the clone", "commits in the clone"));
    }
  }
  if (c.paths > 0) parts.push(c.git ? count(c.paths, "changed path", "changed paths") : count(c.paths, "file in the workspace", "files in the workspace"));
  if (c.deliverables > 0) parts.push(count(c.deliverables, "deliverable", "deliverables"));
  if (c.notes > 0) parts.push(count(c.notes, "note", "notes"));
  let text = parts.length === 0 ? "nothing" : parts.join(", ");
  if (c.git && c.commits === 0) {
    text += c.since === null ? "; the clone holds no commit since its base" : `; the clone holds no commit since card ${c.since.card} entered ${c.since.stage}`;
  }
  return text;
}

/** Whether the retry keeps the card's conversation, and why not when it does not. Pure. */
export function conversationText(plan: InterventionPlan): string {
  if (plan.continues !== null) return `kept; the next run continues session ${plan.continues.sessionId} under conversation ${plan.continues.contextId}`;
  if (plan.degraded !== null) return `not continued: ${plan.degraded.reason}`;
  return "not continued";
}
