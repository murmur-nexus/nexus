// routeRun (ADR 0013, preset spec "Tracks and exits"), row by row, and the max_visits cap.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { ReportOutcome } from "../src/transit/board/index.js";
import type { Preset, Stage, Track } from "../src/transit/preset/index.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  exitOwner,
  keepTrackReason,
  readTrackChoice,
  lastRunTrack,
  parseTrackLine,
  routeRun,
  supersededProducers,
  visitCapRefusal,
  type RouteDecision,
  type TrackChoice,
} from "../src/transit/run/index.js";
import { loadTestPreset, makeRunProject, makeTracksProject, rosterExec } from "./support/transitRun.js";

async function preset() {
  const project = makeRunProject({
    stages: [
      { name: "Build" },
      { name: "Merge", advanceOn: "external_confirmation", confirmedBy: "pr-merged", confirmationTimeout: "30m" },
      { name: "Sign", advanceOn: "manual" },
      { name: "Check" },
    ],
  });
  return loadTestPreset(project.presetFile);
}

test("success at executor_success advances to the next stage, and completes at the last", async () => {
  const p = await preset();
  const build = routeRun(p, { stage: p.stages[0], track: null }, "success", "ok");
  assert.equal(build.kind, "advance");
  assert.equal(build.kind === "advance" && build.to.name, "Merge");
  assert.deepEqual(routeRun(p, { stage: p.stages[3], track: null }, "success", "ok"), { kind: "complete" });
});

test("success at external_confirmation awaits its event; at manual it holds", async () => {
  const p = await preset();
  assert.deepEqual(routeRun(p, { stage: p.stages[1], track: null }, "success", "ok"), { kind: "await", confirmedBy: "pr-merged", confirmationTimeoutSecs: 1800 });
  assert.deepEqual(routeRun(p, { stage: p.stages[2], track: null }, "success", "ok"), { kind: "hold" });
});

test("a failure stalls at every advance_on, with the reason", async () => {
  const p = await preset();
  for (const stage of p.stages) {
    assert.deepEqual(routeRun(p, { stage: stage, track: null }, "failed", "run ses_1 ended with exit code 1"), {
      kind: "stall",
      reason: "run ses_1 ended with exit code 1",
    });
  }
});

