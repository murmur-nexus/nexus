// The `merge_queue` executor. Each card run at the stage is tested on a candidate
// commit: a `--no-ff` merge of the card's branch onto the candidate of the card
// ahead of it, or onto the target branch's tip for the first. Results are applied
// strictly in queue order, and a card lands by moving the target on origin to
// exactly its candidate, only while the target is still the commit the candidate
// was built on. The engine keeps the order (engine.ts); this module holds the git
// work, the queue's order and what the board says about it.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { BoardEvent, BoardService, Card, Transition } from "../board/index.js";
import { stacksDependencies } from "../dependencyMerge.js";
import { identityEnv, type ResolvedCommitIdentity } from "../commitIdentity.js";
import type { MergeQueueExecutor, Preset, Stage } from "../preset/index.js";
import { WorkspaceError, type WorkspaceHandle, type WorkspaceProvider } from "../workspace/index.js";
import { redactUrl, resolveCommit, runGit, oneLine, type GitCtx, type GitResult } from "../workspace/git.js";
import { errorMessage } from "../../util.js";
import { WAIT_SUPERSEDING_KINDS } from "./fetchWait.js";

/**
 * `{ state, stage, target, ... }`: `entered` (a run started; `base`, `head`, `candidate`, `ahead`),
 * `tested` (its run ended behind another card), `waiting` (not tested yet, `reason`), `landed`
 * (`commit`, `check`), `left` (`reason`, `conflict`) or `requeued` (`reason`); and of the trunk a failed
 * candidate was built on, `checking-trunk` (`trunk`, `check`, `output`), `trunk-checked` (`trunk`, `check`,
 * `passed`) and `held` (`trunk`, `check`, `reason`). `check` is a `queueCheckKey`. Never raises needs_human.
 */
export const MERGE_QUEUE_EVENT = "merge-queue";

/** The ref in a card's clone that names the target's tip after a conflict. */
export const QUEUE_TARGET_REF = "refs/remotes/nexus-transit/queue-target";

/** The script of a candidate's run: the precheck in the card's workspace, then the check in the candidate's checkout. */
export const QUEUE_CHECK_SCRIPT =
  'if [ -n "$TRANSIT_PRECHECK" ]; then (cd "$workspace" && /bin/sh -c "$TRANSIT_PRECHECK") || { echo "the precheck failed" >&2; exit 1; }; fi\n' +
  'cd "$TRANSIT_CANDIDATE_DIR" || exit 1\n' +
  ': > .git/nexus-transit-check\n' +
  'exec /bin/sh -c "$TRANSIT_CHECK"';

/** What `QUEUE_CHECK_SCRIPT` leaves in the checkout once it is past the precheck. */
const CHECK_STARTED_FILE = path.join(".git", "nexus-transit-check");

const GIT_TIMEOUT_MS = 120_000;

export function mergeQueueOf(stage: Stage): MergeQueueExecutor | null {
  return stage.work.kind === "single" && stage.work.executor.type === "merge_queue" ? stage.work.executor : null;
}

export interface Candidacy {
  /** The bare repository transit builds candidates in; no capsule is given it. */
  repo: string;
  /** The checkout the check runs in; null when there is nothing to check. */
  runDir: string | null;
  pushUrl: string;
  target: string;
  /** The target's tip on origin when the candidate was built. */
  tip: string;
  /** What the card was merged onto: `tip`, or the candidate of the card ahead. */
  base: string;
  head: string;
}

export type Prepared =
  | (Candidacy & { kind: "ready"; candidate: string; runDir: string })
  /** The target already holds the card's branch. */
  | (Candidacy & { kind: "contained" })
  | (Candidacy & { kind: "conflict"; paths: string[] });

async function git(ctx: GitCtx, cwd: string, args: readonly string[]): Promise<GitResult> {
  return runGit({ ...ctx, timeoutMs: GIT_TIMEOUT_MS }, cwd, args);
}

