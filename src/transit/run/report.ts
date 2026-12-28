import type { AdmissionPoint, AdmissionRule, AdmissionWait } from "../admission/index.js";

// What one tick did, entry by entry, and how the CLI prints it.

import type { CardStatus, ExpiryEffect, ReportOutcome } from "../board/index.js";
import type { NotifyOn } from "../preset/index.js";
import type { RunStopState } from "../intervene/stop.js";
import type { KeptBranch, TeardownMerged } from "../workspace/index.js";
import { formatInterval } from "./confirmCheck.js";
import { fetchWaitText } from "./fetchWait.js";
import { pushWaitText } from "./pushWait.js";
import { formatLaunch, utcMillis } from "./launchMarks.js";
import type { VerdictSource } from "./verdict.js";
import { capReached, type CapLimit } from "./cap.js";
import { effectResultWords, type EffectResult } from "./effect.js";
import { cleanText } from "../cleanText.js";
import { formatGB, formatSize } from "../resources/index.js";

interface CardRef {
  cardId: string;
  number: number;
  stage: string;
}

/** What reconcile's stop of an orphaned run did; `no-run-id` when the lease recorded none to stop. */
export type ReconcileStop = RunStopState | "no-run-id";

export type TickEntry =
  /**
   * Reconcile found a lease of its own daemon id and stopped its run. `stalled`:
   * the card still read as the run left it (idle in the lease's stage), so it was
   * stalled; false: the card already had another status, so it was left as it
   * was and only the lease was released.
   */
  | (CardRef & { kind: "reconciled"; runId: string | null; fence: number; reason: string; stop: ReconcileStop; stalled: boolean })
  | (Omit<CardRef, "number"> & {
      kind: "expired";
      /** Null when the card is not on the board. */
      number: number | null;
      track: string;
      fence: number;
      daemonId: string;
      runId: string | null;
      /** What the expiry did to the card (`ExpiredLease.effect`). */
      effect: ExpiryEffect;
      /** The card's status after the expiry, or null when it is not on the board. */
      status: CardStatus | null;
    })
  | (CardRef & { kind: "confirmed"; to: string | null; eventId: string })
  /**
   * A stage's confirm_check ran for an awaiting card. On `confirmed`, `eventId`
   * is the `confirmed_by` event it recorded. `failures` is the streak after this
   * check; `raised` is true when this check raised a person.
   */
  | (CardRef & {
      kind: "checked";
      confirmedBy: string;
      result: "confirmed" | "not-yet" | "failed";
      exitCode: number | null;
      signal: string | null;
      timedOut: boolean;
      note: string | null;
      failure: string | null;
      eventId: string | null;
      failures: number;
      raised: boolean;
      everySecs: number;
    })
  /**
   * After a successful run of the `measure_effect` stage, the card's effect was
   * measured and recorded in the run's result write. `raised`: the result
   * raised needs_human (missed, not measurable).
   */
  | (CardRef & {
      kind: "measured";
      /** The measuring run's address. */
      address: string;
      result: EffectResult;
      measure: string | null;
      measured: string | null;
      expected: string | null;
      why: string | null;
      raised: boolean;
    })
  | (CardRef & { kind: "timed-out"; waitedMs: number; reason: string })
  | (CardRef & {
      kind: "dispatched";
      /** The lease key: the stage, or `Stage.track`. */
      address: string;
      visit: number;
      runId: string;
      /** When the launch began, epoch ms (`LaunchStamps.startedAt`); null for a script. */
      startedAt: number | null;
      /** How long `mur run` took to be ready, ms (`readyAt - startedAt`); null for a script. */
      launchMs: number | null;
      fence: number;
      contextId: string | null;
      deadlineSecs: number;
      deadlineEnforcedBy: "mur" | "transit";
      workspace: string | null;
      /** A script run's output file; null for a capsule or team run. */
      output: string | null;
    })
  | (CardRef & {
      kind: "waiting";
      /** At `dispatch`, the key; at `enter`, the card's stage. */
      address: string;
      rule: AdmissionRule;
      point: AdmissionPoint;
      /** The address the card would enter at `enter`; null at `dispatch`. */
      to: string | null;
      wait: AdmissionWait;
      /** `formatWait(wait)`. */
      reason: string;
    })
  | (CardRef & {
      kind: "ended";
      address: string;
      runId: string;
      exitCode: number | null;
      signal: string | null;
      firstError: string | null;
      stoppedByTransit: "deadline" | "stop" | null;
      deadlineSecs: number;
      /** The verdict's summary: the stored report summary, and a stall's reason. */
      summary: string;
      /**
       * What the run's end means: `guarded` when post_conditions turned a success into a failure;
       * `deliverablesRefused`, set only on a script run, when its deliverables file did not check.
       */
      verdict: { outcome: ReportOutcome; source: VerdictSource; guarded: boolean; deliverablesRefused?: boolean };
    })
  /** A card at a merge_queue stage is not tested yet. */
  | (CardRef & { kind: "queued"; address: string; reason: string })
  /** A card's run at a merge_queue stage was stopped and its result dropped; it is tested again if it is still there. */
  | (CardRef & { kind: "requeued"; address: string; reason: string })
  | (CardRef & { kind: "landed"; address: string; target: string; commit: string })
  /** `to` is the address entered: a branch stage's default track included. */
  | (CardRef & { kind: "advanced"; to: string })
  /**
   * The stage's `skip_if` held for a card about to be dispatched, so the stage
   * did not run for it. `to` is the next stage's address; `rule` the rule as
   * `formatSkipRule` writes it. `moved`: the card entered `to`; false: entry was
   * refused, the card waits `complete` in the stage, and a `waiting` entry follows.
   */
  | (CardRef & { kind: "bypassed"; to: string; rule: string; moved: boolean })
  /** `chosenBy`: the deliverable whose `Track:` line chose a `to_chosen` move; null for any other. */
  | (CardRef & {
      kind: "routed";
      to: string;
      exit: "to" | "return_to" | "to_chosen";
      direction: "back" | "self" | "forward";
      chosenBy: { kind: string; name: string } | null;
    })
  /** A fan-out track ended and the join still waits for the tracks in `waitingOn`. */
  | (CardRef & { kind: "joining"; address: string; track: string; waitingOn: string[] })
  | (CardRef & {
      kind: "joined";
      join: "all" | "any";
      passed: boolean;
      tracks: { track: string; outcome: ReportOutcome }[];
    })
  | (CardRef & { kind: "completed" })
  | (CardRef & { kind: "held" })
  | (CardRef & { kind: "awaiting"; confirmedBy: string; confirmationTimeoutSecs: number | null })
  | (CardRef & { kind: "stalled"; reason: string })
  /**
   * The kernel killed a process of the run at its `auto` memory limit, and the board raised
   * the limit from `fromBytes` to `toBytes` and learned it. `rerun`: the card stays idle at
   * its stage and runs it again at the new limit; else its route stands. `peakBytes` is the
   * largest memory.peak measured, or null. Printed as `raised`.
   */
  | (CardRef & { kind: "memory-raised"; address: string; fromBytes: number; toBytes: number; peakBytes: number | null; rerun: boolean })
  /**
   * The card's `git-clone` workspace could not fetch its start point from
   * origin (`fetch-failed`): the claim was released and nothing changed on the
   * card, so the next tick tries again. Printed under `waiting`. `reason` is
   * the provider's message; `address` the run's address.
   */
  | (CardRef & { kind: "fetch-waiting"; address: string; reason: string })
  /**
   * A `rebase_on_start` stage moved the card's git-clone workspace onto the
   * current tip of `start_point` before its run: `base` is that tip, now the
   * clone's base, `previousBase` the one before; `outcome` what the rebase
   * did; `commits` how many of the card's own commits were replayed.
   */
  | (CardRef & {
      kind: "rebased";
      address: string;
      startPoint: string;
      base: string;
      previousBase: string;
      outcome: "adopted" | "moved" | "rebased";
      commits: number;
    })
  /**
   * `board_files` copied the board's files into the card's git-clone before
   * its run: `files` names every destination (`to`) created or changed, in
   * list order.
   */
  | (CardRef & { kind: "refreshed"; address: string; files: string[] })
  /**
   * The card's branch was pushed to origin after a run (`push: stage`), or by
   * the retry of a failed push. `address` is the run's; `url` is redacted;
   * `replaced` is the commit a forced push went over, else null.
   */
  | (CardRef & {
      kind: "pushed";
      address: string;
      branch: string;
      url: string;
      commit: string;
      forced: boolean;
      unchanged: boolean;
      replaced: string | null;
    })
  /**
   * The card's commits not yet on the remote were made again with the board's
   * commit identity (`commit_identity`) after a run, or before a retried push:
   * `rewritten` of them changed name, and the branch moved from `from` to
   * `to`. Printed under `rewrote`.
   */
  | (CardRef & { kind: "commits-rewritten"; address: string; branch: string; rewritten: number; from: string; to: string })
  /**
   * The card's branch could not be pushed to origin: the card starts no
   * further stage and its clone is not released until a push succeeds; every
   * tick tries again. Printed under `waiting`. `reason` is the provider's.
   */
  | (CardRef & { kind: "push-waiting"; address: string; reason: string })
  /**
   * A result that was not applied. `reason` is a StaleFenceReason when the run
   * lost its lease, `card-moved` when the card left the run's stage, visit or
   * track, `card-changed` when it is no longer idle or was archived, and
   * `parent-moved` when a parent moved back under `parent_reset`.
   */
  | (CardRef & { kind: "fenced-out"; address: string; runId: string | null; reason: string })
  | (CardRef & { kind: "skipped"; reason: string })
  /**
   * `parent_reset`: a parent moved back, so the card's work is stale. `to` is
   * the stage it was sent back to from `stage`; null for a finished card, which
   * was not moved and needs a person.
   */
  | (CardRef & { kind: "parent-reset"; to: string | null; reason: string })
  /**
   * The capsule at `address` is not ready on this host (mur doctor refused it, or gave no
   * document), so the card was not claimed there. `capsule` is the capsule's label;
   * `reason` the first error's `<code> <message>`, or why it is unchecked.
   */
  | (CardRef & { kind: "unready"; address: string; capsule: string; verdict: "refused" | "unchecked"; host: string; reason: string })
  /** The board's cap (cap.json) held a card that never started: one `card-capped` needs-a-person item was raised. */
  | (CardRef & { kind: "capped"; address: string; limit: CapLimit; max: number; used: number })
  /** The preset's notify command ran for the card entering `state`, and exited 0; `reason` is what it was told. */
  | (CardRef & { kind: "notified"; state: NotifyOn; reason: string })
  /**
   * The release pass tore the card's workspace down at a `release_workspace`
   * stage (or the shelve pass gave back a parked card's workspace that needed
   * no shelf); `provider` is its kind. `merged`: refs the trunk already held,
   * with the provider's `startPoint`; `ignored`: how many untracked paths
   * `ignore_untracked` let go with it.
   */
  | (CardRef & { kind: "released"; path: string; provider: string; keptBranch?: KeptBranch; merged?: TeardownMerged[]; startPoint?: string; ignored?: number })
  /** The shelve pass put a parked card's workspace into its provider's shelf (`store`), with `changed` uncommitted paths, and removed it. */
  | (CardRef & { kind: "shelved"; path: string; provider: string; store: string; changed: number })
  /** The workspace's provider refused to tear it down (or failed): it stays, and the card raises a person. */
  | (CardRef & { kind: "kept"; path: string; refusal: string; message: string })
  | { kind: "warning"; stage: string; message: string }
  /**
   * A subscriber's deliveries started failing (`failing`), or were accepted again after a
   * logged failure streak (`recovered`); printed once per streak and once per recovery.
   */
  | { kind: "subscriber"; name: string; door: string; state: "failing" | "recovered"; detail: string };