async function exitsPreset() {
  const project = makeTracksProject({
    manifests: ["s"],
    stages: [
      { name: "Start", executor: rosterExec("s"), advance_on: "executor_success" },
      {
        name: "Single",
        executor: rosterExec("s"),
        advance_on: "executor_success",
        on_outcome: { rejected: { to: "Branch" }, blocked: { stall: true }, failed: { return_to: "Start" } },
      },
      {
        name: "Branch",
        mode: "branch",
        default_track: "x",
        tracks: [
          { name: "x", executor: rosterExec("s"), on_outcome: { success: { to: "Done" }, failed: { to: "Branch.y" } } },
          { name: "y", executor: rosterExec("s") },
        ],
        advance_on: "executor_success",
        on_outcome: { failed: { return_to: "Single" }, rejected: { to: "Done" } },
      },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  });
  return loadTestPreset(project.presetFile);
}

function shape(decision: RouteDecision): unknown {
  switch (decision.kind) {
    case "advance":
      return ["advance", decision.to.name, decision.track];
    case "route":
      return ["route", decision.to.address, decision.exit, decision.direction, decision.keepTrack, decision.chosenBy];
    case "stall":
      return ["stall", decision.reason];
    default:
      return [decision.kind];
  }
}

const OUTCOMES: ReportOutcome[] = ["success", "rejected", "blocked", "failed"];

function table(p: Preset, stage: Stage, track: Track | null): Record<string, unknown> {
  return Object.fromEntries(OUTCOMES.map((o) => [o, shape(routeRun(p, { stage, track }, o, `why ${o}`))]));
}

test("every outcome routes by the exit that applies: a single stage's own", async () => {
  const p = await exitsPreset();
  assert.deepEqual(table(p, p.stages[1], null), {
    // A plain advance into a branch stage carries its default track.
    success: ["advance", "Branch", "x"],
    // A route to a bare branch stage resolves to its default track.
    rejected: ["route", "Branch.x", "to", "forward", false, null],
    blocked: ["stall", "why blocked"],
    failed: ["route", "Start", "return_to", "back", false, null],
  });
});

test("a branch track's own exits override the stage's; another track inherits the stage's", async () => {
  const p = await exitsPreset();
  const branch = p.stages[2];
  const [x, y] = branch.work.kind === "tracks" ? branch.work.tracks : [];
  assert.deepEqual(table(p, branch, x), {
    success: ["route", "Done", "to", "forward", false, null],
    rejected: ["route", "Done", "to", "forward", false, null],
    blocked: ["stall", "why blocked"],
    failed: ["route", "Branch.y", "to", "self", false, null],
  });
  assert.deepEqual(table(p, branch, y), {
    success: ["advance", "Done", null],
    rejected: ["route", "Done", "to", "forward", false, null],
    blocked: ["stall", "why blocked"],
    failed: ["route", "Single", "return_to", "back", false, null],
  });
});

test("unconfigured: success follows advance_on, anything else stalls", async () => {
  const p = await exitsPreset();
  assert.deepEqual(table(p, p.stages[0], null), {
    success: ["advance", "Single", null],
    rejected: ["stall", "why rejected"],
    blocked: ["stall", "why blocked"],
    failed: ["stall", "why failed"],
  });
});

test("visitCapRefusal stalls only at or past max_visits", async () => {
  const project = makeTracksProject({
    manifests: ["s"],
    stages: [
      { name: "Work", executor: rosterExec("s"), advance_on: "executor_success", max_visits: 2 },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  });
  const p = await loadTestPreset(project.presetFile);
  assert.equal(visitCapRefusal(p.stages[0], 0, "s"), null);
  assert.equal(visitCapRefusal(p.stages[0], 1, "s"), null);
  assert.equal(
    visitCapRefusal(p.stages[0], 2, "run ses_1 ended with exit code 1"),
    'max_visits: entering "Work" again would be visit 3; its max_visits is 2. The run\'s result: run ses_1 ended with exit code 1',
  );
  assert.equal(visitCapRefusal(p.stages[1], 100, "s"), null);
});

test("supersededProducers: every producer of a stage from the target through the one left, tracks included, first appearance first", () => {
  const stages = [{ name: "Work" }, { name: "Panel" }, { name: "Review" }];
  const deliverables = ["Design", "Work", "Panel.security", "Panel.style", "Review", "Work"].map((producedBy) => ({ producedBy }));
  assert.deepEqual(supersededProducers(stages, 2, 0, deliverables), ["Work", "Panel.security", "Panel.style", "Review"]);
  assert.deepEqual(supersededProducers(stages, 2, 1, deliverables), ["Panel.security", "Panel.style", "Review"]);
  assert.deepEqual(supersededProducers(stages, 2, 0, []), []);
});

// ── to_chosen and keep_track ────────────────────────────────────────────────

test("parseTrackLine: one Track: line outside fenced code, its value trimmed and one pair of backticks stripped", () => {
  assert.deepEqual(parseTrackLine("# Plan\n\nTrack: Build.standard\n"), { kind: "one", value: "Build.standard" });
  assert.deepEqual(parseTrackLine("Track:   Build.standard   \r\n"), { kind: "one", value: "Build.standard" });
  assert.deepEqual(parseTrackLine("TRACK: Design"), { kind: "one", value: "Design" }, "the key in any case");
  assert.deepEqual(parseTrackLine("   track:Design"), { kind: "one", value: "Design" }, "up to three spaces of indent");
  assert.deepEqual(parseTrackLine("Track: `Build.frontier`"), { kind: "one", value: "Build.frontier" });
  assert.deepEqual(parseTrackLine("Track: ` Build.frontier `"), { kind: "one", value: "Build.frontier" });
  assert.deepEqual(parseTrackLine("Track: ``Build``"), { kind: "one", value: "`Build`" }, "one pair only");
  assert.deepEqual(parseTrackLine("Track: ``"), { kind: "one", value: "``" }, "two backticks alone are not a pair around a value");
  assert.deepEqual(parseTrackLine("---\ntrack: Design\ntitle: x\n---\n\nBody\n"), { kind: "one", value: "Design" }, "YAML front matter counts");
});

test("parseTrackLine: none, several, empty", () => {
  assert.deepEqual(parseTrackLine(""), { kind: "none" });
  assert.deepEqual(parseTrackLine("No choice.\n"), { kind: "none" });
  for (const text of ["**Track:** Design", "- Track: Design", "Tracks: Design", "    Track: Design", "\tTrack: Design", "The Track: Design"]) {
    assert.deepEqual(parseTrackLine(text), { kind: "none" }, text);
  }
  assert.deepEqual(parseTrackLine("Track: Design\nTrack: Design\n"), { kind: "several", count: 2 }, "whatever the values");
  assert.deepEqual(parseTrackLine("Track: A\ntrack:\nTRACK: B"), { kind: "several", count: 3 });
  assert.deepEqual(parseTrackLine("Track:"), { kind: "empty" });
  assert.deepEqual(parseTrackLine("Track:    \n"), { kind: "empty" });
});

test("parseTrackLine: fences hide their lines; a fence closes on as many of its own character or more; an unclosed one runs to the end", () => {
  assert.deepEqual(parseTrackLine("```\nTrack: Design\n```\nTrack: Build.standard\n"), { kind: "one", value: "Build.standard" });
  assert.deepEqual(parseTrackLine("~~~yaml\nTrack: Design\n~~~\n"), { kind: "none" });
  assert.deepEqual(parseTrackLine("   ```\nTrack: Design\n   ```   \nTrack: B\n"), { kind: "one", value: "B" });
  // A ``` line does not close a ```` fence, nor ~~~ a ``` one; ````` does.
  assert.deepEqual(parseTrackLine("````\n```\nTrack: Design\n`````\nTrack: B"), { kind: "one", value: "B" });
  assert.deepEqual(parseTrackLine("```\n~~~\nTrack: Design\n```\nTrack: B"), { kind: "one", value: "B" });
  // A closing line has nothing after its run but whitespace.
  assert.deepEqual(parseTrackLine("```\n``` not a close\nTrack: Design\n"), { kind: "none" });
  assert.deepEqual(parseTrackLine("Text\n```\nTrack: Design\n"), { kind: "none" }, "unclosed");
  assert.deepEqual(parseTrackLine("    ```\nTrack: B\n"), { kind: "one", value: "B" }, "four spaces open no fence");
});

async function chosenPreset() {
  const project = makeTracksProject({
    manifests: ["s"],
    top: { deliverable_kinds: [{ name: "plan" }] },
    stages: [
      {
        name: "Triage",
        executor: rosterExec("s"),
        produces: ["plan"],
        advance_on: "executor_success",
        on_outcome: { success: { to_chosen: { by: "plan", allowed: ["Design", "Build.standard"] } } },
      },
      { name: "Design", executor: rosterExec("s"), advance_on: "executor_success" },
      {
        name: "Build",
        mode: "branch",
        default_track: "standard",
        tracks: [
          { name: "standard", executor: rosterExec("s") },
          { name: "frontier", executor: rosterExec("s"), on_outcome: { rejected: { to_chosen: { by: "plan", allowed: ["Design", "Triage"] } } } },
        ],
        produces: ["plan"],
        advance_on: "executor_success",
        on_outcome: { failed: { return_to: "Design" } },
      },
      {
        name: "Review",
        executor: rosterExec("s"),
        advance_on: "executor_success",
        on_outcome: { rejected: { return_to: "Build", keep_track: true }, failed: { return_to: "Build" } },
      },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  });
  return loadTestPreset(project.presetFile);
}

const PLAN_DELIVERABLE = { index: 0, name: "plan", kind: "plan", uri: "plan.md" };

test("routeRun with a to_chosen exit: an ok choice routes there, a refused one stalls with its reason, none throws", async () => {
  const p = await chosenPreset();
  const triage = p.stages[0];
  const exit = triage.onOutcome.success;
  assert.equal(exit?.kind, "chosen");
  if (exit?.kind !== "chosen") return;
  assert.deepEqual(
    exit.allowed.map((a) => [a.written, a.to.address, a.direction]),
    [
      ["Design", "Design", "forward"],
      ["Build.standard", "Build.standard", "forward"],
    ],
  );
  const ok: TrackChoice = { ok: true, chosen: exit.allowed[1], deliverable: PLAN_DELIVERABLE };
  assert.deepEqual(routeRun(p, { stage: triage, track: null }, "success", "done", ok), {
    kind: "route",
    to: exit.allowed[1].to,
    exit: "to_chosen",
    direction: "forward",
    keepTrack: false,
    chosenBy: PLAN_DELIVERABLE,
    outcome: "success",
    cap: null,
  });
  const refused: TrackChoice = { ok: false, reason: "to_chosen: no" };
  assert.deepEqual(routeRun(p, { stage: triage, track: null }, "success", "done", refused), { kind: "stall", reason: "to_chosen: no" });
  assert.throws(() => routeRun(p, { stage: triage, track: null }, "success", "done"), /is to_chosen and no choice was read/);
  // Another outcome at the same stage needs no choice.
  assert.deepEqual(routeRun(p, { stage: triage, track: null }, "failed", "why"), { kind: "stall", reason: "why" });
});

test("routeRun: a track's own to_chosen applies to that track only, and a back choice routes back", async () => {
  const p = await chosenPreset();
  const build = p.stages[2];
  const [standard, frontier] = build.work.kind === "tracks" ? build.work.tracks : [];
  assert.equal(frontier.onOutcome.rejected?.kind, "chosen");
  assert.deepEqual(routeRun(p, { stage: build, track: standard }, "rejected", "why"), { kind: "stall", reason: "why" });
  const exit = frontier.onOutcome.rejected;
  if (exit?.kind !== "chosen") return;
  const back = routeRun(p, { stage: build, track: frontier }, "rejected", "why", { ok: true, chosen: exit.allowed[1], deliverable: PLAN_DELIVERABLE });
  assert.deepEqual(shape(back), ["route", "Triage", "to_chosen", "back", false, PLAN_DELIVERABLE]);
  assert.deepEqual(shape(routeRun(p, { stage: build, track: frontier }, "failed", "why")), ["route", "Design", "return_to", "back", false, null]);
});

test("routeRun: return_to with keep_track routes to the bare stage, keepTrack true; a plain return takes default_track", async () => {
  const p = await chosenPreset();
  const review = p.stages[3];
  const kept = routeRun(p, { stage: review, track: null }, "rejected", "why");
  assert.deepEqual(kept, {
    kind: "route",
    to: { stage: "Build", stageIndex: 2, track: null, address: "Build" },
    exit: "return_to",
    direction: "back",
    keepTrack: true,
    chosenBy: null,
    outcome: "rejected",
    cap: null,
  });
  assert.deepEqual(shape(routeRun(p, { stage: review, track: null }, "failed", "why")), ["route", "Build.standard", "return_to", "back", false, null]);
});

test("lastRunTrack: the latest report's track at the stage, by at then list order; null when none ran a track there", () => {
  const r = (stage: string, track: string | null, at: number) => ({ stage, track, at });
  assert.equal(lastRunTrack([], "Build"), null);
  assert.equal(lastRunTrack([r("Review", null, 5), r("Build", null, 6)], "Build"), null);
  assert.equal(lastRunTrack([r("Build", "standard", 1), r("Build", "frontier", 2), r("Review", null, 3)], "Build"), "frontier");
  assert.equal(lastRunTrack([r("Build", "frontier", 9), r("Build", "standard", 2)], "Build"), "frontier", "by at, not list order");
  assert.equal(lastRunTrack([r("Build", "frontier", 4), r("Build", "standard", 4)], "Build"), "standard", "a tie goes to the later in the list");
  assert.equal(lastRunTrack([r("Build", "standard", 1), r("Build", null, 8)], "Build"), "standard", "a report with no track is skipped");
  assert.equal(lastRunTrack([r("Other", "x", 1)], "Build"), null);
});

test("keepTrackReason names the outcome, the owner, the stage and the run's result", () => {
  assert.equal(
    keepTrackReason("rejected", "Review", "Build", "Not yet."),
    'keep_track: the rejected exit of "Review" returns the card to "Build" on the track it last ran there; ' +
      'it never ran a track there and "Build" has no default_track. The run\'s result: Not yet.',
  );
});

test("exitOwner: the stage for a stage-level entry, Stage.track for a track's own", async () => {
  const p = await chosenPreset();
  const build = p.stages[2];
  const [standard, frontier] = build.work.kind === "tracks" ? build.work.tracks : [];
  assert.equal(exitOwner({ stage: p.stages[0], track: null }, "success"), "Triage");
  assert.equal(exitOwner({ stage: build, track: standard }, "failed"), "Build");
  assert.equal(exitOwner({ stage: build, track: frontier }, "failed"), "Build", "inherited from the stage");
  assert.equal(exitOwner({ stage: build, track: frontier }, "rejected"), "Build.frontier");
});

test("readTrackChoice: matches the written entry exactly; names the owner; a relative uri without a workspace cannot be read", async () => {
  const p = await chosenPreset();
  const build = p.stages[2];
  const frontier = build.work.kind === "tracks" ? build.work.tracks[1] : null;
  const exit = frontier!.onOutcome.rejected;
  if (exit?.kind !== "chosen") throw new Error("no chosen exit");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-track-choice-"));
  try {
    const file = path.join(dir, "plan.md");
    fs.writeFileSync(file, "Track: Triage\n");
    const base = { exit, outcome: "rejected" as const, owner: "Build.frontier", workspace: null, summary: "Sent back." };
    const ok = await readTrackChoice({ ...base, deliverables: [{ name: "notes", kind: "notes", uri: "x" }, { name: "plan", kind: "plan", uri: file }] });
    assert.deepEqual(ok, { ok: true, chosen: exit.allowed[1], deliverable: { index: 1, name: "plan", kind: "plan", uri: file } });
    const relative = await readTrackChoice({ ...base, deliverables: [{ name: "plan", kind: "plan", uri: "plan.md" }] });
    assert.deepEqual(relative, {
      ok: false,
      reason:
        'to_chosen: the rejected exit of "Build.frontier" reads its address from plan deliverable "plan" (plan.md), which could not be read: ' +
        "plan.md is relative and the stage runs without a workspace; allowed: Design, Triage. The run's result: Sent back.",
    });
    const missing = await readTrackChoice({ ...base, workspace: dir, deliverables: [{ name: "plan", kind: "plan", uri: "gone.md" }] });
    assert.equal(missing.ok, false);
    assert.match(!missing.ok ? missing.reason : "", /^to_chosen: .*which could not be read: .*gone\.md does not exist; allowed: Design, Triage\./);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a route decision carries its outcome, and cap is the exit with its max_rounds (null without one)", async () => {
  const project = makeTracksProject({
    manifests: ["s"],
    stages: [
      { name: "Build", executor: rosterExec("s"), advance_on: "executor_success" },
      {
        name: "Review",
        mode: "branch",
        default_track: "deep",
        tracks: [
          { name: "deep", executor: rosterExec("s"), on_outcome: { rejected: { return_to: "Build", max_rounds: 2 } } },
          { name: "quick", executor: rosterExec("s") },
        ],
        advance_on: "executor_success",
        on_outcome: { rejected: { return_to: "Build", max_rounds: 3 }, failed: { to: "Review.quick" } },
      },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  });
  const p = await loadTestPreset(project.presetFile);
  const review = p.stages[1];
  const [deep, quick] = review.work.kind === "tracks" ? review.work.tracks : [];
  const build = { stage: "Build", stageIndex: 0, track: null, address: "Build" };
  assert.deepEqual(routeRun(p, { stage: review, track: quick }, "rejected", "no"), {
    kind: "route",
    to: build,
    exit: "return_to",
    direction: "back",
    keepTrack: false,
    chosenBy: null,
    outcome: "rejected",
    cap: { owner: "Review", stage: "Review", track: null, outcome: "rejected", to: build, maxRounds: 3 },
  });
  assert.deepEqual(routeRun(p, { stage: review, track: deep }, "rejected", "no"), {
    kind: "route",
    to: build,
    exit: "return_to",
    direction: "back",
    keepTrack: false,
    chosenBy: null,
    outcome: "rejected",
    cap: { owner: "Review.deep", stage: "Review", track: "deep", outcome: "rejected", to: build, maxRounds: 2 },
  });
  assert.deepEqual(routeRun(p, { stage: review, track: deep }, "failed", "boom"), {
    kind: "route",
    to: { stage: "Review", stageIndex: 1, track: "quick", address: "Review.quick" },
    exit: "to",
    direction: "self",
    keepTrack: false,
    chosenBy: null,
    outcome: "failed",
    cap: null,
  });
});
