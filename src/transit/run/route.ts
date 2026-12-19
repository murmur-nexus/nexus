import { visitCapReason, type Deliverable, type Report, type ReportOutcome } from "../board/index.js";
import { addressOf, type Exit, type Preset, type ResolvedAddress, type Stage, type Track } from "../preset/index.js";
import type { ChoosingDeliverable, TrackChoice } from "./chosenTrack.js";
import type { CappedExit } from "./rounds.js";
import { trackBelongsTo } from "./select.js";

// Where a run's end sends its card (ADR 0013, preset spec "Tracks and exits").
// Pure: the engine writes the decision under the claim's fence. The exit that
// applies is the track's `on_outcome` for a branch track, else the stage's; an
// outcome with no exit follows `advance_on` on success and stalls otherwise.

export type RouteDecision =
  /** To the next stage by `advance_on: executor_success`; `track` is a branch stage's `default_track`. */
  | { kind: "advance"; to: Stage; track: string | null }
  /**
   * By an `on_outcome` exit, to any address. `to_chosen`: the run's deliverable
   * `chosenBy` chose `to`. `keepTrack`: `to.track` is null, and the card takes the
   * track it last ran in `to.stage` (the engine reads it inside the write).
   */
  | {
      kind: "route";
      to: ResolvedAddress;
      exit: "to" | "return_to" | "to_chosen";
      direction: "back" | "self" | "forward";
      keepTrack: boolean;
      chosenBy: ChoosingDeliverable | null;
      /** The run's outcome, which the move records as its `report_outcome`. */
      outcome: ReportOutcome;
      /** The exit taken, when it has a `max_rounds`; never on `to_chosen`. */
      cap: CappedExit | null;
    }
  | { kind: "complete" }
  | { kind: "await"; confirmedBy: string; confirmationTimeoutSecs: number | null }
  | { kind: "hold" }
  | { kind: "stall"; reason: string };

/** The exit `outcome` takes at `at`: the track's `on_outcome` for a branch track, else the stage's. */
export function exitFor(at: { stage: Stage; track: Track | null }, outcome: ReportOutcome): Exit | undefined {
  return (at.track?.onOutcome ?? at.stage.onOutcome)[outcome];
}

/**
 * Whose exit `outcome` takes at `at`, as a refusal names it: `Stage.track` when
 * the run's track writes its own entry for the outcome, else the stage's name.
 */
export function exitOwner(at: { stage: Stage; track: Track | null }, outcome: ReportOutcome): string {
  const own = at.track !== null && at.track.onOutcome[outcome] !== undefined && at.track.onOutcome[outcome] !== at.stage.onOutcome[outcome];
  return own ? addressOf(at.stage.name, at.track!.name) : at.stage.name;
}

/**
 * `choice` is the run's `readTrackChoice` when its exit is `to_chosen`: an ok
 * choice routes there, a refused one stalls with its reason. A `to_chosen`
 * exit without a choice is a caller's error and throws.
 */
export function routeRun(
  preset: Preset,
  at: { stage: Stage; track: Track | null },
  outcome: ReportOutcome,
  reason: string,
  choice: TrackChoice | null = null,
): RouteDecision {
  const exit = exitFor(at, outcome);
  if (exit !== undefined) {
    if (exit.kind === "stall") return { kind: "stall", reason };
    if (exit.kind === "chosen") {
      if (choice === null) throw new Error(`routeRun: the ${outcome} exit of "${exitOwner(at, outcome)}" is to_chosen and no choice was read`);
      if (!choice.ok) return { kind: "stall", reason: choice.reason };
      return {
        kind: "route",
        to: choice.chosen.to,
        exit: "to_chosen",
        direction: choice.chosen.direction,
        keepTrack: false,
        chosenBy: choice.deliverable,
        outcome,
        cap: null,
      };
    }
    const cap: CappedExit | null =
      exit.maxRounds === null
        ? null
        : {
            owner: exit.owner,
            stage: at.stage.name,
            track: at.track !== null && exit.owner === at.track.address ? at.track.name : null,
            outcome,
            to: exit.to,
            maxRounds: exit.maxRounds,
          };
    return { kind: "route", to: exit.to, exit: exit.written, direction: exit.direction, keepTrack: exit.keepTrack, chosenBy: null, outcome, cap };
  }
  if (outcome !== "success") return { kind: "stall", reason };
  const stage = at.stage;
  switch (stage.advanceOn) {
    case "executor_success": {
      const next = preset.stages[stage.index + 1];
      if (next === undefined) return { kind: "complete" };
      const track = next.work.kind === "tracks" && next.work.mode === "branch" ? next.work.defaultTrack : null;
      return { kind: "advance", to: next, track };
    }
    case "external_confirmation":
      return { kind: "await", confirmedBy: stage.confirmedBy ?? "", confirmationTimeoutSecs: stage.confirmationTimeoutSecs };
    case "manual":
      return { kind: "hold" };
  }
}

/**
 * The stall reason when an automatic move into `target` would pass its
 * `max_visits`, given the card has entered it `visits` times; null when the
 * move is allowed. The only use of visit counts in a routing decision, and it
 * can only stall.
 */
export function visitCapRefusal(target: Stage, visits: number, summary: string): string | null {
  if (target.maxVisits === null || visits < target.maxVisits) return null;
  return visitCapReason(target.name, visits, target.maxVisits, summary);
}

/**
 * The producers whose deliverables a routed backward move from stage index
 * `fromIndex` to `toIndex` supersedes: the distinct `producedBy` of
 * `deliverables` that belong to a stage with an index in
 * [toIndex, fromIndex], in order of first appearance.
 */
export function supersededProducers(
  stages: readonly Pick<Stage, "name">[],
  fromIndex: number,
  toIndex: number,
  deliverables: readonly Pick<Deliverable, "producedBy">[],
): string[] {
  const reversed = stages.slice(toIndex, fromIndex + 1);
  const producers = new Set<string>();
  for (const d of deliverables) {
    if (reversed.some((s) => trackBelongsTo(d.producedBy, s.name))) producers.add(d.producedBy);
  }
  return [...producers];
}

/**
 * The track the card last ran in `stageName`: the `track` of its latest report
 * there (by `at`, then by list order) that has one; null when none does.
 */
export function lastRunTrack(reports: readonly Pick<Report, "stage" | "track" | "at">[], stageName: string): string | null {
  let best: Pick<Report, "track" | "at"> | null = null;
  for (const r of reports) {
    if (r.stage !== stageName || r.track === null) continue;
    if (best === null || r.at >= best.at) best = r;
  }
  return best?.track ?? null;
}

/** The stall reason when a `keep_track` return finds no track: the card never ran one there and the stage has no `default_track`. */
export function keepTrackReason(outcome: ReportOutcome, owner: string, stage: string, summary: string): string {
  return (
    `keep_track: the ${outcome} exit of "${owner}" returns the card to "${stage}" on the track it last ran there; ` +
    `it never ran a track there and "${stage}" has no default_track. The run's result: ${summary}`
  );
}