export type TickEntryKind = TickEntry["kind"];

export interface TickReport {
  entries: TickEntry[];
  /** No run in flight, and nothing reconciled, reaped, expired, settled, dispatched or stalled in this tick. */
  idle: boolean;
}

/** Entries that say the board changed or a run is under way; a tick with none of them, and nothing in flight, is idle. */
export const ACTIVE_KINDS: ReadonlySet<TickEntryKind> = new Set<TickEntryKind>([
  "reconciled",
  "expired",
  "confirmed",
  "timed-out",
  "dispatched",
  "requeued",
  "landed",
  "ended",
  "advanced",
  "bypassed",
  "routed",
  "joining",
  "joined",
  "completed",
  "held",
  "awaiting",
  "stalled",
  "memory-raised",
  "fenced-out",
  "parent-reset",
  "released",
  "shelved",
  "kept",
]);

function duration(secs: number): string {
  return `${secs}s`;
}

function verdictText(verdict: Extract<TickEntry, { kind: "ended" }>["verdict"]): string {
  switch (verdict.source) {
    case "report":
      // Only a success is guarded, so a guarded verdict was reported a success.
      return verdict.guarded ? "reported success (post_conditions failed)" : `reported ${verdict.outcome}`;
    case "exit-code":
      return verdict.guarded ? "no report; exit code decides (post_conditions failed)" : "no report; exit code decides";
    case "no-report":
      return "no report; require_report: failed";
    case "refused-report":
      return "report refused: failed";
    case "mur-refused":
      return "mur unreadable; failed";
    case "script":
      if (verdict.outcome === "rejected") return "script; refused";
      if (verdict.deliverablesRefused === true) return "script; exit code decides (deliverables refused)";
      return verdict.guarded ? "script; exit code decides (post_conditions failed)" : "script; exit code decides";
  }
}