async function ok(ctx: GitCtx, cwd: string, args: readonly string[]): Promise<string> {
  const ran = await git(ctx, cwd, args);
  if (ran.code !== 0) {
    throw new WorkspaceError("provider-failed", `git ${args[0]} failed: ${oneLine(redactUrl(ran.stderr.trim() || ran.stdout.trim() || `exit ${ran.code}`))}`, cwd);
  }
  return ran.stdout.trim();
}

export async function isAncestor(repo: string, ancestor: string, of: string): Promise<boolean> {
  return (await git({ env: process.env }, repo, ["merge-base", "--is-ancestor", ancestor, of])).code === 0;
}

async function fetchTarget(repo: string, url: string, target: string, ref: string): Promise<string> {
  const args = ["-c", "gc.auto=0", "fetch", "--no-tags", "--no-write-fetch-head", url, `+refs/heads/${target}:${ref}`];
  const ran = await git({ env: process.env }, repo, args).catch((err: unknown) => {
    throw new WorkspaceError("fetch-failed", `the merge queue could not fetch ${JSON.stringify(target)}: ${oneLine(redactUrl(errorMessage(err)))}`, repo);
  });
  if (ran.code !== 0) {
    const said = oneLine(redactUrl(ran.stderr.trim() || `exit ${ran.code}`));
    const reason = /couldn't find remote ref/i.test(said) ? "provider-failed" : "fetch-failed";
    throw new WorkspaceError(reason, `the merge queue could not fetch ${JSON.stringify(target)} from ${redactUrl(url)}: ${said}`, repo);
  }
  return ok({ env: process.env }, repo, ["rev-parse", "--verify", ref]);
}

/**
 * Builds the card's candidate: fetches the target's tip and the card's branch
 * into the queue's repository, merges the branch `--no-ff` onto `ahead` (or the
 * tip), and checks the merge out in a directory of its own for this run.
 */
