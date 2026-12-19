import type { ReportOutcome, Transition } from "../board/index.js";
import { REPORT_OUTCOMES, type Exit, type Preset, type ResolvedAddress } from "../preset/index.js";

// An exit's `max_rounds` (preset spec "Tracks and exits", Rounds). A round is
// one routed move by that exit; a trip is what lies after the last person's
// move that landed the card on or before the exit's target. Rounds are never
// stored: they are counted from the card's transitions, as visits are. Pure.

/** One `on_outcome` entry with a `max_rounds`, named by where it is written and its outcome. */
export interface CappedExit {
  /** The stage's name, or `Stage.track` for a branch track's own entry. */
  owner: string;
  /** The stage a run takes this exit from. */
  stage: string;
  /** The owning track's name for a track-written entry, else null. */
  track: string | null;
  outcome: ReportOutcome;
  to: ResolvedAddress;
  maxRounds: number;
}

type RouteExit = Extract<Exit, { kind: "route" }>;

function capped(exit: Exit | undefined): exit is RouteExit & { maxRounds: number } {
  return exit !== undefined && exit.kind === "route" && exit.maxRounds !== null;
}

/**
 * Every exit on the board with a `max_rounds`, once per (owner, outcome): in
 * stage order, a stage's own entries before its tracks' own entries, and
 * outcomes in `REPORT_OUTCOMES` order. A track's inherited entries are the
 * stage's and are not repeated.
 */
export function cappedExits(preset: Preset): CappedExit[] {
  const out: CappedExit[] = [];
  for (const stage of preset.stages) {
    for (const outcome of REPORT_OUTCOMES) {
      const exit = stage.onOutcome[outcome];
      if (capped(exit)) out.push({ owner: exit.owner, stage: stage.name, track: null, outcome, to: exit.to, maxRounds: exit.maxRounds });
    }
    if (stage.work.kind !== "tracks") continue;
    for (const track of stage.work.tracks) {
      for (const outcome of REPORT_OUTCOMES) {
        const exit = track.onOutcome[outcome];
        if (capped(exit) && exit.owner === track.address) {
          out.push({ owner: exit.owner, stage: stage.name, track: track.name, outcome, to: exit.to, maxRounds: exit.maxRounds });
        }
      }
    }
  }
  return out;
}

/**
 * The exit a run at `stage` (on `track`, for a branch track) takes on
 * `outcome`: a branch track's merged `on_outcome`, else the stage's. Undefined
 * when the stage is not in the preset or has no entry for the outcome.
 */
export function effectiveExit(preset: Preset, stage: string, track: string | null, outcome: ReportOutcome): Exit | undefined {
  const at = preset.stages.find((s) => s.name === stage);
  if (at === undefined) return undefined;
  const { work } = at;
  if (track !== null && work.kind === "tracks" && work.mode === "branch") {
    const own = work.tracks.find((t) => t.name === track);
    if (own !== undefined) return own.onOutcome[outcome];
  }
  return at.onOutcome[outcome];
}

const PERSON_MOVES: ReadonlySet<Transition["outcome"]> = new Set(["manual", "reversed"]);

/**
 * How many rounds `exit` has used on the card's current trip, from its
 * `transitions` (oldest first). A person's move (`mv` or `restart`, forward or back) that
 * lands on or before the exit's target starts a new trip; one landing later
 * does not. A round is a `routed` move from the exit's stage whose recorded
 * report outcome is the exit's and whose effective exit there is this one.
 */
export function roundsUsed(preset: Preset, exit: CappedExit, transitions: readonly Transition[]): number {
  let used = 0;
  for (const t of transitions) {
    if (PERSON_MOVES.has(t.outcome)) {
      const landed = t.toStage === null ? -1 : preset.stages.findIndex((s) => s.name === t.toStage);
      if (landed !== -1 && landed <= exit.to.stageIndex) used = 0;
      continue;
    }
    if (t.outcome !== "routed" || t.reportOutcome !== exit.outcome || t.fromStage !== exit.stage) continue;
    const taken = effectiveExit(preset, t.fromStage, t.fromTrack, exit.outcome);
    if (taken !== undefined && taken.kind === "route" && taken.owner === exit.owner) used += 1;
  }
  return used;
}

/** The stall reason when `exit` would send the card once more after `used` rounds. */
export function roundCapReason(exit: CappedExit, used: number, summary: string): string {
  return `max_rounds: the ${exit.outcome} exit of "${exit.owner}" has sent the card to "${exit.to.address}" ${used} times on this trip; its max_rounds is ${exit.maxRounds}. The run's result: ${summary}`;
}

/** The stall reason when `exit` has used its `max_rounds`, given `used` rounds on this trip; null while it has rounds left. */
export function roundCapRefusal(exit: CappedExit, used: number, summary: string): string | null {
  return used < exit.maxRounds ? null : roundCapReason(exit, used, summary);
}

/** How `show` names a capped exit: `<owner> <outcome>`. */
export function roundsLabel(exit: CappedExit): string {
  return `${exit.owner} ${exit.outcome}`;
}

/** `show`'s rounds line, past its label: `Review rejected: 2 of 3 · Verify rejected: 0 of 2`. */
export function formatRounds(rows: readonly { label: string; used: number; maxRounds: number }[]): string {
  return rows.map((r) => `${r.label}: ${r.used} of ${r.maxRounds}`).join(" · ");
}