function checkedText(entry: Extract<TickEntry, { kind: "checked" }>): string {
  const next = `next check in ${formatInterval(entry.everySecs)}`;
  switch (entry.result) {
    case "confirmed":
      return `"${entry.confirmedBy}": exit 0; recorded ${entry.eventId}${entry.note === null ? "" : ` (${entry.note})`}`;
    case "not-yet":
      return `"${entry.confirmedBy}": not yet (exit 1); ${next}`;
    case "failed":
      return `"${entry.confirmedBy}": failed (${entry.failure}), ${entry.failures} in a row; ${next}${entry.raised ? "; raised a person" : ""}`;
  }
}

/** `effect met|missed|not measurable — measured <m> (expected <e>, measure <name>)`, then ` — <why>` when not measurable. */
function measuredText(entry: Extract<TickEntry, { kind: "measured" }>): string {
  const t = (v: string | null, absent: string) => (v === null ? absent : cleanText(v.replace(/\r?\n/g, " ")));
  const head = `effect ${effectResultWords(entry.result)} — measured ${t(entry.measured, "nothing")} (expected ${t(entry.expected, "nothing")}, measure ${t(entry.measure, "none")})`;
  return entry.result === "not-measurable" && entry.why !== null ? `${head} — ${t(entry.why, "")}` : head;
}