export async function prepareCandidate(input: {
  provider: WorkspaceProvider;
  handle: WorkspaceHandle;
  target: string;
  card: Pick<Card, "cardId" | "number" | "title">;
  /** The candidate of the card ahead, or null at the head of the queue. */
  ahead: string | null;
  fence: number;
  identity: ResolvedCommitIdentity | null;
}): Promise<Prepared> {
  const { provider, handle, target, card, ahead } = input;
  if (provider.queueRemote === undefined || provider.exportBranch === undefined) {
    throw new WorkspaceError("invalid-config", "a merge_queue stage needs a git-clone workspace", handle.path);
  }
  const remote = await provider.queueRemote();
  const repo = path.join(remote.dir, "queue.git");
  const plain: GitCtx = { env: process.env };
  if (!fs.existsSync(path.join(repo, "HEAD"))) {
    fs.mkdirSync(remote.dir, { recursive: true });
    await ok(plain, remote.dir, ["init", "--bare", "--quiet", repo]);
  }
  const targetRef = `refs/nexus-transit/target/${card.cardId}`;
  const tip = await fetchTarget(repo, remote.fetchUrl, target, targetRef);
  const head = await provider.exportBranch(handle, repo, `refs/nexus-transit/card/${card.cardId}`);
  const base = ahead ?? tip;
  const made: Candidacy = { repo, runDir: null, pushUrl: remote.pushUrl, target, tip, base, head };
  if (await isAncestor(repo, head, tip)) return { ...made, kind: "contained" };

  // A bare repository reads no .gitattributes of its own: without this, a file with `merge=union` conflicts here and nowhere else.
  const merged = await git({ env: { ...process.env, GIT_ATTR_SOURCE: base } }, repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", base, head]);
  const [tree, ...paths] = merged.stdout.trim().split("\n");
  if (merged.code === 1) return { ...made, kind: "conflict", paths: paths.filter((p) => p !== "") };
  if (merged.code !== 0) {
    throw new WorkspaceError("provider-failed", `the merge queue could not merge ${head} onto ${base}: ${oneLine(merged.stderr.trim())}`, repo);
  }
  const identity = input.identity;
  const message = `Merge card #${card.number}: ${card.title}` + (identity?.trailer == null ? "" : `\n\n${identity.trailer}`);
  const candidate = await ok({ env: { ...process.env, ...identityEnv(identity) } }, repo, ["commit-tree", tree, "-p", base, "-p", head, "-m", message]);
  await ok(plain, repo, ["update-ref", `refs/nexus-transit/candidate/${card.cardId}`, candidate]);

  const runs = path.join(remote.dir, "queue-runs");
  fs.mkdirSync(runs, { recursive: true });
  // A run a killed driver left behind.
  for (const name of fs.readdirSync(runs)) {
    if (name.startsWith(`${card.cardId}-`)) fs.rmSync(path.join(runs, name), { recursive: true, force: true });
  }
  const runDir = path.join(runs, `${card.cardId}-${input.fence}`);
  await checkOut(repo, runDir, candidate);
  return { ...made, kind: "ready", candidate, runDir };
}

/** A checkout of `commit` alone in the new directory `runDir`. */
export async function checkOut(repo: string, runDir: string, commit: string): Promise<void> {
  const plain: GitCtx = { env: process.env };
  await ok(plain, path.dirname(runDir), ["clone", "--quiet", "--shared", "--no-checkout", repo, runDir]);
  await ok(plain, runDir, ["remote", "remove", "origin"]);
  await ok(plain, runDir, ["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", commit]);
}

/** Where the check runs on what the candidate was built on, alone; its name starts like the run's, so it is removed with a card's leftovers. */
export function trunkRunDir(slot: { runDir: string }): string {
  return `${slot.runDir}-trunk`;
}

/** Whether the candidate's run got past its precheck. */
export function checkStarted(prepared: Prepared): boolean {
  return prepared.kind === "ready" && fs.existsSync(path.join(prepared.runDir, CHECK_STARTED_FILE));
}

/** The target's tip on origin now, or null when origin does not say. */
export async function readTargetTip(provider: WorkspaceProvider, target: string): Promise<string | null> {
  try {
    const remote = await provider.queueRemote!();
    const ran = await git({ env: process.env }, path.join(remote.dir, "queue.git"), ["ls-remote", remote.fetchUrl, `refs/heads/${target}`]);
    return ran.code === 0 ? ran.stdout.split(/\s/)[0] || null : null;
  } catch {
    return null;
  }
}

/** Names what a queue runs on a commit: a kept result holds for this check only. */
export function queueCheckKey(executor: Pick<MergeQueueExecutor, "check" | "timeoutSecs">): string {
  return createHash("sha256").update(JSON.stringify([executor.check, executor.timeoutSecs])).digest("hex").slice(0, 16);
}

/** The event kinds `standingHold` reads. */
export const HOLD_KINDS: readonly string[] = [MERGE_QUEUE_EVENT, ...WAIT_SUPERSEDING_KINDS];

/** A person asking for a card's stage again, which drops a failure kept for the trunk it is held on. */
const ASKED_AGAIN: ReadonlySet<string> = new Set(["card-retried", "card-rerun"]);

/** The event kinds `trunkPassed` reads. */
export const TRUNK_KINDS: readonly string[] = [MERGE_QUEUE_EVENT, ...ASKED_AGAIN];

export interface QueueHold {
  trunk: string;
  reason: string;
}

/** The card's hold on a failing trunk while it stands. Give it the card's events, oldest first. Pure. */
export function standingHold(events: readonly BoardEvent[], check: string): QueueHold | null {
  let hold: QueueHold | null = null;
  for (const e of events) {
    if (e.kind === MERGE_QUEUE_EVENT) {
      const p = e.payload as Record<string, unknown>;
      hold = p.state === "held" && p.check === check ? { trunk: String(p.trunk), reason: String(p.reason) } : null;
    } else if (WAIT_SUPERSEDING_KINDS.has(e.kind)) hold = null;
  }
  return hold;
}

/**
 * What `check` last said of `commit`, or null when nothing kept says it. A retry or rerun of a
 * card held on it drops a failure. Give it the board's events, oldest first. Pure.
 */
export function trunkPassed(events: readonly BoardEvent[], commit: string, check: string): boolean | null {
  let passed: boolean | null = null;
  const heldOnIt = new Set<string>();
  for (const e of events) {
    if (e.kind === MERGE_QUEUE_EVENT) {
      const p = e.payload as Record<string, unknown>;
      if (e.cardId !== null) heldOnIt.delete(e.cardId);
      if (p.check !== check) continue;
      if (p.state === "trunk-checked" && p.trunk === commit) passed = p.passed === true;
      else if (p.state === "landed" && p.commit === commit) passed = true;
      else if (p.state === "held" && p.trunk === commit && e.cardId !== null) heldOnIt.add(e.cardId);
    } else if (ASKED_AGAIN.has(e.kind) && e.cardId !== null && heldOnIt.delete(e.cardId) && passed === false) {
      passed = null;
    }
  }
  return passed;
}

/** The commit a card queued behind this one is merged onto. */
export function builtOnto(prepared: Prepared): string {
  return prepared.kind === "ready" ? prepared.candidate : prepared.base;
}

export type Landing =
  | { kind: "landed" }
  /** The target is no longer the commit the candidate was built on: nothing was pushed. */
  | { kind: "moved"; tip: string | null }
  | { kind: "refused"; reason: string };

/**
 * Moves the target on origin to `candidate`, only if it is still `base`
 * (`--force-with-lease` naming `base`, which `candidate` descends from, so the
 * push is a fast-forward or nothing).
 */
export async function landCandidate(slot: Candidacy & { candidate: string }): Promise<Landing> {
  const { repo, pushUrl, target, base, candidate } = slot;
  const plain: GitCtx = { env: process.env };
  if (!(await isAncestor(repo, base, candidate))) return { kind: "refused", reason: `${candidate} does not descend from ${base}` };
  const ref = `refs/heads/${target}`;
  // A push that did not say it worked may still have: origin is asked where the target is.
  let said: string;
  try {
    const pushed = await git(plain, repo, ["push", "--porcelain", "--no-verify", `--force-with-lease=${ref}:${base}`, pushUrl, `${candidate}:${ref}`]);
    if (pushed.code === 0) return { kind: "landed" };
    said = oneLine(redactUrl(pushed.stderr.trim() || pushed.stdout.trim() || `git push exited ${pushed.code}`));
  } catch (err) {
    said = oneLine(redactUrl(errorMessage(err)));
  }
  const now = await git(plain, repo, ["ls-remote", pushUrl, ref]).catch(() => null);
  if (now === null || now.code !== 0) return { kind: "refused", reason: said };
  const tip = now.stdout.split(/\s/)[0] || null;
  if (tip === candidate) return { kind: "landed" };
  return tip === base ? { kind: "refused", reason: said } : { kind: "moved", tip };
}

/** Removes a run's checkout. Never throws. */
export function removeRunDir(dir: string | null): void {
  if (dir === null) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Left for the card's next run to remove.
  }
}

