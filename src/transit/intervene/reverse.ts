import type { Card, CardField, Deliverable, Lease, Report } from "../board/index.js";
import type { ResolvedCommitIdentity } from "../commitIdentity.js";
import type { Preset, Stage, Track } from "../preset/index.js";
import { DEFAULT_TIMEOUT_SECS, scriptEnv, trackBelongsTo } from "../run/index.js";
import type { InterventionDeps } from "./context.js";
import type { PlannedReverse } from "./plan.js";

// A backward move's reversal: which stages and tracks it reverses, and a
// script's `reverse` (a stage's own or a track's), run as `/bin/sh -c` through
// the one script runner.

/**
 * The stages a backward move from the card's stage to `to` reverses: those
 * above `to`, up to and including the card's stage, that produced output on
 * the card (a report at the stage, a deliverable it produced, or a live lease
 * on one of its keys). From the card's stage down; `to` itself is never
 * reversed. Pure.
 */
export function reversedStages(
  preset: Preset,
  card: Pick<Card, "cardId" | "stage">,
  to: Stage,
  facts: { reports: readonly Report[]; deliverables: readonly Deliverable[]; live: readonly Lease[] },
): Stage[] {
  const from = preset.stages.find((s) => s.name === card.stage);
  if (from === undefined) return [];
  const reversed: Stage[] = [];
  for (let i = from.index; i > to.index; i--) {
    const stage = preset.stages[i];
    const produced =
      facts.reports.some((r) => r.cardId === card.cardId && r.stage === stage.name) ||
      facts.deliverables.some((d) => d.cardId === card.cardId && trackBelongsTo(d.producedBy, stage.name)) ||
      facts.live.some((l) => l.cardId === card.cardId && trackBelongsTo(l.track, stage.name));
    if (produced) reversed.push(stage);
  }
  return reversed;
}

/**
 * The tracks of `stage` that produced output on the card, in declaration order:
 * a report at the stage on the track, a deliverable produced by `Stage.track`,
 * or a live lease on `Stage.track`. A stage without tracks has none. Pure.
 */
export function reversedTracks(
  stage: Stage,
  cardId: string,
  facts: { reports: readonly Report[]; deliverables: readonly Deliverable[]; live: readonly Lease[] },
): Track[] {
  if (stage.work.kind !== "tracks") return [];
  return stage.work.tracks.filter(
    (t) =>
      facts.reports.some((r) => r.cardId === cardId && r.stage === stage.name && r.track === t.name) ||
      facts.deliverables.some((d) => d.cardId === cardId && d.producedBy === t.address) ||
      facts.live.some((l) => l.cardId === cardId && l.track === t.address),
  );
}

/** A reverse script's environment: the same as an `apply` script's, with no deliverables file, `track` on a track, and the board's commit identity. */
export const reverseScriptEnv = scriptEnv;

function firstLine(text: string): string {
  return text.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
}

/**
 * Runs one planned reverse script, its output in `reverse.output`, with the
 * board's commit identity in its environment (`identity`, null for none).
 * Resolves `ok: false` with D-16's stall reason, which names that file, when
 * it fails.
 */
export async function runReverseScript(
  reverse: PlannedReverse,
  card: Pick<Card, "cardId" | "number" | "title" | "stage" | "epic">,
  fields: readonly CardField[],
  deps: Pick<InterventionDeps, "runScript">,
  identity: ResolvedCommitIdentity | null = null,
): Promise<{ ok: true } | { ok: false; reason: string; output: string | null; stage: string; address: string }> {
  if (reverse.script === null) return { ok: true };
  const timeoutSecs = reverse.timeoutSecs ?? DEFAULT_TIMEOUT_SECS;
  const result = await deps.runScript({
    script: reverse.script,
    cwd: reverse.cwd,
    env: reverseScriptEnv(card, fields, reverse.workspace, undefined, null, reverse.track, identity),
    timeoutMs: timeoutSecs * 1000,
    outputFile: reverse.output,
  });
  if (!result.timedOut && result.code === 0) return { ok: true };
  const how = result.timedOut
    ? `timed out after ${timeoutSecs}s`
    : result.code !== null
      ? `exit ${result.code}`
      : `signal ${result.signal ?? "unknown"}`;
  const line = firstLine(result.stderr);
  const where = reverse.output === null ? "" : `; its output is in ${reverse.output}`;
  return {
    ok: false,
    reason: `the reverse script of "${reverse.address}" failed (${how})${line === "" ? "" : `: ${line}`}${where}; card ${card.number} was not moved`,
    output: reverse.output,
    stage: reverse.stage,
    address: reverse.address,
  };
}