function expiredText(entry: Extract<TickEntry, { kind: "expired" }>): string {
  const head = `lease on ${entry.track} (fence ${entry.fence}, ${entry.runId ?? "no run id"}) expired`;
  switch (entry.effect) {
    case "stalled":
      return `${head} before its run ended; the card is stalled and needs a person`;
    case "freed":
      return `${head}; the card is idle again`;
    case "kept":
      return `${head}; the card stays ${entry.status}`;
    case "gone":
      return `${head}; the card is not on the board`;
  }
}

function detail(entry: TickEntry): string {
  switch (entry.kind) {
    case "reconciled":
      return `${entry.stalled ? "stalled" : "released"}: ${entry.reason}`;
    case "expired":
      return expiredText(entry);
    case "confirmed":
      return `confirmed by event ${entry.eventId}; ${entry.to === null ? "complete" : `to ${entry.to}`}`;
    case "timed-out":
      return `stalled: ${entry.reason}`;
    case "checked":
      return checkedText(entry);
    case "measured":
      return measuredText(entry);
    case "dispatched": {
      const parts = [entry.runId];
      if (entry.startedAt !== null) parts.push(`started ${utcMillis(entry.startedAt)}`);
      if (entry.launchMs !== null) parts.push(`launch ${formatLaunch(entry.launchMs)}`);
      parts.push(`fence ${entry.fence}`, `deadline ${duration(entry.deadlineSecs)} (${entry.deadlineEnforcedBy})`);
      if (entry.contextId !== null) parts.push(`context ${entry.contextId}`);
      parts.push(`workspace ${entry.workspace ?? "none"}`);
      if (entry.output !== null) parts.push(`output ${entry.output}`);
      return parts.join("  ");
    }
    case "fetch-waiting":
      return fetchWaitText(entry.reason);
    case "push-waiting":
      return pushWaitText(entry.reason);
    case "rebased": {
      const tail =
        entry.outcome === "rebased" ? `, ${entry.commits} commit(s) of its own replayed` : entry.outcome === "adopted" ? ", already on it" : "";
      return `onto ${entry.startPoint} ${entry.base.slice(0, 12)} (was ${entry.previousBase.slice(0, 12)})${tail}`;
    }
    case "refreshed": {
      const shown = entry.files.slice(0, REFRESHED_NAMED).join(", ");
      const more = entry.files.length > REFRESHED_NAMED ? `, and ${entry.files.length - REFRESHED_NAMED} more` : "";
      return `${entry.files.length} board file(s): ${shown}${more}`;
    }
    case "commits-rewritten":
      return `${entry.rewritten} ${entry.rewritten === 1 ? "commit" : "commits"} on ${entry.branch} with the board's commit identity (${entry.from.slice(0, 12)} → ${entry.to.slice(0, 12)})`;
    case "pushed": {
      const how = entry.forced && entry.replaced !== null
        ? ` (forced over ${entry.replaced.slice(0, 12)})`
        : entry.forced
          ? " (forced)"
          : entry.unchanged
            ? " (already there)"
            : "";
      return `${entry.branch} at ${entry.commit.slice(0, 12)} to ${entry.url}${how}`;
    }
    case "landed":
      return `${entry.commit.slice(0, 12)} is now ${entry.target}`;
    case "queued":
    case "requeued":
    case "parent-reset":
    case "waiting":
    case "skipped":
    case "stalled":
      return entry.reason;
    case "unready":
      return `${entry.capsule} is ${entry.verdict} on ${entry.host}: ${entry.reason}`;
    case "capped":
      return capReached(entry.limit, entry.max, entry.used);
    case "ended": {
      const how = entry.exitCode === null && entry.signal !== null ? `by ${entry.signal}` : `exit ${entry.exitCode}`;
      // A script's first stderr line is no error when it exited 0.
      const error = entry.firstError === null || (entry.verdict.source === "script" && entry.exitCode === 0) ? "" : `: ${entry.firstError}`;
      const end =
        entry.stoppedByTransit === "deadline"
          ? `${entry.runId} ${how}: stopped by transit at its ${entry.deadlineSecs}s deadline`
          : `${entry.runId} ${how}${error}`;
      return `${end}  ${verdictText(entry.verdict)}`;
    }
    case "memory-raised":
      return (
        `memory ${formatSize(entry.fromBytes)} to ${formatSize(entry.toBytes)}, peak ${entry.peakBytes === null ? "not measured" : formatGB(entry.peakBytes)}, ` +
        `after the kernel killed a process at the limit; ${entry.rerun ? "runs again" : "its route stands"}; learned for next time`
      );
    case "advanced":
      return `to ${entry.to}`;
    case "bypassed":
      return entry.moved ? `skip_if: ${entry.rule}; to ${entry.to}` : `skip_if: ${entry.rule}; waits to enter ${entry.to}`;
    case "routed":
      return `to ${entry.to} (${entry.exit}, ${entry.direction})${entry.chosenBy === null ? "" : ` · chosen by ${entry.chosenBy.kind} ${JSON.stringify(entry.chosenBy.name)}`}`;
    case "joining":
      return `ended; waiting for ${entry.waitingOn.join(", ")}`;
    case "joined":
      return `join ${entry.join}: ${entry.tracks.map((t) => `${t.track} ${t.outcome}`).join("; ")}`;
    case "completed":
      return "complete";
    case "held":
      return "complete; held for a person (advance_on: manual)";
    case "awaiting":
      return `awaiting "${entry.confirmedBy}"${entry.confirmationTimeoutSecs === null ? "" : ` (timeout ${duration(entry.confirmationTimeoutSecs)})`}`;
    case "fenced-out":
      return `${entry.runId ?? "the run"} lost its lease (${entry.reason}); its result was dropped`;
    case "notified":
      return `${entry.state}: ${entry.reason.split("\n")[0]}`;
    case "released": {
      const parts = [`workspace ${entry.path} removed`];
      if (entry.keptBranch !== undefined) {
        parts.push(`work kept on ${entry.keptBranch.ref} at ${entry.keptBranch.commit.slice(0, 12)} in ${entry.keptBranch.repo}`);
      }
      if (entry.merged !== undefined && entry.merged.length > 0) {
        parts.push(
          entry.merged
            .map((m) => `${m.ref} (${m.commits} commit(s)) already in ${entry.startPoint ?? "the start point"} at ${m.target.slice(0, 12)}`)
            .join(", "),
        );
      }
      if (entry.ignored !== undefined && entry.ignored > 0) parts.push(`${entry.ignored} ignored untracked path(s) went with it`);
      return parts.join("; ");
    }
    case "shelved":
      return `workspace ${entry.path} shelved in ${entry.store} (${entry.changed} uncommitted path(s) kept)`;
    case "kept":
      return `workspace ${entry.path} kept: ${entry.message}`;
    case "warning":
      return entry.message;
    case "subscriber":
      return `${entry.state}: ${entry.detail}`;
  }
}