/** Whether `commit` names a commit the queue's repository holds that the target's `tip` contains. */
export async function landedBefore(repo: string, commit: string, tip: string): Promise<boolean> {
  return (await resolveCommit({ env: process.env }, repo, commit, false).catch(() => null)) !== null && (await isAncestor(repo, commit, tip));
}

// ── Order and state, read from the board ────────────────────────────────────

/** When the card entered its stage: its latest move in from another stage, else its creation. */
export function enteredAt(card: Card, transitions: readonly Transition[]): number {
  let at = card.createdAt;
  for (const t of transitions) if (t.toStage === card.stage && t.fromStage !== card.stage) at = t.at;
  return at;
}

/** `items` in the order their cards join a queue: by entry, then number. */
export function inQueueOrder<T>(items: readonly T[], card: (item: T) => Card, entered: ReadonlyMap<string, number>): T[] {
  return [...items].sort(
    (a, b) => (entered.get(card(a).cardId) ?? 0) - (entered.get(card(b).cardId) ?? 0) || card(a).number - card(b).number,
  );
}

/** Whether `card` is past the merge queue at `stage`: further along, or done there. */
export function isPast(preset: Preset, stage: Stage, card: Card): boolean {
  const at = preset.stages.find((s) => s.name === card.stage)?.index;
  if (at === undefined) return false;
  return at > stage.index || (at === stage.index && (card.status === "complete" || card.status === "awaiting"));
}

