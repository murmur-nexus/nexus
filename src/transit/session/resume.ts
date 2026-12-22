import type { Card } from "../board/index.js";
import type { Preset } from "../preset/index.js";
import { pickRun, type CardRun } from "./cardRun.js";

// `nexus transit resume`: why a card's stopped run is not reopened. Every model stage runs as a
// team (ADR 0022), and mur run --roster takes no --resume, so there is no session to reopen;
// nexus transit retry continues the lead's conversation. A conversation only: nothing here
// writes to the board.

/**
 * Why a card's run cannot be resumed. `line` is the full sentence `nexus transit resume`
 * prints; `why` is a short reason with no card number, for surfaces that name the card
 * themselves; `retry` says whether a retry of the stage is the way on.
 */
export interface CardResumeRefusal {
  kind: "refused";
  line: string;
  why: string;
  retry: boolean;
}

interface CardResumeInput {
  preset: Preset;
  /** `board.info().boardId`. */
  boardId: string;
  card: Card;
  /** `cardRuns(board, card)`. */
  runs: readonly CardRun[];
  /** `--track`: which run, when the card has several. */
  track?: string;
  /** Where a run with no recorded workspace ran. */
  projectDir: string;
}

/** The inference settings a run's preset set, each null when it set none. */
export interface PresetOverride {
  model: string | null;
  effort: string | null;
  thinking: "enabled" | "disabled" | null;
}

/**
 * The inference settings a run's preset set, as its start event recorded them: each value
 * whose source is `preset`, else null. A `thinking` other than `enabled` or `disabled` is null.
 * Only runs started before ADR 0022, by a single capsule whose preset set `executor.model`,
 * `effort` or `thinking`, recorded any.
 */
export function presetOverrideOf(run: Pick<CardRun, "model" | "modelFrom" | "effort" | "effortFrom" | "thinking" | "thinkingFrom">): PresetOverride {
  const thinking = run.thinkingFrom === "preset" && (run.thinking === "enabled" || run.thinking === "disabled") ? run.thinking : null;
  return {
    model: run.modelFrom === "preset" ? run.model : null,
    effort: run.effortFrom === "preset" ? run.effort : null,
    thinking,
  };
}

const refused = (line: string, why: string, retry: boolean): CardResumeRefusal => ({ kind: "refused", line, why, retry });

/**
 * Why `input.card`'s stopped run is not resumed: synchronous, and never runs mur. A run that is
 * still going, an idle card, a card with no stopped run and a script each have their own line;
 * every other run is a model stage's, which runs as a team.
 */
export function checkCardResume(input: CardResumeInput): CardResumeRefusal {
  const { card } = input;
  const n = card.number;

  if (card.running) return refused(`card ${n} is still running; nexus transit attach ${n} watches it`, "its run is still going", false);
  // An idle card may be claimed by the next tick.
  if (card.status === "idle") {
    return refused(
      `card ${n} is idle in ${card.stage}, and the next tick may run it; resume a card once its run has stopped`,
      "it is idle, and the next tick may run it",
      false,
    );
  }

  const stopped = input.runs.filter((r) => !r.live && r.id !== null);
  if (stopped.length === 0) {
    return refused(
      `card ${n} has no session to resume at ${card.stage}: no run of it there has started`,
      `no run of it at ${card.stage} has started`,
      false,
    );
  }
  const picked = pickRun(stopped, card, input.track, "stopped");
  if ("refused" in picked) return refused(picked.refused, `it has no single stopped run at ${card.stage} to resume`, false);
  const { run } = picked;
  const id = run.id!;

  if (id.kind === "script") {
    return refused(
      `card ${n}'s run at ${run.address} was a script (${id.scriptId}): a script is not resumed; nexus transit retry ${n} runs it again`,
      "its run was a script, which is not resumed",
      true,
    );
  }
  // A session run was started before ADR 0022 by a single capsule; its stage runs as a team now.
  const ran =
    id.kind === "formation"
      ? `ran as team ${id.formationId} at ${run.address}`
      : `ran session ${id.sessionId} at ${run.address}, and every model stage now runs as a team`;
  return refused(
    `card ${n} ${ran}; mur run --roster takes no --resume, so there is no session to reopen. ` +
      `nexus transit retry ${n} continues the lead's conversation`,
    "it ran as a team, and mur run --roster takes no --resume",
    true,
  );
}

/**
 * Whether `show` hints `nexus transit resume` for a stopped run: never, since every model stage
 * runs as a team whose lead mur cannot resume (ADR 0022).
 */
export function offersResume(): boolean {
  return false;
}