/** At most this many board files a `refreshed` line names. */
const REFRESHED_NAMED = 5;

/**
 * A 10-wide verb, then `card <n>  <place>  <detail>`, where place is the run's
 * address for an entry about one run and the stage otherwise (a warning names
 * only its stage). A card waiting to enter an address shows `<stage> → <to>`.
 */
export function formatEntry(entry: TickEntry): string {
  const verb = (
    entry.kind === "fetch-waiting" || entry.kind === "push-waiting"
      ? "waiting"
      : entry.kind === "commits-rewritten"
        ? "rewrote"
        : entry.kind === "memory-raised"
          ? "raised"
          : entry.kind
  ).padEnd(10);
  if (entry.kind === "warning") return `${verb} stage ${entry.stage}  ${detail(entry)}`;
  if (entry.kind === "subscriber") return `${verb} ${entry.name}  ${detail(entry)}`;
  if (entry.kind === "capped") return `${verb} card ${entry.number ?? entry.cardId} at ${entry.stage}: ${detail(entry)}`;
  const number = entry.number === null ? entry.cardId : String(entry.number);
  const place = entry.kind === "waiting" && entry.to !== null ? `${entry.address} → ${entry.to}` : "address" in entry ? entry.address : entry.stage;
  return `${verb} card ${number}  ${place}  ${detail(entry)}`;
}