/** The card's last queue event, or null. */
export function lastQueueEvent(events: readonly BoardEvent[]): Record<string, unknown> | null {
  const found = events.filter((e) => e.kind === MERGE_QUEUE_EVENT).at(-1);
  return found === undefined ? null : (found.payload as Record<string, unknown>);
}

export interface QueueRow {
  stage: string;
  target: string;
  /** From 1, the next to land. */
  position: number;
  card: Card;
  state: "testing" | "tested" | "waiting" | "held";
  /** Why it has not landed yet. */
  why: string;
}

/** Every idle card at a merge_queue stage: those with a run first, in the order the runs started, then by entry. */
export async function readMergeQueue(board: BoardService, preset: Preset): Promise<QueueRow[]> {
  const stages = preset.stages.filter((s) => mergeQueueOf(s) !== null);
  if (stages.length === 0) return [];
  const cards = await board.listCards();
  const byId = new Map(cards.map((c) => [c.cardId, c]));
  const leases = await board.liveLeases();
  const needsHuman = new Set((await board.needsHuman()).map((i) => i.cardId));
  const rows: QueueRow[] = [];
  for (const stage of stages) {
    const executor = mergeQueueOf(stage)!;
    const { target } = executor;
    const check = queueCheckKey(executor);
    const here = cards.filter((c) => c.stage === stage.name && c.status === "idle" && c.archivedAt === null && !needsHuman.has(c.cardId));
    const running = leases.filter((l) => l.track === stage.name && here.some((c) => c.cardId === l.cardId)).sort((a, b) => a.acquiredAt! - b.acquiredAt!);
    const entered = new Map<string, number>();
    for (const c of here) entered.set(c.cardId, enteredAt(c, await board.listTransitions(c.cardId)));
    const waiting = inQueueOrder(
      here.filter((c) => !running.some((l) => l.cardId === c.cardId)),
      (c) => c,
      entered,
    );
    const ordered = [...running.map((l) => byId.get(l.cardId)!), ...waiting];
    for (const [i, card] of ordered.entries()) {
      const lease = running.find((l) => l.cardId === card.cardId);
      const events = await board.listEvents({ cardId: card.cardId, kinds: HOLD_KINDS });
      const event = lastQueueEvent(events);
      const hold = standingHold(events, check);
      const behind = i === 0 ? "" : `behind card ${ordered[i - 1].number}`;
      let state: QueueRow["state"] = "waiting";
      let why: string;
      if (lease !== undefined) {
        state = event?.state === "tested" && event.fence === lease.fence ? "tested" : "testing";
        if (event?.state === "checking-trunk" && event.fence === lease.fence) why = String(event.reason);
        else why = state === "testing" ? `its check is running${behind === "" ? "" : `, ${behind}`}` : `tested; lands or leaves once the cards ahead have, ${behind}`;
      } else if (hold !== null) {
        state = "held";
        why = hold.reason;
      } else {
        const stacked = stacksDependencies(stage) ? ordered.slice(0, i) : [];
        const unmet = card.dependsOn
          .map((id) => byId.get(id))
          .filter((d) => d !== undefined && d.archivedAt === null && !isPast(preset, stage, d) && !stacked.includes(d));
        if (unmet.length > 0) why = `depends on card ${unmet.map((d) => d!.number).join(", ")}, which has not landed`;
        else if (stage.concurrency !== null && running.length >= stage.concurrency) why = `the queue is full (depth ${stage.concurrency})`;
        else if (event?.state === "waiting" && typeof event.reason === "string") why = event.reason;
        else why = "waits for the driver's next pass";
      }
      rows.push({ stage: stage.name, target, position: i + 1, card, state, why });
    }
  }
  return rows;
}
