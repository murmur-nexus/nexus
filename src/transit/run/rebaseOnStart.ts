// `rebase_on_start`: before every run of an opted-in stage, the tick engine
// reads the current tip of the card's git-clone `start_point` and moves the
// clone onto it (`WorkspaceProvider.rebase`). This module holds the events it
// writes and the texts a stall gives. Pure.
import type { DroppedCommit, RebasedCommit } from "../workspace/index.js";

/** The clone was moved onto the start point's tip: `adopted`, `moved` or `rebased`. */
export const REBASED_EVENT = "workspace-rebased";

/** The card's work did not rebase onto the tip; the clone was left as it was and the card stalled. */
export const REBASE_CONFLICT_EVENT = "workspace-rebase-conflict";

/** At most this many replayed commits are listed on a `workspace-rebased` event (`rewritten`). */
const REBASED_COMMITS_LIMIT = 20;

/** At most this many conflicting paths are named in a stall reason. */
const REBASE_REASON_PATHS = 5;

/** How every stall for a rebase that could not be tried or failed begins. */
const REBASE_STALL_PREFIX = "the card's clone could not be rebased onto start point";

/** `a, b, c` for up to `limit` paths, then ` and N more`. */
export function listPaths(paths: readonly string[], limit = REBASE_REASON_PATHS): string {
  if (paths.length === 0) return "no paths git named";
  const shown = paths.slice(0, limit).join(", ");
  return paths.length > limit ? `${shown} and ${paths.length - limit} more` : shown;
}

/** `commit <at12> "<subject>" conflicts`, or `its uncommitted changes conflict` when `at` is null. */
function conflictingWork(at: DroppedCommit | null): string {
  return at === null ? "its uncommitted changes conflict" : `commit ${at.commit.slice(0, 12)} ${JSON.stringify(at.subject)} conflicts`;
}

interface RebaseConflictFacts {
  startPoint: string;
  tip: string;
  from: string;
  at: DroppedCommit | null;
  paths: readonly string[];
  /** The clone's path. */
  path: string;
  number: number;
  /** The run's address (`Stage` or `Stage.track`), as `restart` takes it. */
  address: string;
}

/** The stall reason for a card whose work does not rebase onto the start point's tip. */
export function rebaseConflictReason(f: RebaseConflictFacts): string {
  return (
    `the card's work does not rebase onto start point ${JSON.stringify(f.startPoint)} at ${f.tip.slice(0, 12)} (${f.from}): ` +
    `${conflictingWork(f.at)} in ${listPaths(f.paths)}; the clone is as it was. ` +
    `Rebase it by hand in ${f.path} (git rebase refs/remotes/nexus-transit/start-point) and run nexus transit retry ${f.number}, ` +
    `or send it back with nexus transit restart ${f.number} ${f.address}`
  );
}

/** The stall reason for a rebase the provider refused, changing nothing. */
export function rebaseRefusedReason(startPoint: string, message: string): string {
  return `${REBASE_STALL_PREFIX} ${JSON.stringify(startPoint)}: ${message}`;
}

/** The stall reason for a tip that could not be read, or a rebase that threw. */
export function rebaseFailedReason(message: string): string {
  return `${REBASE_STALL_PREFIX}: ${message}`;
}

/** The replayed commits a `workspace-rebased` event lists: at most `REBASED_COMMITS_LIMIT`, oldest first. */
export function rewrittenList(commits: readonly RebasedCommit[]): RebasedCommit[] {
  return commits.slice(0, REBASED_COMMITS_LIMIT).map((c) => ({ from: c.from, commit: c.commit, subject: c.subject }));
}
