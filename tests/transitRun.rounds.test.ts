// An exit's max_rounds, counted from transitions (preset spec "Tracks and exits", Rounds). Pure.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { ReportOutcome, Transition, TransitionOutcome } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import {
  cappedExits,
  effectiveExit,
  formatRounds,
  roundCapReason,
  roundCapRefusal,
  roundsLabel,
  roundsUsed,
  type CappedExit,
} from "../src/transit/run/index.js";
import { loadTestPreset, makeTracksProject, rosterExec } from "./support/transitRun.js";

/** Build → Review → Verify → Done: Review and Verify both send a rejection back to Build; Verify's failure loops on itself. */
async function linear(): Promise<Preset> {
  const project = makeTracksProject({
    manifests: ["s"],
    stages: [
      { name: "Build", executor: rosterExec("s"), advance_on: "executor_success" },
      { name: "Review", executor: rosterExec("s"), advance_on: "executor_success", on_outcome: { rejected: { return_to: "Build", max_rounds: 3 } } },
      {
        name: "Verify",
        executor: rosterExec("s"),
        advance_on: "executor_success",
        on_outcome: { failed: { to: "Verify", max_rounds: 1 }, rejected: { return_to: "Build", max_rounds: 2 }, blocked: { return_to: "Build" } },
      },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  });
  return loadTestPreset(project.presetFile);
}

/** Build → Panel (fan_out, its join's failure goes back) → Gate (branch: deep has its own rejection exit, quick inherits the stage's) → Done. */
async function tracked(): Promise<Preset> {
  const project = makeTracksProject({
    manifests: ["s"],
    stages: [
      { name: "Build", executor: rosterExec("s"), advance_on: "executor_success" },
      {
        name: "Panel",
        mode: "fan_out",
        tracks: [
          { name: "a", executor: rosterExec("s") },
          { name: "b", executor: rosterExec("s") },
        ],
        advance_on: "executor_success",
        on_outcome: { failed: { return_to: "Build", max_rounds: 2 } },
      },
      {
        name: "Gate",
        join: "all",
        mode: "branch",
        default_track: "deep",
        tracks: [
          { name: "deep", executor: rosterExec("s"), on_outcome: { rejected: { return_to: "Build", max_rounds: 2 } } },
          { name: "quick", executor: rosterExec("s") },
        ],
        advance_on: "executor_success",
        on_outcome: { rejected: { return_to: "Build", max_rounds: 3 } },
      },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  });
  return loadTestPreset(project.presetFile);
}

let n = 0;
function t(
  fromStage: string | null,
  toStage: string | null,
  outcome: TransitionOutcome,
  opts: { fromTrack?: string; toTrack?: string; reportOutcome?: ReportOutcome | null } = {},
): Transition {
  n++;
  return {
    transitionId: `t${n}`,
    cardId: "crd_x",
    fromStage,
    fromTrack: opts.fromTrack ?? null,
    toStage,
    toTrack: opts.toTrack ?? null,
    outcome,
    exit: outcome === "routed" ? "return_to" : null,
    chosenBy: null,
    reportId: null,
    reportOutcome: opts.reportOutcome ?? null,
    sessionId: null,
    formationId: null,
    scriptId: null,
    resultSummary: null,
    actor: "dmn_x",
    at: n,
  };
}

const rejectedBack = (from: string, opts: { fromTrack?: string } = {}) => t(from, "Build", "routed", { ...opts, reportOutcome: "rejected" });
const forward = (from: string, to: string) => t(from, to, "advanced", { reportOutcome: "success" });

function exitOf(p: Preset, owner: string, outcome: ReportOutcome): CappedExit {
  const found = cappedExits(p).find((e) => e.owner === owner && e.outcome === outcome);
  assert.ok(found, `a capped ${outcome} exit of ${owner}`);
  return found;
}

test("cappedExits: every exit with max_rounds, once per owner and outcome, in stage order, stage before tracks, outcomes in order", async () => {
  const p = await linear();
  const build = { stage: "Build", stageIndex: 0, track: null, address: "Build" };
  assert.deepEqual(cappedExits(p), [
    { owner: "Review", stage: "Review", track: null, outcome: "rejected", to: build, maxRounds: 3 },
    { owner: "Verify", stage: "Verify", track: null, outcome: "rejected", to: build, maxRounds: 2 },
    { owner: "Verify", stage: "Verify", track: null, outcome: "failed", to: { stage: "Verify", stageIndex: 2, track: null, address: "Verify" }, maxRounds: 1 },
  ]);
  const q = await tracked();
  assert.deepEqual(
    cappedExits(q).map((e) => [e.owner, e.stage, e.track, e.outcome, e.maxRounds]),
    [
      ["Panel", "Panel", null, "failed", 2],
      ["Gate", "Gate", null, "rejected", 3],
      ["Gate.deep", "Gate", "deep", "rejected", 2],
    ],
  );
});

test("effectiveExit: a branch track's merged exits, else the stage's; an unknown stage is undefined", async () => {
  const q = await tracked();
  const owner = (stage: string, track: string | null, outcome: ReportOutcome) => {
    const exit = effectiveExit(q, stage, track, outcome);
    return exit === undefined ? undefined : exit.kind === "route" ? exit.owner : "stall";
  };
  assert.equal(owner("Gate", "deep", "rejected"), "Gate.deep");
  assert.equal(owner("Gate", "quick", "rejected"), "Gate");
  assert.equal(owner("Gate", null, "rejected"), "Gate");
  assert.equal(owner("Gate", "gone", "rejected"), "Gate");
  assert.equal(owner("Panel", null, "failed"), "Panel");
  assert.equal(owner("Panel", "a", "failed"), "Panel", "a fan_out track takes the stage's exits");
  assert.equal(owner("Gate", "deep", "failed"), undefined);
  assert.equal(owner("Nowhere", null, "rejected"), undefined);
});

test("roundsUsed counts each routed move by the exit, its outcome recorded, from its stage", async () => {
  const p = await linear();
  const review = exitOf(p, "Review", "rejected");
  const verify = exitOf(p, "Verify", "rejected");
  const trail = [
    forward("Build", "Review"),
    rejectedBack("Review"),
    forward("Build", "Review"),
    rejectedBack("Review"),
    forward("Build", "Review"),
    forward("Review", "Verify"),
    rejectedBack("Verify"),
    forward("Build", "Review"),
    rejectedBack("Review"),
  ];
  assert.equal(roundsUsed(p, review, trail), 3);
  assert.equal(roundsUsed(p, verify, trail), 1, "the other judge's rounds are its own");
  assert.equal(roundsUsed(p, review, []), 0);
  // Another outcome, a null outcome (a row from before the routed outcome migration), or another exit's move is no round.
  assert.equal(roundsUsed(p, review, [t("Review", "Build", "routed", { reportOutcome: "failed" })]), 0);
  assert.equal(roundsUsed(p, review, [t("Review", "Build", "routed", { reportOutcome: null })]), 0);
  assert.equal(roundsUsed(p, verify, [t("Verify", "Build", "routed", { reportOutcome: "blocked" })]), 0, "Verify's blocked exit is not its rejected one");
  // A stall or an advance is no round.
  assert.equal(roundsUsed(p, review, [t("Review", "Review", "stalled", { reportOutcome: null }), forward("Review", "Verify")]), 0);
  // A self route counts for its own exit.
  const loop = exitOf(p, "Verify", "failed");
  assert.equal(roundsUsed(p, loop, [t("Verify", "Verify", "routed", { reportOutcome: "failed" }), t("Verify", "Verify", "routed", { reportOutcome: "failed" })]), 2);
});

test("a person's move landing on or before the target starts a new trip; one landing later does not", async () => {
  const p = await linear();
  const review = exitOf(p, "Review", "rejected");
  const two = [forward("Build", "Review"), rejectedBack("Review"), forward("Build", "Review"), rejectedBack("Review")];
  assert.equal(roundsUsed(p, review, two), 2);
  // mv back to Build, exactly the target, after a stall in Review.
  assert.equal(roundsUsed(p, review, [...two, forward("Build", "Review"), t("Review", "Build", "reversed")]), 0);
  // restart: a manual move to the first stage.
  assert.equal(roundsUsed(p, review, [...two, t("Review", "Build", "manual")]), 0);
  // The count starts again after the reset.
  assert.equal(roundsUsed(p, review, [...two, t("Review", "Build", "reversed"), forward("Build", "Review"), rejectedBack("Review")]), 1);
  // A forward person move landing after the target carries the count.
  assert.equal(roundsUsed(p, review, [...two, t("Build", "Verify", "manual")]), 2);
  assert.equal(roundsUsed(p, review, [...two, t("Build", "Review", "manual")]), 2);
  // A person's move to a stage the preset no longer has resets nothing.
  assert.equal(roundsUsed(p, review, [...two, t("Review", "Gone", "reversed")]), 2);

  // A self-routing exit's target is its own stage: landing on it or before resets, after does not.
  const loop = exitOf(p, "Verify", "failed");
  const once = [t("Verify", "Verify", "routed", { reportOutcome: "failed" })];
  assert.equal(roundsUsed(p, loop, [...once, t("Verify", "Verify", "reversed")]), 0);
  assert.equal(roundsUsed(p, loop, [...once, t("Verify", "Review", "reversed")]), 0);
  assert.equal(roundsUsed(p, loop, [...once, t("Verify", "Done", "manual")]), 1);
});

test("an automatic move past the target resets nothing", async () => {
  const p = await linear();
  const review = exitOf(p, "Review", "rejected");
  const trail = [
    rejectedBack("Review"),
    forward("Build", "Review"),
    forward("Review", "Verify"),
    rejectedBack("Verify"),
    forward("Build", "Review"),
    forward("Review", "Verify"),
    forward("Verify", "Done"),
  ];
  assert.equal(roundsUsed(p, review, trail), 1);
});

test("a branch track's own exit and the stage's are counted apart; a fan_out join's route (no track) is the stage's", async () => {
  const q = await tracked();
  const gate = exitOf(q, "Gate", "rejected");
  const deep = exitOf(q, "Gate.deep", "rejected");
  const panel = exitOf(q, "Panel", "failed");
  const trail = [
    rejectedBack("Gate", { fromTrack: "deep" }),
    rejectedBack("Gate", { fromTrack: "quick" }),
    rejectedBack("Gate", { fromTrack: "deep" }),
    t("Panel", "Build", "routed", { reportOutcome: "failed" }),
  ];
  assert.equal(roundsUsed(q, deep, trail), 2);
  assert.equal(roundsUsed(q, gate, trail), 1);
  assert.equal(roundsUsed(q, panel, trail), 1);
});

test("roundCapRefusal: null under the cap, the exact reason at it and past it", async () => {
  const p = await linear();
  const review = exitOf(p, "Review", "rejected");
  assert.equal(roundCapRefusal(review, 0, "s"), null);
  assert.equal(roundCapRefusal(review, 2, "s"), null);
  const reason =
    'max_rounds: the rejected exit of "Review" has sent the card to "Build" 3 times on this trip; its max_rounds is 3. The run\'s result: the review found two bugs';
  assert.equal(roundCapRefusal(review, 3, "the review found two bugs"), reason);
  assert.equal(roundCapReason(review, 3, "the review found two bugs"), reason);
  assert.match(roundCapRefusal(review, 4, "s")!, /^max_rounds: the rejected exit of "Review" has sent the card to "Build" 4 times on this trip; its max_rounds is 3\./);
});

test("roundsLabel and formatRounds", async () => {
  const q = await tracked();
  assert.deepEqual(cappedExits(q).map(roundsLabel), ["Panel failed", "Gate rejected", "Gate.deep rejected"]);
  assert.equal(
    formatRounds([
      { label: "Review rejected", used: 2, maxRounds: 3 },
      { label: "Verify rejected", used: 0, maxRounds: 2 },
    ]),
    "Review rejected: 2 of 3 · Verify rejected: 0 of 2",
  );
  assert.equal(formatRounds([]), "");
});
