import type { BoardEvent } from "./board/index.js";
import type { Preset, Stage } from "./preset/index.js";

// `merge_dependencies`: a card's clone takes the pushed branch of each card it
// depends on before that card has merged. The board records each such commit,
// and the card may not ship while its branch holds one that start_point lacks.
// Pure: reads only what it is handed.

/** A dependency's commit was merged into the card's clone, or its run was told to merge it. */
export const DEPENDENCY_MERGED_EVENT = "dependency-merged";

/** A recorded commit no longer holds the card back: it is in start_point (`landed`) or left the branch (`gone`). */
export const DEPENDENCY_RELEASED_EVENT = "dependency-released";

/** `touch_lock.stack` added a dependency: the card builds on an overlapping card that was in the merge queue. */
export const TOUCH_STACKED_EVENT = "touch-stacked";

/** Under `on_dropped_dependency: rebuild`, the card was sent back to be built again without these commits. */
export const DEPENDENCY_REBUILD_EVENT = "dependency-rebuild";

/** A clone was reset to start_point for a rebuild. */
export const DEPENDENCY_REBUILT_EVENT = "dependency-rebuilt";

/** A conflicted merge was left in the clone for a run to finish. */
export const DEPENDENCY_CONFLICT_EVENT = "dependency-conflict";

/** The origin of the stage note that tells a run to finish the merge left in its workspace. */
export const DEPENDENCY_NOTE = "dependency-merge";

export interface HeldCommit {
  /** The dependency. */
  cardId: string;
  number: number;
  commit: string;
  branch: string;
}

/** Whether `stage` is a merge queue that takes a card in behind a dependency still queued there. */
export function stacksDependencies(stage: Stage): boolean {
  const work = stage.work;
  return work.kind === "single" && work.executor.type === "merge_queue" && work.executor.stackDependencies === true;
}

/**
 * The first stage that may ship a card: the first `deps_must_reach_terminal`
 * stage, or `stack_dependencies` merge queue, after a `merge_dependencies` stage. Null when no stage merges
 * dependencies, and then nothing below applies.
 */
export function shippingGate(preset: Preset): Stage | null {
  const first = preset.stages.findIndex((s) => s.mergeDependencies);
  if (first < 0) return null;
  return preset.stages.slice(first + 1).find((s) => s.depsMustReachTerminal || stacksDependencies(s)) ?? null;
}

/** The recorded commits not released since, oldest first. */
export function heldCommits(events: readonly Pick<BoardEvent, "kind" | "payload">[]): HeldCommit[] {
  const held = new Map<string, HeldCommit>();
  for (const event of events) {
    const p = event.payload as HeldCommit;
    if (event.kind === DEPENDENCY_MERGED_EVENT) held.set(p.commit, { cardId: p.cardId, number: p.number, commit: p.commit, branch: p.branch });
    else if (event.kind === DEPENDENCY_RELEASED_EVENT) held.delete(p.commit);
  }
  return [...held.values()];
}

/**
 * The commits a rebuild already dealt with: still held until a run shows them
 * off the branch, but not a reason for another rebuild.
 */
export function rebuiltCommits(events: readonly Pick<BoardEvent, "kind" | "payload">[]): Set<string> {
  const rebuilt = new Set<string>();
  for (const event of events) {
    const p = event.payload as { commit?: string; commits?: string[] };
    if (event.kind === DEPENDENCY_REBUILD_EVENT) for (const c of p.commits ?? []) rebuilt.add(c);
    else if (event.kind === DEPENDENCY_MERGED_EVENT) rebuilt.delete(p.commit!);
  }
  return rebuilt;
}

/** True from a rebuild until the clone at `workspace` was reset for it. */
export function owesDiscard(events: readonly Pick<BoardEvent, "kind" | "payload">[], workspace: string): boolean {
  let owes = false;
  for (const event of events) {
    if (event.kind === DEPENDENCY_REBUILD_EVENT) owes = true;
    else if (event.kind === DEPENDENCY_REBUILT_EVENT && (event.payload as { workspace?: unknown }).workspace === workspace) owes = false;
  }
  return owes;
}

/** The latest of each dependency's held commits. */
export function latestPerDependency(held: readonly HeldCommit[]): HeldCommit[] {
  return [...new Map(held.map((h) => [h.cardId, h])).values()];
}

/** The branch and commit of a card's last recorded push, from its `workspace-pushed` events. */
export function lastPush(events: readonly Pick<BoardEvent, "kind" | "payload">[]): { branch: string; commit: string } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].kind !== "workspace-pushed") continue;
    const p = events[i].payload as { branch?: unknown; commit?: unknown };
    if (typeof p.branch === "string" && typeof p.commit === "string") return { branch: p.branch, commit: p.commit };
  }
  return null;
}

export function dependencyNames(held: readonly HeldCommit[]): string {
  return latestPerDependency(held)
    .map((h) => `card ${h.number} (${h.commit.slice(0, 12)})`)
    .join(", ");
}

/** What the briefing's workspace text adds for a card that builds on unmerged work. */
export function baseText(held: readonly HeldCommit[]): string {
  return latestPerDependency(held)
    .map(
      (h) =>
        `This branch builds on commit ${h.commit} of card ${h.number}. ` +
        `To review this card's work without that card's, run: git diff ${h.commit}...HEAD`,
    )
    .join("\n");
}

export function unshippableReason(card: { number: number }, held: readonly HeldCommit[], startPoint: string, path: string): string {
  return (
    `card ${card.number}'s branch holds commits of ${dependencyNames(held)} that are not in start point ${JSON.stringify(startPoint)}, ` +
    `so it may not ship: a dependency merges first. Once it has merged, run nexus transit retry ${card.number}; ` +
    `if it was cancelled or its branch rewritten, take its commits off the branch in ${path}, then retry`
  );
}

/** A conflicted merge a run has to finish: the commit, whose it is, the files, and the commits still to merge after it. */
export interface LeftMerge {
  commit: string;
  /** The dependency's card number, or null for the start point. */
  number: number | null;
  paths: string[];
  pending: string[];
  begun: boolean;
}

function mergedThing(left: LeftMerge): string {
  return `commit ${left.commit} of ${left.number === null ? "the start point" : `card ${left.number}`}`;
}

/** What a run is told about the merge left in its workspace. */
export function leftMergeText(left: LeftMerge): string {
  const files = left.paths.length === 0 ? "Its conflicts are resolved but not committed" : `It conflicts in ${left.paths.join(", ")}`;
  return (
    `A merge of ${mergedThing(left)} into this branch is in progress in the workspace, already started for you. ${files}. ` +
    "Edit each of those files until it holds both sides' work, run git add on it, then finish with git commit --no-edit, before any other work. " +
    "Do not run git merge, git stash, git reset or git merge --abort. This stage passes only once the merge is committed."
  );
}

/** Why a script stage stalls on `left`: a script edits no conflict. */
export function scriptMergeReason(card: { number: number }, left: LeftMerge, path: string): string {
  const first = left.begun ? `Finish the merge in progress in ${path}` : `In ${path}, run git merge ${left.commit}`;
  return (
    `${mergedThing(left)} does not merge cleanly into card ${card.number}'s branch` +
    (left.paths.length === 0 ? "" : `: conflicts in ${left.paths.join(", ")}`) +
    `. ${first}, resolve and commit it, then run nexus transit retry ${card.number}`
  );
}