export type TickTotals = Partial<Record<TickEntryKind, number>>;

export function addToTotals(totals: TickTotals, report: TickReport): void {
  for (const entry of report.entries) totals[entry.kind] = (totals[entry.kind] ?? 0) + 1;
}

const QUIET_ALWAYS: readonly TickEntryKind[] = ["dispatched", "advanced", "completed", "stalled"];
const QUIET_IF_ANY: readonly TickEntryKind[] = ["memory-raised", "capped", "rebased", "refreshed", "bypassed", "routed", "joined", "held", "awaiting", "checked", "measured", "confirmed", "timed-out", "reconciled", "expired", "fenced-out", "released", "shelved", "kept"];

function totalsParts(totals: TickTotals): string {
  const parts = QUIET_ALWAYS.map((kind) => `${totals[kind] ?? 0} ${kind}`);
  for (const kind of QUIET_IF_ANY) if ((totals[kind] ?? 0) > 0) parts.push(`${totals[kind]} ${kind}`);
  return parts.join(", ");
}

/** The closing line: what the whole command did. */
export function formatQuiet(totals: TickTotals): string {
  return `${"quiet".padEnd(10)} ${totalsParts(totals)}`;
}

/** The closing line of a `run` or `daemon` that a signal stopped: what it did since it started. */
export function formatStopped(totals: TickTotals): string {
  return `${"stopped".padEnd(10)} ${totalsParts(totals)} since it started`;
}
