// The join after a fan-out stage, pure: latestTrackResults, resolveJoin and joinSummary.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { Report, ReportOutcome } from "../src/transit/board/index.js";
import type { Stage } from "../src/transit/preset/index.js";
import { joinSummary, latestTrackResults, resolveJoin, type TrackResult } from "../src/transit/run/index.js";
import { loadTestPreset, makeTracksProject, rosterExec } from "./support/transitRun.js";

async function panel(): Promise<Stage> {
  const project = makeTracksProject({
    manifests: ["a", "b", "c"],
    stages: [
      { name: "Panel", mode: "fan_out", tracks: ["a", "b", "c"].map((name) => ({ name, executor: rosterExec(name) })), advance_on: "executor_success" },
      { name: "Merge", join: "all", executor: null, advance_on: "manual" },
    ],
  });
  return (await loadTestPreset(project.presetFile)).stages[0];
}

let n = 0;
function report(track: string | null, outcome: ReportOutcome, opts: { stage?: string; visit?: number | null; summary?: string } = {}): Report {
  n++;
  return {
    reportId: `rpt_${n}`,
    cardId: "crd_x",
    stage: opts.stage ?? "Panel",
    sessionId: `ses_${n}`,
    formationId: null,
    scriptId: null,
    outcome,
    summary: opts.summary ?? `run ses_${n} ended`,
    extra: null,
    track,
    visit: opts.visit === undefined ? 1 : opts.visit,
    at: n,
  };
}

function result(track: string, outcome: ReportOutcome, summary: string | null = null): TrackResult {
  return { track, outcome, reportId: `rpt_${track}`, summary };
}

test("latestTrackResults keeps the last report per track for the stage and visit only", () => {
  const old = report("a", "failed", { visit: 1 });
  const newer = report("a", "success", { visit: 1 });
  const otherVisit = report("b", "success", { visit: 2 });
  const otherStage = report("b", "success", { stage: "Build" });
  const noTrack = report(null, "success");
  const legacy = report("c", "success", { visit: null });
  const b = report("b", "blocked", { visit: 1 });
  const results = latestTrackResults([old, otherVisit, newer, otherStage, noTrack, legacy, b], "Panel", 1);
  assert.deepEqual(results, [
    { track: "a", outcome: "success", reportId: newer.reportId, summary: newer.summary },
    { track: "b", outcome: "blocked", reportId: b.reportId, summary: b.summary },
  ]);
  assert.deepEqual(latestTrackResults([old, otherVisit], "Panel", 2).map((r) => r.track), ["b"]);
});

test("pending lists the tracks without a result, in declaration order", async () => {
  const stage = await panel();
  assert.deepEqual(resolveJoin(stage, "all", [result("b", "success")]), { kind: "pending", waitingOn: ["a", "c"] });
  assert.deepEqual(resolveJoin(stage, "any", [result("c", "success"), result("a", "success")]), { kind: "pending", waitingOn: ["b"] });
});

test("join all passes only when every track succeeded; join any when one did", async () => {
  const stage = await panel();
  const all = [result("c", "success"), result("a", "success"), result("b", "success")];
  const passed = resolveJoin(stage, "all", all);
  assert.equal(passed.kind, "passed");
  assert.deepEqual(passed.kind === "passed" && passed.results.map((r) => r.track), ["a", "b", "c"]);

  const oneFailed = [result("a", "success"), result("b", "failed"), result("c", "success")];
  assert.deepEqual(resolveJoin(stage, "all", oneFailed), { kind: "failed", outcome: "failed", results: oneFailed });
  assert.deepEqual(resolveJoin(stage, "any", oneFailed), { kind: "passed", results: oneFailed });

  const noneSucceeded = [result("a", "rejected"), result("b", "failed"), result("c", "blocked")];
  assert.deepEqual(resolveJoin(stage, "any", noneSucceeded), { kind: "failed", outcome: "failed", results: noneSucceeded });
});

test("a join that does not pass takes the most severe outcome: failed, then blocked, then rejected", async () => {
  const stage = await panel();
  const outcome = (outcomes: ReportOutcome[]) => {
    const r = resolveJoin(stage, "all", outcomes.map((o, i) => result(["a", "b", "c"][i], o)));
    return r.kind === "failed" ? r.outcome : r.kind;
  };
  assert.equal(outcome(["rejected", "blocked", "success"]), "blocked");
  assert.equal(outcome(["blocked", "failed", "success"]), "failed");
  assert.equal(outcome(["rejected", "success", "success"]), "rejected");
  assert.equal(outcome(["rejected", "rejected", "blocked"]), "blocked");
});

test("joinSummary names every track, with each non-success track's summary", async () => {
  const stage = await panel();
  const results = [result("a", "success", "fine"), result("b", "failed", "run ses_2 ended with exit code 1"), result("c", "success")];
  assert.equal(
    joinSummary(stage, "all", resolveJoin(stage, "all", results)),
    'join all at "Panel": a success; b failed (run ses_2 ended with exit code 1); c success',
  );
  assert.equal(joinSummary(stage, "any", resolveJoin(stage, "any", [result("a", "success")])), 'join any at "Panel": waiting for b, c');
});
